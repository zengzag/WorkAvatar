export const PORT_SCAN_WINDOW_MS = 60 * 1000
export const PORT_SCAN_SUSPICIOUS_THRESHOLD = 15
export const PORT_SCAN_CONNECTION_WINDOW_MS = 10 * 1000
export const PORT_SCAN_CONNECTION_THRESHOLD = 120
export const PORT_SCAN_BAN_MS = 30 * 60 * 1000

export interface AbuseGuardOptions {
  windowMs?: number
  suspiciousThreshold?: number
  connectionWindowMs?: number
  connectionThreshold?: number
  banMs?: number
}

/** 端口扫描 / 非法访问防护：按 IP 统计异常探测与短时连接洪峰，超阈值临时封禁 */
export class AbuseGuard {
  private readonly windowMs: number
  private readonly suspiciousThreshold: number
  private readonly connectionWindowMs: number
  private readonly connectionThreshold: number
  private readonly banMs: number
  private suspicious = new Map<string, number[]>()
  private connections = new Map<string, number[]>()
  private bans = new Map<string, number>()

  constructor(options: AbuseGuardOptions = {}) {
    this.windowMs = options.windowMs ?? PORT_SCAN_WINDOW_MS
    this.suspiciousThreshold = options.suspiciousThreshold ?? PORT_SCAN_SUSPICIOUS_THRESHOLD
    this.connectionWindowMs = options.connectionWindowMs ?? PORT_SCAN_CONNECTION_WINDOW_MS
    this.connectionThreshold = options.connectionThreshold ?? PORT_SCAN_CONNECTION_THRESHOLD
    this.banMs = options.banMs ?? PORT_SCAN_BAN_MS
  }

  private pruneList(map: Map<string, number[]>, key: string, windowMs: number, now: number): number[] {
    const list = (map.get(key) || []).filter((ts) => now - ts < windowMs)
    if (list.length === 0) map.delete(key)
    else map.set(key, list)
    return list
  }

  private pruneStaleMaps(now: number): void {
    if (this.suspicious.size > 512) {
      for (const [key, list] of this.suspicious) {
        if (!list.some((ts) => now - ts < this.windowMs)) this.suspicious.delete(key)
      }
    }
    if (this.connections.size > 512) {
      for (const [key, list] of this.connections) {
        if (!list.some((ts) => now - ts < this.connectionWindowMs)) this.connections.delete(key)
      }
    }
    if (this.bans.size > 512) {
      for (const [key, until] of this.bans) {
        if (until <= now) this.bans.delete(key)
      }
    }
  }

  isBanned(ip: string, now = Date.now()): boolean {
    if (!ip) return false
    const until = this.bans.get(ip)
    if (!until) return false
    if (until <= now) {
      this.bans.delete(ip)
      return false
    }
    return true
  }

  ban(ip: string, now = Date.now(), durationMs = this.banMs): void {
    if (!ip) return
    this.bans.set(ip, now + durationMs)
    this.suspicious.delete(ip)
    this.connections.delete(ip)
  }

  unban(ip: string): void {
    this.bans.delete(ip)
  }

  /** 记录一次异常访问；返回 true 表示本次触发封禁 */
  recordSuspicious(ip: string, now = Date.now()): boolean {
    if (!ip || this.isBanned(ip, now)) return false
    const list = this.pruneList(this.suspicious, ip, this.windowMs, now)
    list.push(now)
    this.suspicious.set(ip, list)
    this.pruneStaleMaps(now)
    if (list.length >= this.suspiciousThreshold) {
      this.ban(ip, now)
      return true
    }
    return false
  }

  /** 记录一次 TCP 连接；返回 true 表示本次触发封禁 */
  recordConnection(ip: string, now = Date.now()): boolean {
    if (!ip || this.isBanned(ip, now)) return false
    const list = this.pruneList(this.connections, ip, this.connectionWindowMs, now)
    list.push(now)
    this.connections.set(ip, list)
    this.pruneStaleMaps(now)
    if (list.length >= this.connectionThreshold) {
      this.ban(ip, now)
      return true
    }
    return false
  }
}
