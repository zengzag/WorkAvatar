import EmployeeMemoryService from '../employee-memory.service'
import MemoryEntityService from './entity.service'
import ConversationCardService from './conversation-card.service'
import MemoryProfileService from './profile.service'
import type { EmployeeMemory } from '../employee-memory-types'
import type { MemoryEntity, ProjectBrief, RetrievedMemory } from './memory-types'

const TIME_QUERY = /(本周|这周|上周|本月|这个月|上个月|最近|今天|昨天|today|this week|last week|this month|recent)/i

function formatDate(ts?: number): string {
  if (!ts) return ''
  const d = new Date(ts * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function normalize(text: string): string {
  return (text || '').toLowerCase().replace(/\s+/g, '')
}

/**
 * 分层检索：实体优先 → 事实/会话卡混合 → 时间日志，按预算组装。
 *
 * 与旧 recall 的区别：
 * - 旧实现只召回扁平事实；
 * - 现在先看「用户提到的项目/实体」，再补相关事实与历史会话卡；
 * - 输出带来源与时间，并提示模型用工具下钻，避免把细节塞进每轮 prompt。
 */
class MemoryRetrievalService {
  private static instance: MemoryRetrievalService
  private memoryService: EmployeeMemoryService
  private entityService: MemoryEntityService
  private cardService: ConversationCardService
  private profileService: MemoryProfileService

  private constructor() {
    this.memoryService = EmployeeMemoryService.getInstance()
    this.entityService = MemoryEntityService.getInstance()
    this.cardService = ConversationCardService.getInstance()
    this.profileService = MemoryProfileService.getInstance()
  }

  static getInstance(): MemoryRetrievalService {
    if (!MemoryRetrievalService.instance) {
      MemoryRetrievalService.instance = new MemoryRetrievalService()
    }
    return MemoryRetrievalService.instance
  }

  async retrieve(employeeId: string, query: string, options?: { limit?: number; maxChars?: number }): Promise<RetrievedMemory[]> {
    const q = (query || '').trim()
    if (!q) return []
    const limit = Math.max(1, Math.min(options?.limit ?? 8, 20))
    const maxChars = options?.maxChars ?? 2000
    const items: RetrievedMemory[] = []
    const seen = new Set<string>()

    const push = (item: RetrievedMemory) => {
      const key = `${item.kind}:${item.id}`
      if (seen.has(key)) return
      seen.add(key)
      items.push(item)
    }

    // 1) 实体优先：查询里直接出现项目/实体名称时，先给一屏简报
    const mentions = this.findEntityMentions(employeeId, q)
    for (const mention of mentions) {
      push({
        kind: 'entity',
        id: mention.entity.id,
        title: mention.entity.name,
        content: this.entityService.formatProjectBrief(mention.brief),
        score: 0.98,
        source: 'entity',
        updatedAt: mention.entity.updated_at,
        meta: { brief: mention.brief },
      })
    }
    // 名称没有精确命中时，用实体 FTS 兜底，覆盖「只记得关键词」的情况
    if (mentions.length === 0) {
      for (const entity of this.entityService.searchEntities(q, employeeId, 2)) {
        const brief = this.entityService.getProjectBrief(entity.id)
        if (!brief) continue
        push({
          kind: 'entity',
          id: entity.id,
          title: entity.name,
          content: this.entityService.formatProjectBrief(brief),
          score: 0.82,
          source: 'entity_search',
          updatedAt: entity.updated_at,
          meta: { brief },
        })
      }
    }

    // 2) 语义召回事实（向量优先，失败自动降级 FTS）
    try {
      const recalled = await this.memoryService.recallRelevantMemories(employeeId, q, { topN: 5 })
      for (const memory of recalled) {
        if (isExpired(memory)) continue
        const score = factScore(memory)
        push({
          kind: 'fact',
          id: memory.id,
          title: memory.topic || memory.key,
          content: formatFact(memory),
          score,
          source: memory.scope === 'global' ? 'global_memory' : 'employee_memory',
          updatedAt: memory.updated_at,
        })
      }
    } catch { /* 记忆召回失败不影响对话 */ }

    // 3) 相关历史会话卡
    const cards = this.cardService.searchCards(employeeId, q, 3)
    for (const card of cards) {
      push({
        kind: 'card',
        id: card.conversation_id,
        title: card.title,
        content: card.outcome || card.summary,
        score: 0.62,
        source: 'conversation_card',
        updatedAt: card.updated_at,
        meta: { card },
      })
    }

    // 4) 时间类问题：补一条工作日志
    if (TIME_QUERY.test(q)) {
      try {
        const period = /(月|month)/i.test(q) ? 'month' : /(周|week)/i.test(q) ? 'week' : 'day'
        const digest = await this.profileService.getWorkLog(period, undefined, undefined, undefined, employeeId)
        push({
          kind: 'digest',
          id: digest.id,
          title: `${period} work log`,
          content: digest.summary,
          score: 0.72,
          source: 'work_digest',
          updatedAt: digest.updated_at,
          meta: { digest },
        })
      } catch { /* ignore */ }
    }

    return items
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .filter(item => item.content.trim().length > 0)
      .map(item => ({ ...item, content: clamp(item.content, maxChars) }))
  }

  /** 组装本轮注入块；没有命中时返回 undefined，不注入空占位 */
  async buildRecalledPrompt(employeeId: string, query: string, maxChars = 2000): Promise<string | undefined> {
    const items = await this.retrieve(employeeId, query, { maxChars: Math.max(400, maxChars - 200) })
    if (items.length === 0) return undefined

    const lines: string[] = []
    let used = 0
    const push = (line: string) => {
      if (used + line.length + 1 > maxChars) return false
      lines.push(line)
      used += line.length + 1
      return true
    }

    push('Relevant long-term memory (retrieved for this request; details via tools):')
    for (const item of items) {
      const label = item.kind === 'entity'
        ? 'Project brief'
        : item.kind === 'card'
          ? `Past work${item.updatedAt ? ` (${formatDate(item.updatedAt)})` : ''}`
          : item.kind === 'digest'
            ? 'Work log'
            : 'Memory'
      push(`[${label}] ${item.title}`)
      for (const line of item.content.split('\n')) {
        if (!push(`  ${line}`)) break
      }
    }
    push('Use project_brief for a project brief, work_log for day/week/month summaries, and memory_search for more facts. Do not invent memories.')
    return lines.length > 1 ? lines.join('\n') : undefined
  }

  /** 在查询里找实体名称/别名；命中多个时按名称长度降序，避免「项目」这类泛词抢占 */
  private findEntityMentions(employeeId: string, query: string): Array<{ entity: MemoryEntity; brief: ProjectBrief }> {
    const normalizedQuery = normalize(query)
    const entities = this.entityService.listEntities(employeeId, 100)
    const matches = entities
      .map(entity => {
        const names = [entity.name, ...entity.aliases]
          .map(n => ({ raw: n, normalized: normalize(n) }))
          .filter(n => n.normalized.length >= 2)
        const hit = names
          .filter(n => normalizedQuery.includes(n.normalized))
          .sort((a, b) => b.normalized.length - a.normalized.length)[0]
        return hit ? { entity, hitLength: hit.normalized.length } : null
      })
      .filter((v): v is { entity: MemoryEntity; hitLength: number } => !!v)
      .sort((a, b) => b.hitLength - a.hitLength)
      .slice(0, 2)

    const result: Array<{ entity: MemoryEntity; brief: ProjectBrief }> = []
    for (const match of matches) {
      const brief = this.entityService.getProjectBrief(match.entity.id)
      if (brief) result.push({ entity: match.entity, brief })
    }
    return result
  }
}

function isExpired(memory: EmployeeMemory): boolean {
  return typeof memory.valid_to === 'number' && memory.valid_to > 0 && memory.valid_to <= Math.floor(Date.now() / 1000)
}

function factScore(memory: EmployeeMemory): number {
  let score = 0.78
  if (memory.is_pinned) score += 0.08
  if (memory.importance === 'critical') score += 0.1
  if (memory.importance === 'low') score -= 0.08
  if (typeof memory.confidence === 'number') score *= Math.max(0.5, Math.min(1, memory.confidence))
  return score
}

function formatFact(memory: EmployeeMemory): string {
  const type = memory.memory_type && memory.memory_type !== 'fact' ? `[${memory.memory_type}] ` : ''
  return `${type}${memory.content}`
}

function clamp(text: string, max: number): string {
  const t = (text || '').trim()
  return t.length <= max ? t : `${t.slice(0, Math.max(0, max - 1))}…`
}

export default MemoryRetrievalService
