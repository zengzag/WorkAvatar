import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { generate as generateSelfSignedCert } from 'selfsigned'
import DatabaseService from '../database.service'
import PathService from '../path.service'
import { createLogger } from '../logger'
import { REMOTE_DEFAULT_PORT, REMOTE_ERR } from '../../../shared/remote/protocol'
import type {
  RemoteAuditEntry,
  RemoteDeviceInfo,
  RemotePairingInfo,
  RemotePolicy,
} from '../../../shared/channels/remote'

const logger = createLogger('RemoteAuth')

const SETTING_ENABLED = 'remote_access_enabled'
const SETTING_PORT = 'remote_access_port'
const SETTING_POLICY = 'remote_access_policy'

const DEFAULT_POLICY: RemotePolicy = { strict: true, allowElevated: [] }
const PAIR_CODE_TTL_MS = 5 * 60 * 1000
const PAIR_MAX_FAILURES = 5
const PAIR_LOCK_MS = 5 * 60 * 1000
const AUDIT_KEEP_ROWS = 2000

export interface RemoteCertInfo {
  key: string
  cert: string
  fingerprint: string
}

export type VerifyResult = { ok: true; deviceName: string } | { ok: false; error: string }

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex')
}

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b))
}

/**
 * 远程访问的配置、配对与设备令牌管理：
 * - 自签证书（首次开启时生成，存 dataDir/remote/tls，指纹用于配对校验）
 * - 一次性配对码（5 分钟有效、输错 5 次锁定 5 分钟）
 * - 设备令牌（A 端只存 sha256，浏览器端保存在 HttpOnly Cookie）
 * - 远程操作审计日志
 */
export class RemoteAuthService {
  private static instance: RemoteAuthService
  private certInfo: RemoteCertInfo | null = null
  private pairing: { code: string; expiresAt: number } | null = null
  private pairFailures = 0
  private pairLockedUntil = 0
  private auditInserts = 0

  static getInstance(): RemoteAuthService {
    if (!RemoteAuthService.instance) RemoteAuthService.instance = new RemoteAuthService()
    return RemoteAuthService.instance
  }

  private get db() {
    return DatabaseService.getInstance().getDb()
  }

