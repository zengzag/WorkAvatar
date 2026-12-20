/** 基于滑动时间窗口的失败次数限流器（内存态，单进程有效） */
export class SlidingWindowLimiter {
  private hits = new Map<string, number[]>()

  constructor(
    private readonly windowMs: number,
    private readonly maxFailures: number,
  ) {}

  private prune(key: string, now: number): number[] {
    const list = (this.hits.get(key) || []).filter((ts) => now - ts < this.windowMs)
    if (list.length === 0) this.hits.delete(key)
    else this.hits.set(key, list)
    return list
  }

  isBlocked(key: string, now = Date.now()): boolean {
    return this.prune(key, now).length >= this.maxFailures
  }

  recordFailure(key: string, now = Date.now()): void {
    const list = this.prune(key, now)
    list.push(now)
    this.hits.set(key, list)
  }

  reset(key: string): void {
    this.hits.delete(key)
  }

  clear(): void {
    this.hits.clear()
  }
}
