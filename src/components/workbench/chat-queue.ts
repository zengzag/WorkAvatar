/** 待发送队列消息：回复进行中先入队，回复结束后自动续发 */
export interface QueuedChatMessage {
  id: string
  content: string
  images: string[]
  models: Array<{ providerId: string; modelId: string }>
  options?: { highPermission?: boolean }
}

/** 按 conversationId（无会话时用输入框实例 key）缓存的待发送队列 */
const queues = new Map<string, QueuedChatMessage[]>()

const EMPTY: QueuedChatMessage[] = []

export const getChatQueue = (key: string): QueuedChatMessage[] => queues.get(key) || EMPTY

export const saveChatQueue = (key: string, items: QueuedChatMessage[]): void => {
  if (items.length > 0) queues.set(key, items)
  else queues.delete(key)
}

export const clearChatQueue = (key: string): void => {
  queues.delete(key)
}

/**
 * 取出队首（或指定 id）并同步移除。
 * 输入框自动续发与后台会话续发共用同一入口，保证一条排队消息只会被发送一次。
 */
export const takeChatMessage = (key: string, id?: string): QueuedChatMessage | undefined => {
  const current = queues.get(key)
  if (!current || current.length === 0) return undefined
  const index = id ? current.findIndex(q => q.id === id) : 0
  if (index < 0) return undefined
  const item = current[index]
  const next = current.filter((_, i) => i !== index)
  if (next.length > 0) queues.set(key, next)
  else queues.delete(key)
  return item
}
