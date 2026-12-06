import { createLogger } from '../../logger'

const logger = createLogger('LLMRetry')

/** LLM 请求失败后的重试间隔（毫秒）：依次重试 3 次，仍失败才抛出 */
export const LLM_RETRY_DELAYS_MS: readonly number[] = [5000, 10000, 30000]

export function isAbortError(error: unknown): boolean {
  if (!error) return false
  const e = error as any
  if (e.name === 'AbortError' || e.code === 'ABORT_ERR') return true
  return typeof e.message === 'string' && /abort/i.test(e.message)
}

/** 提取 HTTP 状态码：优先读取错误对象字段，兼容 SDK 把状态码拼进 message 的形式 */
function extractStatus(error: unknown): number {
  const e = error as any
  const direct = Number(e?.status ?? e?.statusCode ?? 0)
  if (direct) return direct
  const message = typeof e?.message === 'string' ? e.message : ''
  const matched = /^\s*(\d{3})\b/.exec(message) || /\((\d{3})\)/.exec(message)
  return matched ? Number(matched[1]) : 0
}

/** 是否值得重试：用户中止与明确的 4xx 客户端错误（408/429 除外）不重试 */
export function isRetryableLlmError(error: unknown): boolean {
  if (!error || isAbortError(error)) return false
  // 调用方明确标记不可重试（如流式已输出部分内容，重试会导致内容重复）
  if ((error as any).retryable === false) return false
  const status = extractStatus(error)
  if (!status) return true
  return status === 408 || status === 429 || status >= 500
}

function createAbortError(): Error {
  const err = new Error('LLM request aborted')
  err.name = 'AbortError'
  return err
}

/** 等待指定时间；期间 signal 中止则立即以 AbortError 退出 */
export function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError())
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(createAbortError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface LlmRetryOptions {
  signal?: AbortSignal
  /** 重试间隔序列，长度即最大重试次数；默认 5s / 10s / 30s */
  delays?: readonly number[]
  onRetry?: (error: unknown, retryIndex: number, delayMs: number) => void
}

/** 执行一次 LLM 调用，失败时按间隔序列自动重试；耗尽仍未成功则抛出最后一次错误 */
export async function withLlmRetry<T>(run: () => Promise<T>, opts: LlmRetryOptions = {}): Promise<T> {
  const delays = opts.delays ?? LLM_RETRY_DELAYS_MS
  for (let attempt = 0; ; attempt++) {
    try {
      return await run()
    } catch (error) {
      if (attempt >= delays.length || opts.signal?.aborted || !isRetryableLlmError(error)) {
        throw error
      }
      const delayMs = delays[attempt]
      opts.onRetry?.(error, attempt, delayMs)
      logger.warn(`LLM call failed, retrying in ${delayMs}ms (retry ${attempt + 1}/${delays.length}): ${(error as Error)?.message || String(error)}`)
      await sleepWithSignal(delayMs, opts.signal)
    }
  }
}
