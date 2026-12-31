import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { generate as generateSelfSignedCert } from 'selfsigned'
import DatabaseService from '../database.service'
import PathService from '../path.service'
import { createLogger } from '../logger'
import { REMOTE_DEFAULT_PORT, REMOTE_ERR } from '../../../shared/remote/protocol'
import {
  computeDeviceCredentialExpiry,
  isDeviceCredentialExpired,
  REMOTE_DEVICE_IDLE_TTL_S,
} from '../../../shared/remote/device-credential'
import { SlidingWindowLimiter } from '../../../shared/remote/rate-limit'
import { validateFixedPairCode } from '../../../shared/remote/fixed-pair-code'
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
const SETTING_FIXED_PAIR_CODE = 'remote_fixed_pair_code'

const DEFAULT_POLICY: RemotePolicy = { strict: true, allowElevated: [] }
const PAIR_CODE_TTL_MS = 5 * 60 * 1000
const PAIR_MAX_FAILURES_PER_IP = 5
const PAIR_GLOBAL_MAX_FAILURES = 20
const PAIR_LOCK_MS = 5 * 60 * 1000
const LOGIN_RATE_WINDOW_MS = 10 * 60 * 1000
const LOGIN_RATE_MAX_FAILURES = 20
const DEVICE_TOUCH_INTERVAL_MS = 60 * 1000
const AUDIT_KEEP_ROWS = 2000

export interface RemoteCertInfo {
  key: string
  cert: string
  fingerprint: string
}

export type VerifyResult = { ok: true; deviceName: string } | { ok: false; error: string }

interface DeviceCacheEntry {
  tokenHash: string
  name: string
  createdAt: number
  expiresAt: number
  touchedAt: number
  userAgent: string
}

interface PairIpState {
  failures: number
  lockedUntil: number
  updatedAt: number
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex')
}

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b))
}

function sanitizeUserAgent(input: string): string {
  return String(input || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 300)
}

/**
 * 远程访问的配置、配对与设备登录凭证管理：
 * - 自签证书（首次开启时生成，存 dataDir/remote/tls，指纹用于核对主机身份）
 * - 一次性配对码（5 分钟有效、按 IP 错 5 次锁 5 分钟、全局错 20 次锁 5 分钟）
 * - 设备登录凭证（与 IP 无关：A 端只存 sha256，浏览器端保存在 HttpOnly Cookie；
 *   闲置 30 天失效、最长 365 天，活跃使用自动滑动续期（含长连接期间），可单个/全部吊销）
 * - 远程操作审计日志
 */
