import { describe, it, expect, beforeEach } from 'vitest'

import {
  clearChatQueue,
  getChatQueue,
  saveChatQueue,
  takeChatMessage,
  type QueuedChatMessage,
} from '../../../src/components/workbench/chat-queue'

/**
 * 待发送队列存储：
 * 输入框自动续发与后台会话续发共用一个队列，必须保证同一条消息只被取出一次。
 */

const makeItem = (id: string, content: string): QueuedChatMessage => ({
  id,
  content,
  images: [],
  models: [],
})

describe('chat-queue', () => {
  const key = 'conv_queue_store_test'

  beforeEach(() => {
    clearChatQueue(key)
  })

  it('按 key 保存与读取队列', () => {
    expect(getChatQueue(key)).toEqual([])
    const items = [makeItem('q1', '第一条'), makeItem('q2', '第二条')]
    saveChatQueue(key, items)
    expect(getChatQueue(key)).toEqual(items)
    // 空队列即删除，避免残留
    saveChatQueue(key, [])
    expect(getChatQueue(key)).toEqual([])
  })

  it('取出队首后立即从队列移除，重复取出不会返回同一条', () => {
    saveChatQueue(key, [makeItem('q1', '第一条'), makeItem('q2', '第二条')])

    expect(takeChatMessage(key)?.id).toBe('q1')
    expect(getChatQueue(key).map(q => q.id)).toEqual(['q2'])
    // 模拟输入框与后台续发并发：第二条只会被其中一方取到
    expect(takeChatMessage(key)?.id).toBe('q2')
    expect(takeChatMessage(key)).toBeUndefined()
    expect(getChatQueue(key)).toEqual([])
  })

  it('支持按 id 取出指定项，保留其他排队消息', () => {
    saveChatQueue(key, [makeItem('q1', '第一条'), makeItem('q2', '第二条')])

    expect(takeChatMessage(key, 'q2')?.content).toBe('第二条')
    expect(getChatQueue(key).map(q => q.id)).toEqual(['q1'])
    expect(takeChatMessage(key, 'missing')).toBeUndefined()
    expect(getChatQueue(key).map(q => q.id)).toEqual(['q1'])
  })
})
