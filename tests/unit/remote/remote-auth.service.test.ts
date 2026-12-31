import { DatabaseSync } from 'node:sqlite'

const state = vi.hoisted(() => ({ db: null as any }))

vi.mock('../../../electron/main/services/database.service', () => ({
  default: {
    getInstance: () => ({ getDb: () => state.db }),
  },
}))

vi.mock('../../../electron/main/services/path.service', () => ({
  default: {
    getInstance: () => ({ getDataDir: () => '' }),
  },
}))

import RemoteAuthService from '../../../electron/main/services/remote/remote-auth.service'
import { REMOTE_ERR } from '../../../electron/shared/remote/protocol'
import { REMOTE_DEVICE_MAX_TTL_S } from '../../../electron/shared/remote/device-credential'

function createDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER);
    CREATE TABLE remote_devices (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      token_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      last_seen_at INTEGER,
      last_ip TEXT DEFAULT '',
      revoked_at INTEGER,
      token_expires_at INTEGER,
      user_agent TEXT DEFAULT ''
    );
    CREATE TABLE remote_audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id TEXT NOT NULL DEFAULT '',
      session_id TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT '',
      channel TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
  `)
  return db
}

function resetAuth(): RemoteAuthService {
  ;(RemoteAuthService as any).instance = undefined
  return RemoteAuthService.getInstance()
}

describe('RemoteAuthService 设备登录凭证', () => {
  beforeEach(() => {
    state.db = createDb()
  })

  afterEach(() => {
    try { state.db?.close() } catch { /* ignore */ }
    state.db = null
  })

  it('配对签发凭证：令牌只存哈希、校验通过、吊销后立即失效', () => {
    const auth = resetAuth()
    const issued = auth.issueDevice('网页浏览器', '10.0.0.2', 'Mozilla/5.0 Test')
    expect(issued.token).toMatch(/^[a-f0-9]{64}$/)
    expect(issued.expiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000))
    const row = state.db.prepare('SELECT token_hash FROM remote_devices WHERE id = ?').get(issued.id) as { token_hash: string }
    expect(row.token_hash).not.toBe(issued.token)
    expect(row.token_hash).toMatch(/^[a-f0-9]{64}$/)

    // 校验通过且缓存命中（第二次仍通过）
    expect(auth.verifyDevice(issued.id, issued.token, '10.0.0.2', 'UA')).toEqual({ ok: true, deviceName: '网页浏览器' })
    expect(auth.verifyDevice(issued.id, issued.token, '10.0.0.3', 'UA')).toEqual({ ok: true, deviceName: '网页浏览器' })
    expect(auth.verifyDevice(issued.id, 'wrong-token', '10.0.0.2', 'UA')).toEqual({ ok: false, error: REMOTE_ERR.AUTH_FAILED })
    expect(auth.verifyDevice('not-exist', issued.token, '10.0.0.2', 'UA')).toEqual({ ok: false, error: REMOTE_ERR.AUTH_FAILED })

    // 吊销立即清缓存并拒绝
    auth.revokeDevice(issued.id)
    expect(auth.verifyDevice(issued.id, issued.token, '10.0.0.2', 'UA')).toEqual({ ok: false, error: REMOTE_ERR.DEVICE_REVOKED })
  })

  it('凭证过期被拒绝，活跃使用滑动续期且不超过最长有效期', () => {
    const auth = resetAuth()
    const issued = auth.issueDevice('网页浏览器', '10.0.0.2', 'UA')
    const now = Math.floor(Date.now() / 1000)

    // 已过期凭证：清掉缓存后重新从 DB 校验
    state.db.prepare('UPDATE remote_devices SET token_expires_at = ? WHERE id = ?').run(now - 10, issued.id)
    ;(auth as any).deviceCache.clear()
    expect(auth.verifyDevice(issued.id, issued.token, '10.0.0.2', 'UA')).toEqual({ ok: false, error: REMOTE_ERR.DEVICE_EXPIRED })

    // 活跃使用续期：延长但受创建时间 + 最长有效期约束
    const createdAt = now - 1000
    state.db.prepare('UPDATE remote_devices SET created_at = ?, token_expires_at = ? WHERE id = ?')
      .run(createdAt, now + 60, issued.id)
    ;(auth as any).deviceCache.clear()
    expect(auth.verifyDevice(issued.id, issued.token, '10.0.0.2', 'UA')).toEqual({ ok: true, deviceName: '网页浏览器' })
    const after = state.db.prepare('SELECT token_expires_at FROM remote_devices WHERE id = ?').get(issued.id) as { token_expires_at: number }
    expect(after.token_expires_at).toBeGreaterThan(now + 60)
    expect(after.token_expires_at).toBeLessThanOrEqual(createdAt + REMOTE_DEVICE_MAX_TTL_S)
  })

  it('长连接业务请求期间通过 touchDevice 滑动续期', () => {
    const auth = resetAuth()
    const issued = auth.issueDevice('网页浏览器', '10.0.0.2', 'UA')
    expect(auth.verifyDevice(issued.id, issued.token, '10.0.0.2', 'UA').ok).toBe(true)
    const now = Math.floor(Date.now() / 1000)
    const cached = (auth as any).deviceCache.get(issued.id)
    // 模拟长时间仅走 WebSocket：缓存里的有效期临近、上次刷新超过节流间隔
    cached.expiresAt = now + 60
    cached.touchedAt = Date.now() - 120_000
    state.db.prepare('UPDATE remote_devices SET token_expires_at = ?, last_seen_at = ? WHERE id = ?')
      .run(now + 60, now - 3600, issued.id)

    auth.touchDevice(issued.id)

    const row = state.db.prepare('SELECT token_expires_at, last_seen_at FROM remote_devices WHERE id = ?')
      .get(issued.id) as { token_expires_at: number; last_seen_at: number }
    expect(row.token_expires_at).toBeGreaterThan(now + 60)
    expect(row.last_seen_at).toBeGreaterThanOrEqual(now - 5)
    expect(cached.expiresAt).toBe(row.token_expires_at)
  })

  it('吊销全部设备并列出凭证信息', () => {
    const auth = resetAuth()
    const d1 = auth.issueDevice('网页浏览器', '10.0.0.2', 'UA-1')
    const d2 = auth.issueDevice('网页浏览器', '10.0.0.3', 'UA-2')
    expect(auth.verifyDevice(d1.id, d1.token, '10.0.0.2', 'UA-1').ok).toBe(true)

    const devices = auth.listDevices()
    expect(devices).toHaveLength(2)
    expect(devices[0].expiresAt).toBeGreaterThan(0)
    expect(devices.map((d) => d.userAgent).sort()).toEqual(['UA-1', 'UA-2'])

    expect(auth.revokeAllDevices()).toBe(2)
    expect(auth.verifyDevice(d1.id, d1.token, '10.0.0.2', 'UA-1')).toEqual({ ok: false, error: REMOTE_ERR.DEVICE_REVOKED })
    expect(auth.verifyDevice(d2.id, d2.token, '10.0.0.3', 'UA-2')).toEqual({ ok: false, error: REMOTE_ERR.DEVICE_REVOKED })
    expect(auth.revokeAllDevices()).toBe(0)
  })

  it('固定配对码：可选能力，与一次性配对码并存且清除后不影响一次性配对码', () => {
    const auth = resetAuth()
    expect(auth.setFixedPairCode('weak')).toEqual({ success: false, error: REMOTE_ERR.FIXED_CODE_WEAK })
    expect(auth.hasFixedPairCode()).toBe(false)
    const pairing = auth.ensurePairingCode()
    expect(pairing.code).toMatch(/^\d{6}$/)
    expect(auth.setFixedPairCode('Admin@2026!')).toEqual({ success: true })
    expect(auth.hasFixedPairCode()).toBe(true)
    const stored = state.db.prepare("SELECT value FROM settings WHERE key = 'remote_fixed_pair_code'").get() as { value: string }
    expect(stored.value).not.toContain('Admin@2026!')
    // 设置固定码不会作废当前一次性配对码
    expect(auth.getPairingInfo()?.code).toBe(pairing.code)

    // 固定配对码可重复使用
    expect(auth.verifyPairCode('Admin@2026!', '10.0.0.2')).toEqual({ ok: true })
    expect(auth.verifyPairCode('Admin@2026!', '10.0.0.3')).toEqual({ ok: true })
    // 一次性配对码同时可用，且使用后作废
    expect(auth.verifyPairCode(pairing.code, '10.0.0.4')).toEqual({ ok: true })
    expect(auth.verifyPairCode(pairing.code, '10.0.0.5')).toEqual({ ok: false, error: REMOTE_ERR.PAIR_CODE_INVALID })
    expect(auth.verifyPairCode('Admin@2026!', '10.0.0.5')).toEqual({ ok: true })

    // 固定配对码同样受按 IP 锁定保护，其他 IP 不受影响
    for (let i = 0; i < 4; i += 1) auth.verifyPairCode('wrong-code', '10.0.0.6')
    expect(auth.verifyPairCode('wrong-code', '10.0.0.6')).toEqual({ ok: false, error: REMOTE_ERR.PAIR_LOCKED })
    expect(auth.verifyPairCode('Admin@2026!', '10.0.0.6')).toEqual({ ok: false, error: REMOTE_ERR.PAIR_LOCKED })
    expect(auth.verifyPairCode('Admin@2026!', '10.0.0.7')).toEqual({ ok: true })

    // 清除固定配对码：固定码不再可用，一次性配对码不受影响
    const pairing2 = auth.ensurePairingCode()
    auth.clearFixedPairCode()
    expect(auth.hasFixedPairCode()).toBe(false)
    expect(auth.verifyPairCode('Admin@2026!', '10.0.0.8')).toEqual({ ok: false, error: REMOTE_ERR.PAIR_CODE_INVALID })
    expect(auth.verifyPairCode(pairing2.code, '10.0.0.8')).toEqual({ ok: true })
    expect(auth.verifyPairCode(pairing2.code, '10.0.0.9')).toEqual({ ok: false, error: REMOTE_ERR.PAIR_CODE_EXPIRED })
  })

  it('删除设备记录会移除数据并拒绝旧凭证', () => {
    const auth = resetAuth()
    const issued = auth.issueDevice('网页浏览器', '10.0.0.2', 'UA')
    expect(auth.verifyDevice(issued.id, issued.token, '10.0.0.2', 'UA').ok).toBe(true)
    expect(auth.deleteDevice(issued.id)).toBe(true)
    expect(auth.deleteDevice(issued.id)).toBe(false)
    expect(auth.listDevices()).toHaveLength(0)
    expect(auth.verifyDevice(issued.id, issued.token, '10.0.0.2', 'UA')).toEqual({
      ok: false,
      error: REMOTE_ERR.AUTH_FAILED,
    })
  })

  it('配对码：同 IP 连错 5 次锁定该 IP，其他 IP 仍可使用；配对码一次性', () => {
    const auth = resetAuth()
    const { code } = auth.ensurePairingCode()
    const wrong = code === '000000' ? '111111' : '000000'
    for (let i = 0; i < 4; i += 1) {
      expect(auth.verifyPairCode(wrong, '10.0.0.2')).toEqual({ ok: false, error: REMOTE_ERR.PAIR_CODE_INVALID })
    }
    expect(auth.verifyPairCode(wrong, '10.0.0.2')).toEqual({ ok: false, error: REMOTE_ERR.PAIR_LOCKED })
    // 同 IP 锁定期间正确配对码也拒绝
    expect(auth.verifyPairCode(code, '10.0.0.2')).toEqual({ ok: false, error: REMOTE_ERR.PAIR_LOCKED })
    // 其他 IP 不受影响
    expect(auth.verifyPairCode(code, '10.0.0.3')).toEqual({ ok: true })
    // 一次性：已消耗
    expect(auth.verifyPairCode(code, '10.0.0.4')).toEqual({ ok: false, error: REMOTE_ERR.PAIR_CODE_EXPIRED })

    // 主动生成新配对码会解除 IP 锁定
    const { code: lockedCode } = auth.generatePairingCode()
    const wrong2 = lockedCode === '000000' ? '111111' : '000000'
    for (let i = 0; i < 5; i += 1) auth.verifyPairCode(wrong2, '10.0.0.2')
    expect(auth.verifyPairCode(lockedCode, '10.0.0.2')).toEqual({ ok: false, error: REMOTE_ERR.PAIR_LOCKED })
    const { code: fresh } = auth.generatePairingCode()
    expect(auth.verifyPairCode(fresh, '10.0.0.2')).toEqual({ ok: true })
  })

  it('配对码：多 IP 累计错误达到全局阈值后全局锁定并作废配对码', () => {
    const auth = resetAuth()
    const { code } = auth.ensurePairingCode()
    const wrong = code === '000000' ? '111111' : '000000'
    let lastError = ''
    for (let ipIdx = 0; ipIdx < 5; ipIdx += 1) {
      for (let i = 0; i < 4; i += 1) {
        const result = auth.verifyPairCode(wrong, `10.0.1.${ipIdx}`)
        if (!result.ok) lastError = result.error
      }
    }
    expect(lastError).toBe(REMOTE_ERR.PAIR_LOCKED)
    expect(auth.verifyPairCode(code, '10.0.9.9')).toEqual({ ok: false, error: REMOTE_ERR.PAIR_LOCKED })
    // 重新生成配对码会重置锁定
    const next = auth.ensurePairingCode()
    expect(next.code).toMatch(/^\d{6}$/)
    expect(auth.verifyPairCode(next.code, '10.0.9.9')).toEqual({ ok: true })
  })

  it('登录失败限流按 IP 隔离，可重置', () => {
    const auth = resetAuth()
    for (let i = 0; i < 20; i += 1) auth.recordLoginFailure('10.0.0.2')
    expect(auth.isLoginRateLimited('10.0.0.2')).toBe(true)
    expect(auth.isLoginRateLimited('10.0.0.3')).toBe(false)
    auth.clearLoginFailures('10.0.0.2')
    expect(auth.isLoginRateLimited('10.0.0.2')).toBe(false)
  })

  it('策略严格模式与高危通道设置可持久化，并兼容旧策略 JSON', () => {
    const auth = resetAuth()
    const saved = auth.setPolicy({ strict: false, allowElevated: ['a', 'a', 'b'] })
    expect(saved).toEqual({ strict: false, allowElevated: ['a', 'b'] })
    const got = auth.getPolicy()
    expect(got).toEqual({ strict: false, allowElevated: ['a', 'b'] })
    got.allowElevated.push('mutated')
    expect(auth.getPolicy().allowElevated).toEqual(['a', 'b'])

    state.db.prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES ('remote_access_policy', ?, unixepoch()) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(JSON.stringify({ strict: true, allowElevated: ['x'] }))
    const fresh = resetAuth()
    expect(fresh.getPolicy()).toEqual({ strict: true, allowElevated: ['x'] })
  })
})
