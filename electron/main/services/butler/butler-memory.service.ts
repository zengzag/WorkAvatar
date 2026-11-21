import DatabaseService from '../database.service'
import ButlerStoreService from './butler-store.service'
import { createPiProvider } from '../agent/llm/pi-provider-factory'
import kmsTokenizer from '../kms/kms-tokenizer.service'
import { createLogger } from '../logger'

const logger = createLogger('ButlerMemory')

const MAX_MEMORY_CHARS = 320
const MAX_INJECTED_MEMORIES = 8
const EXTRACTION_SIGNAL = /(记住|以后|今后|下次|每次|默认|统一|总是|始终|不要|别再|偏好|习惯|remember|from now on|always|by default|never|prefer)/i

export interface ButlerMemoryCandidate {
  key: string
  topic: string
  content: string
}

export interface ButlerMemorySearchResult {
  success: boolean
  output: string
  error?: string
}

function truncate(text: string, max = MAX_MEMORY_CHARS): string {
  const value = String(text || '').replace(/\s+/g, ' ').trim()
  return value.length > max ? `${value.slice(0, max)}…` : value
}

function normalizeKey(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9:_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64)
}

function hashText(text: string): string {
  let hash = 5381
  for (let i = 0; i < text.length; i += 1) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0
  return hash.toString(36)
}

/** 只有包含长期偏好信号的消息才触发自动记忆提取，避免每轮都调用模型 */
export function shouldExtractDurableMemory(text: string): boolean {
  const value = String(text || '').trim()
  if (value.length < 6) return false
  return EXTRACTION_SIGNAL.test(value)
}

