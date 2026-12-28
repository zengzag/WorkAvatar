import {
  computeDeviceCredentialExpiry,
  isDeviceCredentialExpired,
  REMOTE_DEVICE_IDLE_TTL_S,
  REMOTE_DEVICE_MAX_TTL_S,
} from '../../../electron/shared/remote/device-credential'
import { SlidingWindowLimiter } from '../../../electron/shared/remote/rate-limit'
import { AbuseGuard } from '../../../electron/shared/remote/abuse-guard'
import { validateFixedPairCode } from '../../../electron/shared/remote/fixed-pair-code'

describe('fixed-pair-code', () => {
  it('固定配对码要求 9-15 位且同时包含大写、小写、数字和特殊符号', () => {
    expect(validateFixedPairCode('Abcdef12!')).toEqual({ ok: true })
    expect(validateFixedPairCode('Admin@2026!')).toEqual({ ok: true })
    expect(validateFixedPairCode('Ab1!56789012345')).toEqual({ ok: true })
    expect(validateFixedPairCode('Abc1234!')).toEqual({ ok: false, error: 'length' })
    expect(validateFixedPairCode('Abcdef12!1234567')).toEqual({ ok: false, error: 'length' })
    expect(validateFixedPairCode('abcdef12!')).toEqual({ ok: false, error: 'charset' })
    expect(validateFixedPairCode('ABCDEF12!')).toEqual({ ok: false, error: 'charset' })
    expect(validateFixedPairCode('Abcdefgh!')).toEqual({ ok: false, error: 'charset' })
    expect(validateFixedPairCode('Abcdef123')).toEqual({ ok: false, error: 'charset' })
    expect(validateFixedPairCode('Abcdef1 !')).toEqual({ ok: false, error: 'charset' })
    expect(validateFixedPairCode('Abcdef12！')).toEqual({ ok: false, error: 'charset' })
  })
})

describe('device-credential', () => {
  it('默认有效期为闲置 30 天、最长 365 天', () => {
    expect(REMOTE_DEVICE_IDLE_TTL_S).toBe(30 * 24 * 3600)
    expect(REMOTE_DEVICE_MAX_TTL_S).toBe(365 * 24 * 3600)
  })

  it('滑动续期受闲置时长与最长有效期双重限制', () => {
    const now = 1_000_000
    expect(computeDeviceCredentialExpiry(now, now)).toBe(now + REMOTE_DEVICE_IDLE_TTL_S)
    const oldCreated = now - REMOTE_DEVICE_MAX_TTL_S + 100
    expect(computeDeviceCredentialExpiry(now, oldCreated)).toBe(now + 100)
  })

  it('过期判定', () => {
    expect(isDeviceCredentialExpired(null, 100)).toBe(false)
    expect(isDeviceCredentialExpired(0, 100)).toBe(false)
    expect(isDeviceCredentialExpired(100, 100)).toBe(true)
    expect(isDeviceCredentialExpired(101, 100)).toBe(false)
  })
})

describe('SlidingWindowLimiter', () => {
  it('窗口内超过阈值后限流，过期后恢复，按 key 隔离', () => {
    const limiter = new SlidingWindowLimiter(1000, 3)
    for (let i = 0; i < 3; i += 1) limiter.recordFailure('a', 100 + i)
    expect(limiter.isBlocked('a', 200)).toBe(true)
    expect(limiter.isBlocked('b', 200)).toBe(false)
    expect(limiter.isBlocked('a', 1101)).toBe(false)
    limiter.reset('a')
    expect(limiter.isBlocked('a', 200)).toBe(false)
  })
})

describe('AbuseGuard', () => {
  it('窗口内异常探测达到阈值后封禁，到期自动解封', () => {
    const guard = new AbuseGuard({ windowMs: 1000, suspiciousThreshold: 3, banMs: 5000 })
    expect(guard.recordSuspicious('1.1.1.1', 100)).toBe(false)
    expect(guard.recordSuspicious('1.1.1.1', 200)).toBe(false)
    expect(guard.recordSuspicious('1.1.1.1', 300)).toBe(true)
    expect(guard.isBanned('1.1.1.1', 400)).toBe(true)
    expect(guard.isBanned('2.2.2.2', 400)).toBe(false)
    // 封禁期间不再累计
    expect(guard.recordSuspicious('1.1.1.1', 500)).toBe(false)
    expect(guard.isBanned('1.1.1.1', 5300)).toBe(false)
    // 解封后重新计数
    expect(guard.recordSuspicious('1.1.1.1', 5400)).toBe(false)
  })

  it('窗口过期后计数重置', () => {
    const guard = new AbuseGuard({ windowMs: 1000, suspiciousThreshold: 3 })
    guard.recordSuspicious('1.1.1.1', 100)
    guard.recordSuspicious('1.1.1.1', 200)
    expect(guard.recordSuspicious('1.1.1.1', 1500)).toBe(false)
    expect(guard.isBanned('1.1.1.1', 1500)).toBe(false)
  })

  it('短时连接洪峰触发封禁', () => {
    const guard = new AbuseGuard({ connectionWindowMs: 1000, connectionThreshold: 4, banMs: 5000 })
    for (let i = 0; i < 3; i += 1) expect(guard.recordConnection('1.1.1.1', 100 + i)).toBe(false)
    expect(guard.recordConnection('1.1.1.1', 200)).toBe(true)
    expect(guard.isBanned('1.1.1.1', 300)).toBe(true)
  })
})