export class RemoteAuthService {
  private static instance: RemoteAuthService
  private certInfo: RemoteCertInfo | null = null
  private pairing: { code: string; expiresAt: number } | null = null
  private pairFailures = 0
  private pairLockedUntil = 0
  private pairIpStates = new Map<string, PairIpState>()
  private loginLimiter = new SlidingWindowLimiter(LOGIN_RATE_WINDOW_MS, LOGIN_RATE_MAX_FAILURES)
  private deviceCache = new Map<string, DeviceCacheEntry>()
  private policyCache: RemotePolicy | null = null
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
    if (this.policyCache) {
      return {
        strict: this.policyCache.strict,
        allowElevated: [...this.policyCache.allowElevated],
      }
    }
    let policy: RemotePolicy = { ...DEFAULT_POLICY, allowElevated: [] }
    const raw = this.getSetting(SETTING_POLICY)
    if (raw) {
      try {
        const parsed = JSON.parse(raw)
        policy = {
          strict: parsed?.strict !== false,
          allowElevated: Array.isArray(parsed?.allowElevated)
            ? parsed.allowElevated.filter((x: unknown): x is string => typeof x === 'string')
            : [],
        }
      } catch {
        /* 配置损坏时回退默认策略 */
      }
    }
    this.policyCache = policy
    return {
      strict: policy.strict,
      allowElevated: [...policy.allowElevated],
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
    this.policyCache = next
    return { ...next, allowElevated: [...next.allowElevated] }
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

  private parseFixedPairCodeHash(): { salt: Buffer; hash: Buffer } | null {
    const raw = this.getSetting(SETTING_FIXED_PAIR_CODE)
    if (!raw) return null
    const idx = raw.indexOf(':')
    if (idx <= 0) return null
    try {
      const salt = Buffer.from(raw.slice(0, idx), 'hex')
      const hash = Buffer.from(raw.slice(idx + 1), 'hex')
      if (!salt.length || !hash.length) return null
      return { salt, hash }
    } catch {
      return null
    }
  }

  hasFixedPairCode(): boolean {
    return !!this.parseFixedPairCodeHash()
  }

  private verifyFixedPairCode(input: string): boolean {
    const stored = this.parseFixedPairCodeHash()
    if (!stored) return false
    try {
      const actual = crypto.scryptSync(input, stored.salt, stored.hash.length)
      return actual.length === stored.hash.length && crypto.timingSafeEqual(actual, stored.hash)
    } catch {
      return false
    }
  }

  /** 设置固定配对码（只存 scrypt 哈希）；可选能力，与一次性配对码并存 */
  setFixedPairCode(code: string): { success: true } | { success: false; error: string } {
    const value = String(code || '')
    if (!validateFixedPairCode(value).ok) {
      return { success: false, error: REMOTE_ERR.FIXED_CODE_WEAK }
    }
    const salt = crypto.randomBytes(16)
    const hash = crypto.scryptSync(value, salt, 32)
    this.setSetting(SETTING_FIXED_PAIR_CODE, `${salt.toString('hex')}:${hash.toString('hex')}`)
    this.pairFailures = 0
    this.pairLockedUntil = 0
    this.pairIpStates.clear()
    return { success: true }
  }

  /** 清除固定配对码（不影响一次性配对码） */
  clearFixedPairCode(): void {
    this.db.prepare('DELETE FROM settings WHERE key = ?').run(SETTING_FIXED_PAIR_CODE)
    this.pairFailures = 0
    this.pairLockedUntil = 0
    this.pairIpStates.clear()
  }

  private createPairingCode(): RemotePairingInfo {
    const now = Date.now()
    const code = crypto.randomInt(0, 1000000).toString().padStart(6, '0')
    this.pairing = { code, expiresAt: now + PAIR_CODE_TTL_MS }
    this.pairFailures = 0
    this.pairLockedUntil = 0
    this.pairIpStates.clear()
    return { ...this.pairing }
  }

  /** 生成（或返回当前有效的）一次性配对码 */
  ensurePairingCode(): RemotePairingInfo {
    const now = Date.now()
    if (this.pairing && this.pairing.expiresAt > now) {
      return { ...this.pairing }
    }
    return this.createPairingCode()
  }

  /** 用户在设置页主动点击「生成配对码」：强制换新码并解除配对锁定 */
  generatePairingCode(): RemotePairingInfo {
    return this.createPairingCode()
  }

  getPairingInfo(): RemotePairingInfo | null {
    if (!this.pairing) return null
    if (this.pairing.expiresAt <= Date.now()) {
      this.pairing = null
      return null
    }
    return { ...this.pairing }
  }

  private getPairIpState(ip: string, now: number): PairIpState {
    const key = ip || 'unknown'
    let state = this.pairIpStates.get(key)
    if (!state) {
      state = { failures: 0, lockedUntil: 0, updatedAt: now }
    } else if (state.lockedUntil && state.lockedUntil <= now) {
      state = { failures: 0, lockedUntil: 0, updatedAt: now }
    }
    this.pairIpStates.set(key, state)
    return state
  }

  private prunePairIpStates(now: number): void {
    if (this.pairIpStates.size <= 256) return
    for (const [key, state] of this.pairIpStates) {
      if (now - state.updatedAt > PAIR_LOCK_MS && state.lockedUntil <= now) {
        this.pairIpStates.delete(key)
      }
    }
  }

  verifyPairCode(code: string, ip = ''): { ok: true } | { ok: false; error: string } {
    const now = Date.now()
    const ipState = this.getPairIpState(ip, now)
    if (ipState.lockedUntil > now || this.pairLockedUntil > now) {
      return { ok: false, error: REMOTE_ERR.PAIR_LOCKED }
    }
    const fixed = this.hasFixedPairCode()
    if (this.pairing && this.pairing.expiresAt <= now) this.pairing = null
    if (!fixed && !this.pairing) {
      return { ok: false, error: REMOTE_ERR.PAIR_CODE_EXPIRED }
    }
    const input = String(code || '').trim()
    const fixedMatch = fixed && this.verifyFixedPairCode(input)
    const pairingMatch = !!this.pairing && safeEqualHex(sha256Hex(input), sha256Hex(this.pairing.code))
    if (!fixedMatch && !pairingMatch) {
      ipState.failures += 1
      ipState.updatedAt = now
      this.pairFailures += 1
      this.prunePairIpStates(now)
      if (ipState.failures >= PAIR_MAX_FAILURES_PER_IP) {
        ipState.lockedUntil = now + PAIR_LOCK_MS
        return { ok: false, error: REMOTE_ERR.PAIR_LOCKED }
      }
      if (this.pairFailures >= PAIR_GLOBAL_MAX_FAILURES) {
        this.pairFailures = 0
        this.pairLockedUntil = now + PAIR_LOCK_MS
        this.pairing = null
        return { ok: false, error: REMOTE_ERR.PAIR_LOCKED }
      }
      return { ok: false, error: REMOTE_ERR.PAIR_CODE_INVALID }
    }
    // 一次性配对码：配对成功即作废；固定配对码：可重复使用且不影响一次性配对码
    if (pairingMatch) this.pairing = null
    this.pairFailures = 0
    this.pairIpStates.delete(ip || 'unknown')
    return { ok: true }
  }

  isLoginRateLimited(ip: string): boolean {
    return this.loginLimiter.isBlocked(ip || 'unknown')
  }

  recordLoginFailure(ip: string): void {
    this.loginLimiter.recordFailure(ip || 'unknown')
  }

  clearLoginFailures(ip: string): void {
    this.loginLimiter.reset(ip || 'unknown')
  }

  getFingerprint(): string {
    return this.certInfo?.fingerprint || ''
  }

  issueDevice(name: string, ip: string, userAgent = ''): { id: string; token: string; name: string; expiresAt: number } {
    const id = crypto.randomUUID()
    const token = crypto.randomBytes(32).toString('hex')
    const deviceName = (name || '').trim().slice(0, 60) || '未命名设备'
    const nowSec = Math.floor(Date.now() / 1000)
    const expiresAt = computeDeviceCredentialExpiry(nowSec, nowSec)
    this.db.prepare(
      'INSERT INTO remote_devices (id, name, token_hash, created_at, last_seen_at, last_ip, token_expires_at, user_agent) VALUES (?, ?, ?, ?, unixepoch(), ?, ?, ?)'
    ).run(id, deviceName, sha256Hex(token), nowSec, ip || '', expiresAt, sanitizeUserAgent(userAgent))
    return { id, token, name: deviceName, expiresAt }
  }

  verifyDevice(deviceId: string, token: string, ip: string, userAgent = ''): VerifyResult {
    if (!deviceId || !token) return { ok: false, error: REMOTE_ERR.AUTH_FAILED }
    const tokenHash = sha256Hex(token)
    const nowMs = Date.now()
    const nowSec = Math.floor(nowMs / 1000)
    const ua = sanitizeUserAgent(userAgent)

    const cached = this.deviceCache.get(deviceId)
    if (cached) {
      if (!safeEqualHex(tokenHash, cached.tokenHash)) {
        return { ok: false, error: REMOTE_ERR.AUTH_FAILED }
      }
      if (isDeviceCredentialExpired(cached.expiresAt, nowSec)) {
        this.deviceCache.delete(deviceId)
        return { ok: false, error: REMOTE_ERR.DEVICE_EXPIRED }
      }
      if (nowMs - cached.touchedAt >= DEVICE_TOUCH_INTERVAL_MS) {
        const nextExpiry = Math.max(cached.expiresAt, computeDeviceCredentialExpiry(nowSec, cached.createdAt))
        try {
          this.db.prepare(
            'UPDATE remote_devices SET last_seen_at = unixepoch(), last_ip = ?, user_agent = ?, token_expires_at = ? WHERE id = ? AND revoked_at IS NULL'
          ).run(ip || '', ua || cached.userAgent, nextExpiry, deviceId)
        } catch (err: any) {
          logger.warn('更新设备活跃时间失败:', err?.message || err)
        }
        cached.expiresAt = nextExpiry
        cached.touchedAt = nowMs
        if (ua) cached.userAgent = ua
      }
      return { ok: true, deviceName: cached.name }
    }

    const row = this.db.prepare(
      'SELECT id, name, token_hash, revoked_at, created_at, token_expires_at, last_seen_at, user_agent FROM remote_devices WHERE id = ?'
    ).get(deviceId) as {
      id: string
      name: string
      token_hash: string
      revoked_at: number | null
      created_at: number
      token_expires_at: number | null
      last_seen_at: number | null
      user_agent: string | null
    } | undefined
    if (!row) return { ok: false, error: REMOTE_ERR.AUTH_FAILED }
    if (row.revoked_at) return { ok: false, error: REMOTE_ERR.DEVICE_REVOKED }
    if (!safeEqualHex(tokenHash, row.token_hash)) {
      return { ok: false, error: REMOTE_ERR.AUTH_FAILED }
    }
    const createdAt = row.created_at || nowSec
    const storedExpiry = row.token_expires_at
      ?? (row.last_seen_at || createdAt) + REMOTE_DEVICE_IDLE_TTL_S
    if (isDeviceCredentialExpired(storedExpiry, nowSec)) {
      return { ok: false, error: REMOTE_ERR.DEVICE_EXPIRED }
    }
    const nextExpiry = Math.max(storedExpiry, computeDeviceCredentialExpiry(nowSec, createdAt))
    const effectiveUa = ua || row.user_agent || ''
    this.db.prepare(
      'UPDATE remote_devices SET last_seen_at = unixepoch(), last_ip = ?, user_agent = ?, token_expires_at = ? WHERE id = ?'
    ).run(ip || '', effectiveUa, nextExpiry, deviceId)
    this.deviceCache.set(deviceId, {
      tokenHash,
      name: row.name,
      createdAt,
      expiresAt: nextExpiry,
      touchedAt: nowMs,
      userAgent: effectiveUa,
    })
    return { ok: true, deviceName: row.name }
  }

  /**
   * 活跃长连接续期：浏览器页面打开后所有业务调用都走 WebSocket，
   * 若期间没有 HTTP 请求，仅在 verifyDevice 时滑动续期会导致凭证在活跃使用中过期。
   * 由网关在 WS 请求/事件帧上调用（内部按 60 秒节流，只更新缓存命中的设备）。
   */
  touchDevice(deviceId: string): void {
    if (!deviceId) return
    const cached = this.deviceCache.get(deviceId)
    if (!cached) return
    const nowMs = Date.now()
    if (nowMs - cached.touchedAt < DEVICE_TOUCH_INTERVAL_MS) return
    const nowSec = Math.floor(nowMs / 1000)
    const nextExpiry = Math.max(cached.expiresAt, computeDeviceCredentialExpiry(nowSec, cached.createdAt))
    try {
      this.db.prepare(
        'UPDATE remote_devices SET last_seen_at = unixepoch(), token_expires_at = ? WHERE id = ? AND revoked_at IS NULL'
      ).run(nextExpiry, deviceId)
    } catch (err: any) {
      logger.warn('更新设备活跃时间失败:', err?.message || err)
    }
    cached.expiresAt = nextExpiry
    cached.touchedAt = nowMs
  }

  listDevices(): RemoteDeviceInfo[] {
    const rows = this.db.prepare(
      'SELECT id, name, created_at, last_seen_at, last_ip, revoked_at, token_expires_at, user_agent FROM remote_devices ORDER BY created_at DESC'
    ).all() as Array<{
      id: string
      name: string
      created_at: number
      last_seen_at: number | null
      last_ip: string
      revoked_at: number | null
      token_expires_at: number | null
      user_agent: string | null
    }>
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      createdAt: r.created_at,
      lastSeenAt: r.last_seen_at,
      lastIp: r.last_ip || '',
      revokedAt: r.revoked_at,
      expiresAt: r.token_expires_at,
      userAgent: r.user_agent || '',
    }))
  }

  revokeDevice(id: string): void {
    this.db.prepare('UPDATE remote_devices SET revoked_at = unixepoch() WHERE id = ?').run(id)
    this.deviceCache.delete(id)
  }

  deleteDevice(id: string): boolean {
    const result = this.db.prepare('DELETE FROM remote_devices WHERE id = ?').run(id)
    this.deviceCache.delete(id)
    return Number((result as any)?.changes || 0) > 0
  }

  revokeAllDevices(): number {
    const result = this.db.prepare('UPDATE remote_devices SET revoked_at = unixepoch() WHERE revoked_at IS NULL').run()
    this.deviceCache.clear()
    return Number((result as any)?.changes || 0)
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
