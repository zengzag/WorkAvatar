/** 设备登录凭证有效期策略（秒）：闲置 30 天失效、最长 365 天，活跃使用自动滑动续期并同步刷新 Cookie */
export const REMOTE_DEVICE_IDLE_TTL_S = 30 * 24 * 3600
export const REMOTE_DEVICE_MAX_TTL_S = 365 * 24 * 3600
/** 浏览器 Cookie 最大保留时长（服务端仍按凭证有效期校验，活跃使用时由网关滑动刷新） */
export const REMOTE_DEVICE_COOKIE_MAX_AGE_S = REMOTE_DEVICE_MAX_TTL_S

export function computeDeviceCredentialExpiry(
  nowSec: number,
  createdAtSec: number,
  idleTtlSec = REMOTE_DEVICE_IDLE_TTL_S,
  maxTtlSec = REMOTE_DEVICE_MAX_TTL_S,
): number {
  return Math.min(nowSec + idleTtlSec, createdAtSec + maxTtlSec)
}

export function isDeviceCredentialExpired(expiresAtSec: number | null | undefined, nowSec: number): boolean {
  if (!expiresAtSec || expiresAtSec <= 0) return false
  return expiresAtSec <= nowSec
}
