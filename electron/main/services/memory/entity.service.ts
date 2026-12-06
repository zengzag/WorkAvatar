import DatabaseService from '../database.service'
import { generateId } from '../common-utils'
import { createLogger } from '../logger'
import { segmentMemoryText } from '../employee-memory-fts'
import type {
  ConversationCard,
  MemoryDomainScope,
  MemoryEntity,
  MemoryEntityType,
  ProjectBrief,
} from './memory-types'

const logger = createLogger('MemoryEntity')

interface EntityRow {
  id: string
  type: MemoryEntityType
  name: string
  aliases_json: string
  summary: string
  status: string
  attributes_json: string
  employee_id: string | null
  scope: MemoryDomainScope
  created_at: number
  updated_at: number
  last_seen_at: number | null
  deleted_at: number | null
}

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

function parseJsonRecord(raw: string | null | undefined): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || '{}')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** 名称归一化：大小写、空白与常见项目后缀差异不影响匹配 */
function normalizeName(text: string): string {
  return (text || '')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[“”"'`]/g, '')
}

function rowToEntity(row: EntityRow): MemoryEntity {
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    aliases: parseJsonArray<string>(row.aliases_json),
    summary: row.summary,
    status: row.status,
    attributes: parseJsonRecord(row.attributes_json),
    employee_id: row.employee_id,
    scope: row.scope,
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_seen_at: row.last_seen_at,
    deleted_at: row.deleted_at,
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

/**
 * 项目/实体记忆服务。
 *
 * 不引入图数据库：实体与关系存普通表，检索走 FTS5 + 名称/别名精确匹配。
 * 对「参考 XX 项目」这类请求，先解析实体，再返回一屏简报导流到证据层。
 */
class MemoryEntityService {
  private db: DatabaseService
  private static instance: MemoryEntityService

  private constructor() {
    this.db = DatabaseService.getInstance()
  }

  static getInstance(): MemoryEntityService {
    if (!MemoryEntityService.instance) {
      MemoryEntityService.instance = new MemoryEntityService()
    }
    return MemoryEntityService.instance
  }

  private get sqlite() {
    return this.db.getDb()
  }

  listEntities(employeeId?: string, limit = 50): MemoryEntity[] {
    const rows = this.sqlite.prepare(`
      SELECT * FROM memory_entities
      WHERE deleted_at IS NULL
        AND (scope = 'user' OR (scope = 'employee' AND employee_id = ?))
      ORDER BY COALESCE(last_seen_at, updated_at) DESC
      LIMIT ?
    `).all(employeeId ?? '', limit) as EntityRow[]
    return rows.map(rowToEntity)
  }

  getEntity(id: string): MemoryEntity | undefined {
    const row = this.sqlite.prepare('SELECT * FROM memory_entities WHERE id = ? AND deleted_at IS NULL').get(id) as EntityRow | undefined
    return row ? rowToEntity(row) : undefined
  }

  /** 按 id / 名称 / 别名解析实体；歧义时返回候选 */
  resolveEntity(nameOrId: string, employeeId?: string): { entity?: MemoryEntity; candidates: MemoryEntity[] } {
    const raw = (nameOrId || '').trim()
    if (!raw) return { candidates: [] }

    const byId = this.getEntity(raw)
    if (byId) return { entity: byId, candidates: [] }

    const target = normalizeName(raw)
    const rows = this.sqlite.prepare(`
      SELECT * FROM memory_entities
      WHERE deleted_at IS NULL
        AND (scope = 'user' OR (scope = 'employee' AND employee_id = ?))
      ORDER BY COALESCE(last_seen_at, updated_at) DESC
      LIMIT 200
    `).all(employeeId ?? '') as EntityRow[]

    const exact = rows
      .map(rowToEntity)
      .filter(e => normalizeName(e.name) === target || e.aliases.some(a => normalizeName(a) === target))
    if (exact.length === 1) return { entity: exact[0], candidates: [] }
    if (exact.length > 1) return { candidates: exact.slice(0, 5) }

    const fuzzy = rows
      .map(rowToEntity)
      .filter(e => normalizeName(e.name).includes(target) || target.includes(normalizeName(e.name)))
    if (fuzzy.length === 1) return { entity: fuzzy[0], candidates: [] }
    if (fuzzy.length > 1) return { candidates: fuzzy.slice(0, 5) }

    const fts = this.searchEntities(raw, employeeId, 5)
    if (fts.length === 1) return { entity: fts[0], candidates: [] }
    return { candidates: fts }
  }

  searchEntities(query: string, employeeId?: string, limit = 5): MemoryEntity[] {
    const match = buildEntityMatch(query)
    if (!match) return []
    const rows = this.sqlite.prepare(`
      SELECT e.* FROM memory_entities_fts f
      JOIN memory_entities e ON e.id = f.entity_id
      WHERE e.deleted_at IS NULL
        AND (e.scope = 'user' OR (e.scope = 'employee' AND e.employee_id = ?))
        AND memory_entities_fts MATCH ?
      ORDER BY bm25(memory_entities_fts) ASC
      LIMIT ?
    `).all(employeeId ?? '', match, limit) as EntityRow[]
    return rows.map(rowToEntity)
  }

  /** upsert 实体：同 scope 内按名称/别名去重；项目默认跨员工共享 */
  upsertEntity(params: {
    type: MemoryEntityType
    name: string
    aliases?: string[]
    summary?: string
    status?: string
    attributes?: Record<string, unknown>
    employeeId?: string | null
    scope?: MemoryDomainScope
  }): MemoryEntity | undefined {
    const name = (params.name || '').trim()
    if (!name) return undefined
    const scope: MemoryDomainScope = params.scope ?? (params.type === 'project' ? 'user' : 'employee')
    const employeeId = scope === 'employee' ? (params.employeeId ?? null) : null
    const aliases = Array.from(new Set((params.aliases || []).map(a => (a || '').trim()).filter(Boolean)))
    const now = Math.floor(Date.now() / 1000)

    const candidates = this.sqlite.prepare(`
      SELECT * FROM memory_entities
      WHERE deleted_at IS NULL AND type = ?
        AND ((scope = 'user') OR (scope = 'employee' AND employee_id = ?))
      ORDER BY COALESCE(last_seen_at, updated_at) DESC
      LIMIT 200
    `).all(params.type, employeeId ?? '') as EntityRow[]

    const target = normalizeName(name)
    const existing = candidates
      .map(rowToEntity)
      .find(e => normalizeName(e.name) === target || e.aliases.some(a => normalizeName(a) === target))
      || (aliases.length > 0
        ? candidates.map(rowToEntity).find(e => aliases.some(a => normalizeName(e.name) === normalizeName(a) || e.aliases.some(x => normalizeName(x) === normalizeName(a))))
        : undefined)

    if (existing) {
      const mergedAliases = Array.from(new Set([...existing.aliases, ...aliases])).slice(0, 20)
      const summary = (params.summary || existing.summary || '').trim()
      const status = (params.status || existing.status || '').trim()
      this.sqlite.prepare(`
        UPDATE memory_entities
        SET aliases_json = ?, summary = ?, status = ?, attributes_json = ?, updated_at = ?, last_seen_at = ?
        WHERE id = ?
      `).run(
        JSON.stringify(mergedAliases),
        summary,
        status,
        JSON.stringify({ ...existing.attributes, ...(params.attributes || {}) }),
        now,
        now,
        existing.id,
      )
      const updated = this.getEntity(existing.id)!
      this.syncFts(updated)
      return updated
    }

    const id = generateId()
    this.sqlite.prepare(`
      INSERT INTO memory_entities
        (id, type, name, aliases_json, summary, status, attributes_json, employee_id, scope, created_at, updated_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      params.type,
      name,
      JSON.stringify(aliases),
      (params.summary || '').trim(),
      (params.status || '').trim(),
      JSON.stringify(params.attributes || {}),
      employeeId,
      scope,
      now,
      now,
      now,
    )
    const created = this.getEntity(id)!
    this.syncFts(created)
    logger.info(`Upserted entity ${params.type}/${name} (${id})`)
    return created
  }

  /** 编辑实体卡：名称、别名、摘要、状态 */
  updateEntity(
    id: string,
    params: { name?: string; aliases?: string[]; summary?: string; status?: string },
  ): MemoryEntity | undefined {
    const existing = this.getEntity(id)
    if (!existing) return undefined
    const name = (params.name ?? existing.name).trim()
    if (!name) return undefined
    const aliases = Array.from(new Set(
      (params.aliases ?? existing.aliases).map(a => (a || '').trim()).filter(Boolean)
    )).slice(0, 20)
    this.sqlite.prepare(`
      UPDATE memory_entities
      SET name = ?, aliases_json = ?, summary = ?, status = ?, updated_at = ?, last_seen_at = ?
      WHERE id = ?
    `).run(
      name,
      JSON.stringify(aliases),
      (params.summary ?? existing.summary).trim(),
      (params.status ?? existing.status).trim(),
      Math.floor(Date.now() / 1000),
      Math.floor(Date.now() / 1000),
      id,
    )
    const updated = this.getEntity(id)!
    this.syncFts(updated)
    return updated
  }

  /** 软删除实体卡；同时清理 FTS，保留关联事实/会话卡以便恢复 */
  deleteEntity(id: string): boolean {
    const result = this.sqlite.prepare(
      'UPDATE memory_entities SET deleted_at = unixepoch() WHERE id = ? AND deleted_at IS NULL'
    ).run(id)
    if (result.changes > 0) {
      this.sqlite.prepare('DELETE FROM memory_entities_fts WHERE entity_id = ?').run(id)
    }
    return result.changes > 0
  }

  /** 把事实记忆按名称/别名挂到实体上；只补空关联，避免覆盖人工归属 */
  linkMemoriesToEntity(entityId: string, names: string[]): number {
    const terms = Array.from(new Set(names.map(n => (n || '').trim()).filter(n => n.length >= 2))).slice(0, 10)
    if (terms.length === 0) return 0
    const ids = new Set<string>()
    for (const term of terms) {
      const rows = this.sqlite.prepare(`
        SELECT id FROM employee_memories
        WHERE deleted_at IS NULL AND entity_id IS NULL AND content LIKE ?
        LIMIT 30
      `).all(`%${term}%`) as Array<{ id: string }>
      for (const row of rows) ids.add(row.id)
    }
    if (ids.size === 0) return 0
    const update = this.sqlite.prepare('UPDATE employee_memories SET entity_id = ? WHERE id = ? AND entity_id IS NULL')
    const tx = this.sqlite.transaction(() => {
      for (const id of ids) update.run(entityId, id)
    })
    tx()
    return ids.size
  }

  linkCardsToEntity(entityId: string, conversationId: string): void {
    this.sqlite.prepare(
      'UPDATE memory_conversation_cards SET project_entity_id = ? WHERE conversation_id = ?'
    ).run(entityId, conversationId)
  }

  /** 轻量关系：项目 → 人/文档/工具，用于后续按实体扩展召回 */
  addRelation(fromEntityId: string, toEntityId: string, relation: string, weight = 1): void {
    if (!fromEntityId || !toEntityId || fromEntityId === toEntityId) return
    this.sqlite.prepare(`
      INSERT INTO memory_relations (id, from_entity_id, to_entity_id, relation, weight)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(from_entity_id, to_entity_id, relation) DO UPDATE SET weight = excluded.weight
    `).run(generateId(), fromEntityId, toEntityId, relation, weight)
  }

  /** 一屏项目简报：实体 + 事实 + 会话卡 + 产物 + 时间线 */
  getProjectBrief(entityId: string, options?: { factsLimit?: number; cardsLimit?: number }): ProjectBrief | undefined {
    const entity = this.getEntity(entityId)
    if (!entity) return undefined

    const facts = this.sqlite.prepare(`
      SELECT id, content, topic, importance FROM employee_memories
      WHERE entity_id = ? AND deleted_at IS NULL AND (valid_to IS NULL OR valid_to > unixepoch())
      ORDER BY CASE importance WHEN 'critical' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, updated_at DESC
      LIMIT ?
    `).all(entityId, options?.factsLimit ?? 8) as Array<{ id: string; content: string; topic: string; importance: string }>

    const cardRows = this.sqlite.prepare(`
      SELECT * FROM memory_conversation_cards
      WHERE project_entity_id = ?
      ORDER BY updated_at DESC
      LIMIT ?
    `).all(entityId, options?.cardsLimit ?? 6) as CardRow[]
    const cards = cardRows.map(rowToCard)

    const artifacts: ProjectBrief['artifacts'] = []
    for (const card of cards) {
      for (const artifact of card.artifacts || []) {
        if (artifact?.path || artifact?.name) {
          artifacts.push({ ...artifact, conversationId: card.conversation_id })
        }
      }
    }

    const timeline = cards.map(card => ({
      at: card.conversation_at || card.updated_at,
      title: card.title,
      summary: card.outcome || card.summary,
    }))

    return {
      entity,
      facts,
      cards,
      artifacts: dedupeArtifacts(artifacts),
      timeline,
    }
  }

  /** 活跃项目指针：供常驻块注入，只取名称/状态/一句话摘要 */
  getActiveProjects(employeeId?: string, limit = 3): MemoryEntity[] {
    const rows = this.sqlite.prepare(`
      SELECT * FROM memory_entities
      WHERE deleted_at IS NULL AND type = 'project'
        AND (scope = 'user' OR (scope = 'employee' AND employee_id = ?))
      ORDER BY CASE WHEN status IN ('active', '进行中', 'in_progress') THEN 0 ELSE 1 END,
               COALESCE(last_seen_at, updated_at) DESC
      LIMIT ?
    `).all(employeeId ?? '', limit) as EntityRow[]
    return rows.map(rowToEntity)
  }

  /** 将项目简报压缩成 prompt 文本；超出预算时只保留标题与指针 */
  formatProjectBrief(brief: ProjectBrief, maxChars = 1200): string {
    const lines: string[] = []
    const push = (line: string) => {
      if (lines.join('\n').length + line.length + 1 > maxChars) return false
      lines.push(line)
      return true
    }
    push(`Project: ${brief.entity.name}${brief.entity.status ? ` (${brief.entity.status})` : ''}`)
    if (brief.entity.summary) push(`Summary: ${brief.entity.summary}`)
    if (brief.facts.length > 0) {
      push('Key facts:')
      for (const fact of brief.facts) push(`- ${fact.content}`)
    }
    if (brief.artifacts.length > 0) {
      push('Artifacts:')
      for (const artifact of brief.artifacts.slice(0, 6)) {
        push(`- ${artifact.name || artifact.path}${artifact.path ? ` (${artifact.path})` : ''}`)
      }
    }
    if (brief.cards.length > 0) {
      push('Recent work:')
      for (const card of brief.cards.slice(0, 4)) {
        push(`- ${card.title}: ${card.outcome || card.summary}`)
      }
    }
    return lines.join('\n')
  }

  private syncFts(entity: MemoryEntity): void {
    this.sqlite.prepare('DELETE FROM memory_entities_fts WHERE entity_id = ?').run(entity.id)
    this.sqlite.prepare(`
      INSERT INTO memory_entities_fts (name, aliases, summary, entity_id, type)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      segmentMemoryText(entity.name),
      segmentMemoryText(entity.aliases.join(' ')),
      segmentMemoryText(entity.summary),
      entity.id,
      entity.type,
    )
  }
}

function buildEntityMatch(query: string): string | null {
  const tokens = segmentMemoryText(query)
    .split(/\s+/)
    .map(t => t.trim())
    .filter(t => t.length >= 1)
    .slice(0, 8)
  if (tokens.length === 0) return null
  return tokens.map(t => `"${t.replace(/"/g, '')}"`).join(' OR ')
}

function dedupeArtifacts(artifacts: ProjectBrief['artifacts']): ProjectBrief['artifacts'] {
  const seen = new Set<string>()
  const result: ProjectBrief['artifacts'] = []
  for (const artifact of artifacts) {
    const key = artifact.path || artifact.name || ''
    if (!key || seen.has(key)) continue
    seen.add(key)
    result.push(artifact)
  }
  return result
}

export default MemoryEntityService
