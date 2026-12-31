import DatabaseService from '../database.service'
import ConversationMessageStore, { extractMessageArtifacts } from '../conversation-message-store.service'
import { createLogger } from '../logger'
import { parseJSON } from '../llm-json-parser'
import { segmentMemoryText } from '../employee-memory-fts'
import { buildConversationCardPrompt } from './memory-prompts'
import { memoryLlmChat } from './memory-llm'
import MemoryEntityService from './entity.service'
import {
  CARD_SUMMARY_MAX_CHARS,
  type ConversationCard,
  type ConversationCardResult,
  type MemoryEntityType,
} from './memory-types'

const logger = createLogger('ConversationCard')

interface CardRow {
  conversation_id: string
  employee_id: string
  project_entity_id: string | null
  title: string
  goal: string
  outcome: string
  decisions_json: string
  artifacts_json: string
  open_questions_json: string
  tags_json: string
  summary: string
  status: ConversationCard['status']
  source_message_count: number
  conversation_at: number | null
  created_at: number
  updated_at: number
}

function parseJsonArray<T>(raw: string | null | undefined): T[] {
  try {
    const parsed = JSON.parse(raw || '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function rowToCard(row: CardRow): ConversationCard {
  return {
    conversation_id: row.conversation_id,
    employee_id: row.employee_id,
    project_entity_id: row.project_entity_id,
    title: row.title,
    goal: row.goal,
    outcome: row.outcome,
    decisions: parseJsonArray<string>(row.decisions_json),
    artifacts: parseJsonArray<ConversationCard['artifacts'][number]>(row.artifacts_json),
    open_questions: parseJsonArray<string>(row.open_questions_json),
    tags: parseJsonArray<string>(row.tags_json),
    summary: row.summary,
    status: row.status,
    source_message_count: row.source_message_count,
    conversation_at: row.conversation_at ?? row.updated_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

function clamp(text: string, max: number): string {
  const t = (text || '').trim()
  return t.length <= max ? t : t.slice(0, max).trim()
}

function uniqueStrings(values: unknown, max: number): string[] {
  if (!Array.isArray(values)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    const text = typeof value === 'string' ? value.trim() : ''
    if (!text || seen.has(text)) continue
    seen.add(text)
    result.push(clamp(text, 160))
    if (result.length >= max) break
  }
  return result
}

/** 过滤掉「项目」「任务」这类没有辨识度的项目名 */
function isMeaningfulProjectName(name: string): boolean {
  const n = (name || '').trim().toLowerCase()
  if (n.length < 2) return false
  return !['项目', '任务', '工作', 'project', 'task', 'work', 'this project'].includes(n)
}

/**
 * 会话卡服务：把一次会话压缩成结构化结果，独立于「跨任务记忆」开关。
 *
 * 价值：
 * - 回答「这个会话干了什么」而不必回读原文；
 * - 为项目简报/周月工作日志提供结构化输入；
 * - 同步写回 conversations.summary，旧的历史对话工具也能立即受益。
 */
class ConversationCardService {
  private db: DatabaseService
  private entityService: MemoryEntityService
  private static instance: ConversationCardService

  private constructor() {
    this.db = DatabaseService.getInstance()
    this.entityService = MemoryEntityService.getInstance()
  }

  static getInstance(): ConversationCardService {
    if (!ConversationCardService.instance) {
      ConversationCardService.instance = new ConversationCardService()
    }
    return ConversationCardService.instance
  }

  private get sqlite() {
    return this.db.getDb()
  }

  getCard(conversationId: string): ConversationCard | undefined {
    const row = this.sqlite.prepare(
      'SELECT * FROM memory_conversation_cards WHERE conversation_id = ?'
    ).get(conversationId) as CardRow | undefined
    return row ? rowToCard(row) : undefined
  }

  listCards(employeeId?: string, limit = 20): ConversationCard[] {
    if (!employeeId) {
      const rows = this.sqlite.prepare(`
        SELECT c.*, e.name AS employee_name
        FROM memory_conversation_cards c
        LEFT JOIN employees e ON c.employee_id = e.id
        ORDER BY COALESCE(c.conversation_at, c.updated_at) DESC
        LIMIT ?
      `).all(limit) as Array<CardRow & { employee_name?: string | null }>
      return rows.map(row => ({ ...rowToCard(row), employee_name: row.employee_name || undefined }))
    }
    const rows = this.sqlite.prepare(`
      SELECT c.*, e.name AS employee_name
      FROM memory_conversation_cards c
      LEFT JOIN employees e ON c.employee_id = e.id
      WHERE c.employee_id = ?
      ORDER BY COALESCE(c.conversation_at, c.updated_at) DESC
      LIMIT ?
    `).all(employeeId, limit) as Array<CardRow & { employee_name?: string | null }>
    return rows.map(row => ({ ...rowToCard(row), employee_name: row.employee_name || undefined }))
  }

  searchCards(employeeId: string, query: string, limit = 5): ConversationCard[] {
    const match = buildCardMatch(query)
    if (!match) return []
    const rows = this.sqlite.prepare(`
      SELECT c.* FROM memory_cards_fts f
      JOIN memory_conversation_cards c ON c.conversation_id = f.conversation_id
      WHERE c.employee_id = ? AND memory_cards_fts MATCH ?
      ORDER BY bm25(memory_cards_fts) ASC
      LIMIT ?
    `).all(employeeId, match, limit) as CardRow[]
    return rows.map(rowToCard)
  }

  /** 删除会话卡（不影响原始会话消息；下次后台检查会重新生成） */
  deleteCard(conversationId: string): boolean {
    const result = this.sqlite.prepare(
      'DELETE FROM memory_conversation_cards WHERE conversation_id = ?'
    ).run(conversationId)
    this.sqlite.prepare('DELETE FROM memory_cards_fts WHERE conversation_id = ?').run(conversationId)
    return result.changes > 0
  }

  /**
   * 为单个会话生成/更新卡片。
   * LLM 不可用或解析失败时退化为启发式卡片，保证「至少有一张可检索的摘要」。
   */
  async generateForConversation(
    conversationId: string,
    providerId?: string,
    modelId?: string,
  ): Promise<ConversationCard | undefined> {
    const conv = this.sqlite.prepare(
      'SELECT id, employee_id, title, message_count, last_message_at FROM conversations WHERE id = ?'
    ).get(conversationId) as { id: string; employee_id: string; title: string; message_count: number; last_message_at: number | null } | undefined
    if (!conv?.employee_id) return undefined

    const messages = ConversationMessageStore.getInstance().getAll(conversationId)
    if (messages.length === 0) return undefined

    const existing = this.getCard(conversationId)
    const artifacts = dedupeArtifacts(messages.flatMap(m => extractMessageArtifacts(m)))
    const contentMessages = messages
      .filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
      .map(m => ({ role: m.role as string, content: String(m.content) }))

    let result: ConversationCardResult | null = null
    if (providerId && contentMessages.length > 0) {
      try {
        const knownProjects = this.entityService
          .listEntities(conv.employee_id, 60, 'project')
          .map(entity => ({ name: entity.name, aliases: entity.aliases }))
        const prompt = buildConversationCardPrompt(
          {
            conversationId,
            employeeId: conv.employee_id,
            title: conv.title || '',
            messages: contentMessages,
            existingArtifacts: artifacts,
            knownProjects,
          },
          existing
            ? {
                title: existing.title,
                goal: existing.goal,
                outcome: existing.outcome,
                decisions: existing.decisions,
                open_questions: existing.open_questions,
                tags: existing.tags,
                summary: existing.summary,
                status: existing.status,
              }
            : null,
        )
        const raw = await memoryLlmChat(providerId, modelId, prompt, {
          maxTokens: 2048,
          logSource: 'memory_conversation_card',
          sessionId: `memory-card:${conversationId}`,
        })
        result = parseJSON<ConversationCardResult | null>(raw, null)
      } catch (err: any) {
        logger.warn(`会话卡 LLM 生成失败，使用启发式卡片: conversation=${conversationId}, reason=${err?.message || err}`)
      }
    }

    const normalized = this.normalizeResult(conv.title, contentMessages, result)
    const card = this.upsertCard({
      conversation_id: conversationId,
      employee_id: conv.employee_id,
      project_entity_id: existing?.project_entity_id ?? null,
      title: normalized.title,
      goal: normalized.goal,
      outcome: normalized.outcome,
      decisions: normalized.decisions,
      artifacts,
      open_questions: normalized.open_questions,
      tags: normalized.tags,
      summary: normalized.summary,
      status: normalized.status,
      source_message_count: messages.length,
      conversation_at: conv.last_message_at ?? Math.floor(Date.now() / 1000),
      created_at: existing?.created_at ?? Math.floor(Date.now() / 1000),
      updated_at: Math.floor(Date.now() / 1000),
    })

    this.linkEntities(card, conv.employee_id, result, normalized)
    this.syncConversation(card)
    return this.getCard(conversationId)
  }

  /** 归一化 LLM 输出 + 启发式兜底 */
  private normalizeResult(
    conversationTitle: string,
    messages: Array<{ role: string; content: string }>,
    result: ConversationCardResult | null,
  ): Omit<ConversationCard, 'conversation_id' | 'employee_id' | 'project_entity_id' | 'artifacts' | 'source_message_count' | 'conversation_at' | 'created_at' | 'updated_at'> {
    const firstUser = messages.find(m => m.role === 'user')?.content || ''
    const lastAssistant = [...messages].reverse().find(m => m.role === 'assistant')?.content || ''
    const title = clamp(
      result?.title || conversationTitle || firstUser.split('\n')[0] || '未命名任务',
      60,
    )
    const goal = clamp(result?.goal || firstUser, 300)
    const outcome = clamp(result?.outcome || lastAssistant, 400)
    const summary = clamp(
      result?.summary || [goal && `目标：${goal}`, outcome && `结果：${outcome}`].filter(Boolean).join('；'),
      CARD_SUMMARY_MAX_CHARS,
    )
    return {
      title,
      goal,
      outcome,
      decisions: uniqueStrings(result?.decisions, 5),
      open_questions: uniqueStrings(result?.open_questions, 5),
      tags: uniqueStrings(result?.tags, 6),
      summary,
      status: normalizeStatus(result?.status),
    }
  }

  private linkEntities(
    card: ConversationCard,
    employeeId: string,
    result: ConversationCardResult | null,
    normalized: { title: string; summary: string },
  ): void {
    let projectId: string | undefined
    const projectName = (result?.project?.name || '').trim()
    if (isMeaningfulProjectName(projectName)) {
      const project = this.entityService.upsertEntity({
        type: 'project',
        name: projectName,
        aliases: result?.project?.aliases || [],
        summary: result?.project?.summary || normalized.summary,
        scope: 'employee',
        employeeId,
      })
      if (project) {
        projectId = project.id
        this.entityService.linkCardsToEntity(project.id, card.conversation_id)
        this.entityService.linkMemoriesToEntity(project.id, [project.name, ...project.aliases])
        this.sqlite.prepare(
          'UPDATE memory_conversation_cards SET project_entity_id = ? WHERE conversation_id = ?'
        ).run(project.id, card.conversation_id)
      }
    }

    for (const entity of result?.entities || []) {
      const name = (entity?.name || '').trim()
      if (!name) continue
      const type: MemoryEntityType = (entity?.type || 'topic') as MemoryEntityType
      const created = this.entityService.upsertEntity({
        type,
        name,
        aliases: entity.aliases || [],
        summary: entity.summary || '',
        employeeId,
        scope: 'employee',
      })
      if (created) {
        this.entityService.linkMemoriesToEntity(created.id, [created.name, ...created.aliases])
        if (projectId) this.entityService.addRelation(projectId, created.id, 'mentions')
      }
    }
  }

  private syncConversation(card: ConversationCard): void {
    this.sqlite.prepare(
      `UPDATE conversations
       SET summary = ?, title = CASE WHEN COALESCE(title, '') = '' THEN ? ELSE title END
       WHERE id = ?`
    ).run(card.summary, card.title, card.conversation_id)
  }

  private upsertCard(card: ConversationCard): ConversationCard {
    const tx = this.sqlite.transaction(() => {
      this.sqlite.prepare(`
        INSERT INTO memory_conversation_cards
          (conversation_id, employee_id, project_entity_id, title, goal, outcome, decisions_json,
           artifacts_json, open_questions_json, tags_json, summary, status, source_message_count, conversation_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
          employee_id = excluded.employee_id,
          project_entity_id = COALESCE(excluded.project_entity_id, memory_conversation_cards.project_entity_id),
          title = excluded.title,
          goal = excluded.goal,
          outcome = excluded.outcome,
          decisions_json = excluded.decisions_json,
          artifacts_json = excluded.artifacts_json,
          open_questions_json = excluded.open_questions_json,
          tags_json = excluded.tags_json,
          summary = excluded.summary,
          status = excluded.status,
          source_message_count = excluded.source_message_count,
          conversation_at = excluded.conversation_at,
          updated_at = excluded.updated_at
      `).run(
        card.conversation_id,
        card.employee_id,
        card.project_entity_id,
        card.title,
        card.goal,
        card.outcome,
        JSON.stringify(card.decisions),
        JSON.stringify(card.artifacts),
        JSON.stringify(card.open_questions),
        JSON.stringify(card.tags),
        card.summary,
        card.status,
        card.source_message_count,
        card.conversation_at,
        card.created_at,
        card.updated_at,
      )
      this.sqlite.prepare('DELETE FROM memory_cards_fts WHERE conversation_id = ?').run(card.conversation_id)
      this.sqlite.prepare(`
        INSERT INTO memory_cards_fts (title, summary, goal, outcome, tags, conversation_id, employee_id)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        segmentMemoryText(card.title),
        segmentMemoryText(card.summary),
        segmentMemoryText(card.goal),
        segmentMemoryText(card.outcome),
        segmentMemoryText(card.tags.join(' ')),
        card.conversation_id,
        card.employee_id,
      )
    })
    tx()
    return card
  }
}

function normalizeStatus(status: string | undefined): ConversationCard['status'] {
  if (status === 'active' || status === 'done' || status === 'blocked' || status === 'archived') {
    return status
  }
  return 'done'
}

function buildCardMatch(query: string): string | null {
  const tokens = segmentMemoryText(query)
    .split(/\s+/)
    .map(t => t.trim())
    .filter(Boolean)
    .slice(0, 10)
  if (tokens.length === 0) return null
  return tokens.map(t => `"${t.replace(/"/g, '')}"`).join(' OR ')
}

function dedupeArtifacts(artifacts: ConversationCard['artifacts']): ConversationCard['artifacts'] {
  const seen = new Set<string>()
  const result: ConversationCard['artifacts'] = []
  for (const artifact of artifacts) {
    const key = artifact?.path || artifact?.name || ''
    if (!key || seen.has(key)) continue
    seen.add(key)
    result.push(artifact)
    if (result.length >= 30) break
  }
  return result
}

export default ConversationCardService