  private getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value?: string } | undefined
    return row?.value ?? null
  }

  private setSetting(key: string, value: string): void {
    this.db.prepare(
      'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, unixepoch()) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
    ).run(key, value)
  }

  getHostName(): string {
    try {
      return os.hostname() || 'WorkAvatar'
    } catch {
      return 'WorkAvatar'
    }
  }

  isEnabled(): boolean {
    return this.getSetting(SETTING_ENABLED) === '1'
  }

  setEnabled(enabled: boolean): void {
    this.setSetting(SETTING_ENABLED, enabled ? '1' : '0')
    if (!enabled) this.pairing = null
  }

  getPort(): number {
    const raw = Number(this.getSetting(SETTING_PORT) || '')
    if (Number.isInteger(raw) && raw >= 1024 && raw <= 65535) return raw
    return REMOTE_DEFAULT_PORT
  }

  setPort(port: number): void {
    if (Number.isInteger(port) && port >= 1024 && port <= 65535) {
      this.setSetting(SETTING_PORT, String(port))
    }
  }

  getPolicy(): RemotePolicy {
    const raw = this.getSetting(SETTING_POLICY)
    if (!raw) return { ...DEFAULT_POLICY }
    try {
      const parsed = JSON.parse(raw)
      return {
        strict: parsed?.strict !== false,
        allowElevated: Array.isArray(parsed?.allowElevated)
          ? parsed.allowElevated.filter((x: unknown): x is string => typeof x === 'string')
          : [],
      }
    } catch {
      return { ...DEFAULT_POLICY }
    }
  }

  setPolicy(policy: RemotePolicy): RemotePolicy {
    const next: RemotePolicy = {
      strict: policy?.strict !== false,
      allowElevated: Array.isArray(policy?.allowElevated)
        ? Array.from(new Set(policy.allowElevated.filter((x) => typeof x === 'string')))
        : [],
    }
    this.setSetting(SETTING_POLICY, JSON.stringify(next))
    return next
  }

  /** 获取（必要时生成）服务端自签证书，返回 PEM 与 SPKI SHA-256 指纹 */
  async ensureCertificate(): Promise<RemoteCertInfo> {
    if (this.certInfo) return this.certInfo
    const dir = path.join(PathService.getInstance().getDataDir(), 'remote', 'tls')
    const keyPath = path.join(dir, 'server.key')
    const certPath = path.join(dir, 'server.crt')
    let key = ''
    let cert = ''
    try {
      if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
        key = fs.readFileSync(keyPath, 'utf8')
        cert = fs.readFileSync(certPath, 'utf8')
      }
    } catch {
      key = ''
      cert = ''
    }
    if (!key || !cert) {
      fs.mkdirSync(dir, { recursive: true })
      const generated = await generateSelfSignedCert(
        [{ name: 'commonName', value: 'WorkAvatar Remote' }],
        {
          days: 3650,
          keySize: 2048,
          algorithm: 'sha256',
          extensions: [
            { name: 'basicConstraints', cA: false },
            { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
            { name: 'extKeyUsage', serverAuth: true },
          ],
        } as any,
      )
      key = generated.private
      cert = generated.cert
      fs.writeFileSync(keyPath, key, { mode: 0o600 })
      fs.writeFileSync(certPath, cert, { mode: 0o644 })
      logger.info('已生成远程访问自签证书:', dir)
    }
    const fingerprint = new crypto.X509Certificate(cert).fingerprint256.toUpperCase()
    this.certInfo = { key, cert, fingerprint }
    return this.certInfo
  }

  /** 生成（或返回当前有效的）一次性配对码 */
  ensurePairingCode(): RemotePairingInfo {
    const now = Date.now()
    if (this.pairing && this.pairing.expiresAt > now) {
      return { ...this.pairing }
    }
    const code = crypto.randomInt(0, 1000000).toString().padStart(6, '0')
    this.pairing = { code, expiresAt: now + PAIR_CODE_TTL_MS }
    this.pairFailures = 0
    return { ...this.pairing }
  }

  getPairingInfo(): RemotePairingInfo | null {
    if (!this.pairing) return null
    if (this.pairing.expiresAt <= Date.now()) {
      this.pairing = null
      return null
    }
    return { ...this.pairing }
  }

  verifyPairCode(code: string): { ok: true } | { ok: false; error: string } {
    const now = Date.now()
    if (this.pairLockedUntil > now) {
      return { ok: false, error: REMOTE_ERR.PAIR_LOCKED }
    }
    if (!this.pairing) {
      return { ok: false, error: REMOTE_ERR.PAIR_CODE_EXPIRED }
    }
    if (this.pairing.expiresAt <= now) {
      this.pairing = null
      return { ok: false, error: REMOTE_ERR.PAIR_CODE_EXPIRED }
    }
    const input = String(code || '').trim()
    if (!safeEqualHex(sha256Hex(input), sha256Hex(this.pairing.code))) {
      this.pairFailures += 1
      if (this.pairFailures >= PAIR_MAX_FAILURES) {
        this.pairFailures = 0
        this.pairLockedUntil = now + PAIR_LOCK_MS
        this.pairing = null
        return { ok: false, error: REMOTE_ERR.PAIR_LOCKED }
      }
      return { ok: false, error: REMOTE_ERR.PAIR_CODE_INVALID }
    }
    // 一次性：配对成功即作废
    this.pairing = null
    this.pairFailures = 0
    return { ok: true }
  }

  getFingerprint(): string {
    return this.certInfo?.fingerprint || ''
  }

  issueDevice(name: string, ip: string): { id: string; token: string; name: string } {
    const id = crypto.randomUUID()
    const token = crypto.randomBytes(32).toString('hex')
    const deviceName = (name || '').trim().slice(0, 60) || '未命名设备'
    this.db.prepare(
      'INSERT INTO remote_devices (id, name, token_hash, last_seen_at, last_ip) VALUES (?, ?, ?, unixepoch(), ?)'
    ).run(id, deviceName, sha256Hex(token), ip || '')
    return { id, token, name: deviceName }
  }

  verifyDevice(deviceId: string, token: string, ip: string): VerifyResult {
    if (!deviceId || !token) return { ok: false, error: REMOTE_ERR.AUTH_FAILED }
    const row = this.db.prepare(
      'SELECT id, name, token_hash, revoked_at FROM remote_devices WHERE id = ?'
    ).get(deviceId) as { id: string; name: string; token_hash: string; revoked_at: number | null } | undefined
    if (!row) return { ok: false, error: REMOTE_ERR.AUTH_FAILED }
    if (row.revoked_at) return { ok: false, error: REMOTE_ERR.DEVICE_REVOKED }
    if (!safeEqualHex(sha256Hex(token), row.token_hash)) {
      return { ok: false, error: REMOTE_ERR.AUTH_FAILED }
    }
    this.db.prepare('UPDATE remote_devices SET last_seen_at = unixepoch(), last_ip = ? WHERE id = ?').run(ip || '', deviceId)
    return { ok: true, deviceName: row.name }
  }

  listDevices(): RemoteDeviceInfo[] {
    const rows = this.db.prepare(
      'SELECT id, name, created_at, last_seen_at, last_ip, revoked_at FROM remote_devices ORDER BY created_at DESC'
    ).all() as Array<{ id: string; name: string; created_at: number; last_seen_at: number | null; last_ip: string; revoked_at: number | null }>
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      createdAt: r.created_at,
      lastSeenAt: r.last_seen_at,
      lastIp: r.last_ip || '',
      revokedAt: r.revoked_at,
    }))
  }

  revokeDevice(id: string): void {
    this.db.prepare('UPDATE remote_devices SET revoked_at = unixepoch() WHERE id = ?').run(id)
  }

  addAudit(entry: { deviceId: string; sessionId: string; kind: string; channel: string; summary: string }): void {
    try {
      this.db.prepare(
        'INSERT INTO remote_audit_logs (device_id, session_id, kind, channel, summary) VALUES (?, ?, ?, ?, ?)'
      ).run(entry.deviceId || '', entry.sessionId || '', entry.kind || '', entry.channel || '', (entry.summary || '').slice(0, 500))
      this.auditInserts += 1
      if (this.auditInserts % 50 === 0) {
        this.db.prepare(
          'DELETE FROM remote_audit_logs WHERE id NOT IN (SELECT id FROM remote_audit_logs ORDER BY id DESC LIMIT ?)'
        ).run(AUDIT_KEEP_ROWS)
      }
    } catch (err: any) {
      logger.warn('写入远程审计日志失败:', err?.message || err)
    }
  }

  listAudit(limit = 100): RemoteAuditEntry[] {
    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500)
    const rows = this.db.prepare(
      'SELECT id, device_id, session_id, kind, channel, summary, created_at FROM remote_audit_logs ORDER BY id DESC LIMIT ?'
    ).all(safeLimit) as Array<{ id: number; device_id: string; session_id: string; kind: string; channel: string; summary: string; created_at: number }>
    return rows.map((r) => ({
      id: r.id,
      deviceId: r.device_id,
      sessionId: r.session_id,
      kind: r.kind,
      channel: r.channel,
      summary: r.summary,
      createdAt: r.created_at,
    }))
  }
}

export default RemoteAuthService
