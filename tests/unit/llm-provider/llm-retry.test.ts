import { describe, it, expect } from 'vitest'
import {
  LLM_RETRY_DELAYS_MS,
  isRetryableLlmError,
  sleepWithSignal,
  withLlmRetry,
} from '../../../electron/main/services/agent/llm/llm-retry'

describe('isRetryableLlmError', () => {
  it('网络/超时等无状态码错误可重试', () => {
    expect(isRetryableLlmError(new Error('socket hang up'))).toBe(true)
    expect(isRetryableLlmError(new Error('LLM 流式请求失败'))).toBe(true)
  })

  it('408 / 429 / 5xx 可重试，其余 4xx 不重试', () => {
    const withStatus = (status: number) => Object.assign(new Error('x'), { status })
    expect(isRetryableLlmError(withStatus(408))).toBe(true)
    expect(isRetryableLlmError(withStatus(429))).toBe(true)
    expect(isRetryableLlmError(withStatus(500))).toBe(true)
    expect(isRetryableLlmError(withStatus(400))).toBe(false)
    expect(isRetryableLlmError(withStatus(401))).toBe(false)
    expect(isRetryableLlmError(withStatus(404))).toBe(false)
  })

  it('状态码仅存在于 message 时同样可识别（pi-ai 流式错误形态）', () => {
    expect(isRetryableLlmError(new Error('400: {"error":{"message":"bad request"}}'))).toBe(false)
    expect(isRetryableLlmError(new Error('401 Unauthorized'))).toBe(false)
    expect(isRetryableLlmError(new Error('E2E injected upstream failure (503): upstream'))).toBe(true)
    expect(isRetryableLlmError(new Error('fetch failed'))).toBe(true)
  })

  it('中止与显式标记不可重试的错误不重试', () => {
    const abort = new Error('aborted')
    abort.name = 'AbortError'
    expect(isRetryableLlmError(abort)).toBe(false)
    expect(isRetryableLlmError(Object.assign(new Error('已输出内容'), { retryable: false }))).toBe(false)
    expect(isRetryableLlmError(undefined)).toBe(false)
  })
})

describe('withLlmRetry', () => {
  it('默认按 5s / 10s / 30s 重试 3 次，全部失败后抛出最后一次错误', async () => {
    expect(LLM_RETRY_DELAYS_MS).toEqual([5000, 10000, 30000])
    const seen: number[] = []
    let calls = 0
    await expect(withLlmRetry(async () => {
      calls++
      throw new Error(`fail-${calls}`)
    }, {
      delays: [0, 0, 0],
      onRetry: (_error, _index, delay) => seen.push(delay),
    })).rejects.toThrow('fail-4')
    expect(calls).toBe(4)
    expect(seen).toEqual([0, 0, 0])
  })

  it('重试后成功则直接返回结果', async () => {
    let calls = 0
    const result = await withLlmRetry(async () => {
      calls++
      if (calls < 3) throw new Error('temporary')
      return 'ok'
    }, { delays: [0, 0] })
    expect(result).toBe('ok')
    expect(calls).toBe(3)
  })

  it('不可重试错误立即抛出，不消耗重试次数', async () => {
    let calls = 0
    await expect(withLlmRetry(async () => {
      calls++
      throw Object.assign(new Error('bad request'), { status: 400 })
    }, { delays: [0, 0, 0] })).rejects.toThrow('bad request')
    expect(calls).toBe(1)
  })

  it('signal 中止后不再继续重试', async () => {
    const controller = new AbortController()
    let calls = 0
    await expect(withLlmRetry(async () => {
      calls++
      controller.abort()
      throw new Error('network')
    }, { delays: [0, 0, 0], signal: controller.signal })).rejects.toThrow('network')
    expect(calls).toBe(1)
  })
})

describe('sleepWithSignal', () => {
  it('中止立即以 AbortError 退出', async () => {
    const controller = new AbortController()
    const promise = sleepWithSignal(10_000, controller.signal)
    controller.abort()
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
  })
})