/** 从模型输出中解析记忆候选：容忍代码块、前后说明与非法字段 */
export function parseMemoryCandidates(raw: string): ButlerMemoryCandidate[] {
  const text = String(raw || '').trim()
  if (!text) return []
  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  if (start < 0 || end <= start) return []
  let parsed: any
  try {
    parsed = JSON.parse(text.slice(start, end + 1))
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out: ButlerMemoryCandidate[] = []
  const seen = new Set<string>()
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue
    const content = truncate(String(item.content || ''), 400)
    if (!content) continue
    const key = normalizeKey(String(item.key || '')) || `auto_${hashText(content)}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      key,
      topic: truncate(String(item.topic || ''), 60),
      content,
    })
    if (out.length >= 3) break
  }
  return out
}

/** 相关度选择：词命中优先，不足时用最近更新的记忆补齐 */
export function selectRelevantMemories(
  memories: Array<{ key: string; topic: string; content: string }>,
  query: string,
  limit = MAX_INJECTED_MEMORIES,
): Array<{ key: string; topic: string; content: string }> {
  const max = Math.max(1, Math.min(20, limit))
  const terms = kmsTokenizer.segmentForSearch(String(query || '')).slice(0, 12)
  if (terms.length === 0) return memories.slice(0, max)
  const scored = memories.map((memory, index) => {
    const key = memory.key.toLowerCase()
    const topic = memory.topic.toLowerCase()
    const content = memory.content.toLowerCase()
    let score = 0
    for (const term of terms) {
      if (key.includes(term)) score += 5
      if (topic.includes(term)) score += 4
      if (content.includes(term)) score += 2
    }
    return { memory, score, index }
  })
  const matched = scored.filter(item => item.score > 0).sort((a, b) => b.score - a.score || a.index - b.index)
  const picked = matched.slice(0, max)
  if (picked.length >= max) return picked.map(item => item.memory)
  const pickedKeys = new Set(picked.map(item => item.memory.key))
  for (const item of scored) {
    if (picked.length >= max) break
    if (pickedKeys.has(item.memory.key)) continue
    picked.push(item)
    pickedKeys.add(item.memory.key)
  }
  return picked.map(item => item.memory)
}

/**
 * 管家记忆：
 * - 自动从带长期偏好信号的用户消息中提取记忆
 * - 每轮只注入与当前诉求最相关的少量记忆
 * - 检索范围覆盖管家记忆 + 员工全局/个人记忆
 */
class ButlerMemoryService {
  private static instance: ButlerMemoryService
  private store = ButlerStoreService.getInstance()
  private queue: Promise<void> = Promise.resolve()

  static getInstance(): ButlerMemoryService {
    if (!ButlerMemoryService.instance) {
      ButlerMemoryService.instance = new ButlerMemoryService()
    }
    return ButlerMemoryService.instance
  }

  /** 注入用：与当前消息相关的管家记忆（最多 8 条） */
  selectRelevant(query: string, limit = MAX_INJECTED_MEMORIES): Array<{ key: string; topic: string; content: string }> {
    const memories = this.store.listMemories(120)
    return selectRelevantMemories(memories, query, limit)
  }

  formatMemoryBlock(query: string, limit = MAX_INJECTED_MEMORIES): string {
    const memories = this.selectRelevant(query, limit)
    if (memories.length === 0) return ''
    const lines = memories.map(memory => `- ${memory.key}${memory.topic ? `（${memory.topic}）` : ''}：${truncate(memory.content)}`)
    return `<memory note="durable preferences from earlier conversations; apply them unless the user overrides">\n${lines.join('\n')}\n</memory>`
  }

  /** 跨来源记忆检索：管家记忆 + 员工全局/个人记忆 */
  search(query: string, limit = 12): ButlerMemorySearchResult {
    const q = String(query || '').trim()
    const max = Math.max(1, Math.min(30, limit))
    try {
      const lines: string[] = []
      const butlerMemories = this.searchButlerMemories(q, max)
      if (butlerMemories.length > 0) {
        lines.push('管家记忆：')
        for (const memory of butlerMemories) {
          lines.push(`- ${memory.key}${memory.topic ? `（${memory.topic}）` : ''}：${truncate(memory.content)}`)
        }
      }

      const employeeMemories = this.searchEmployeeMemories(q, max)
      if (employeeMemories.length > 0) {
        lines.push('', '数字员工记忆：')
        for (const memory of employeeMemories) {
          const owner = memory.scope === 'global' ? '全局' : (memory.employeeName || '未知员工')
          lines.push(`- [${owner}] ${memory.key}${memory.topic ? `（${memory.topic}）` : ''}：${truncate(memory.content)}`)
        }
      }

      if (lines.length === 0) {
        return { success: true, output: q ? `没有找到与「${q}」相关的记忆。` : '暂无可用记忆。' }
      }
      return { success: true, output: lines.join('\n') }
    } catch (err: any) {
      logger.warn('记忆检索失败:', err?.message || err)
      return { success: false, output: `记忆检索失败: ${err?.message || err}`, error: `记忆检索失败: ${err?.message || err}` }
    }
  }

  /** 轮次结束后异步提取长期记忆，不阻塞回复 */
  scheduleExtraction(params: {
    userText: string
    answer: string
    quoteExcerpt?: string
    model?: { providerId: string; modelId?: string }
  }): void {
    if (!shouldExtractDurableMemory(params.userText)) return
    if (!params.model?.providerId) return
    const snapshot = { ...params }
    this.queue = this.queue
      .then(() => this.extract(snapshot))
      .catch((err: any) => logger.warn('自动提取管家记忆失败:', err?.message || err))
  }

  write(params: { key: string; topic?: string; content: string }): ButlerMemoryCandidate {
    const content = truncate(String(params.content || ''), 400)
    const key = normalizeKey(String(params.key || '')) || `auto_${hashText(content)}`
    const existing = this.store.listMemories(200)
    const duplicate = existing.find(memory => memory.content.trim() === content.trim())
    if (duplicate) return duplicate
    this.store.upsertMemory({ key, topic: String(params.topic || '').trim(), content })
    return { key, topic: String(params.topic || '').trim(), content }
  }

  private async extract(params: {
    userText: string
    answer: string
    quoteExcerpt?: string
    model?: { providerId: string; modelId?: string }
  }): Promise<void> {
    const model = params.model
    if (!model?.providerId) return
    const provider = await createPiProvider(model.providerId, model.modelId)
    if (!provider) return
    const existing = this.store.listMemories(80)
    const existingKeys = existing.map(memory => memory.key).join(', ') || '(none)'
    const messages = [
      {
        role: 'system' as const,
        content: [
          'You extract durable user preferences for a desktop butler.',
          'Return ONLY a JSON array (max 3) of objects: {"key": string, "topic": string, "content": string}.',
          'Store only durable facts that should affect future work: routing (which executor handles which kind of work), delivery format, language, naming, recurring constraints, workspace conventions, or stable personal context.',
          'Do not store one-off task details, transient requests, or anything already covered by an existing key unless the user changed it.',
          'key must be stable snake_case (e.g. routing_weather, delivery_format, report_language).',
          'content must be one concise sentence in the user\'s language.',
          'If nothing is durable, return [].',
          `Existing keys: ${existingKeys}`,
        ].join('\n'),
      },
      {
        role: 'user' as const,
        content: [
          params.quoteExcerpt ? `Quoted context: ${params.quoteExcerpt}` : '',
          `User message: ${params.userText}`,
          `Butler reply: ${params.answer}`,
        ].filter(Boolean).join('\n'),
      },
    ]
    const response = await provider.chat(messages, [], {
      maxTokens: 600,
      temperature: 0.1,
      logSource: 'butler_memory',
    })
    const candidates = parseMemoryCandidates(String(response?.content || ''))
    if (candidates.length === 0) return
    const known = this.store.listMemories(200)
    for (const candidate of candidates) {
      const duplicate = known.find(memory => memory.content.trim() === candidate.content.trim())
      if (duplicate && duplicate.key !== candidate.key) continue
      this.store.upsertMemory(candidate)
    }
    logger.info(`已提取 ${candidates.length} 条管家记忆`)
  }

  private searchButlerMemories(query: string, limit: number): Array<{ key: string; topic: string; content: string }> {
    const memories = this.store.listMemories(200)
    const terms = kmsTokenizer.segmentForSearch(query).slice(0, 12)
    if (terms.length === 0) return memories.slice(0, Math.max(1, Math.min(30, limit)))
    const scored = memories.map((memory, index) => {
      const key = memory.key.toLowerCase()
      const topic = memory.topic.toLowerCase()
      const content = memory.content.toLowerCase()
      let score = 0
      for (const term of terms) {
        if (key.includes(term)) score += 4
        if (topic.includes(term)) score += 3
        if (content.includes(term)) score += 2
      }
      return { memory, score, index }
    })
    return scored
      .filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, Math.max(1, Math.min(30, limit)))
      .map(item => item.memory)
  }

  private searchEmployeeMemories(query: string, limit: number): Array<{
    key: string
    topic: string
    content: string
    scope: string
    employeeName: string
  }> {
    const db = DatabaseService.getInstance().getDb()
    const params: any[] = []
    let where = "COALESCE(m.deleted_at, 0) = 0"
    if (query) {
      const terms = kmsTokenizer.segmentForSearch(query).slice(0, 8)
      if (terms.length > 0) {
        where += ` AND (${terms.map(() => '(m.key LIKE ? OR m.topic LIKE ? OR m.content LIKE ?)').join(' OR ')})`
        for (const term of terms) {
          const pattern = `%${term}%`
          params.push(pattern, pattern, pattern)
        }
      }
    }
    const rows = db.prepare(
      `SELECT m.key, m.topic, m.content, m.scope, e.name AS employee_name
       FROM employee_memories m LEFT JOIN employees e ON e.id = m.employee_id
       WHERE ${where}
       ORDER BY m.is_pinned DESC, COALESCE(m.updated_at, m.created_at) DESC LIMIT ?`
    ).all(...params, Math.max(1, Math.min(30, limit))) as any[]
    return rows.map(row => ({
      key: row.key || '',
      topic: row.topic || '',
      content: row.content || '',
      scope: row.scope || 'employee',
      employeeName: row.employee_name || '',
    }))
  }
}

export default ButlerMemoryService
