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

/** 名称归一化：全半角、大小写、空白、标点与引号差异不影响匹配 */
function normalizeName(text: string): string {
  return (text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
}

/** 去掉「项目/project」这类泛化后缀后的项目核心键，用于识别换名重复项目 */
function projectKey(text: string): string {
  let key = normalizeName(text)
  const suffixes = ['项目', '工程', '专项', 'project', 'projects']
  let changed = true
  while (changed) {
    changed = false
    for (const suffix of suffixes) {
      if (key.length > suffix.length && key.endsWith(suffix)) {
        key = key.slice(0, -suffix.length)
        changed = true
      }
    }
  }
  return key
}

/** 过于泛化的核心键不参与模糊合并，避免「数据/工具」类误合并 */
const GENERIC_PROJECT_KEYS = new Set([
  '项目', '任务', '工作', '系统', '平台', '工具', '应用', '产品', '计划',
  'project', 'task', 'work', 'system', 'platform', 'tool', 'app', 'application', 'plan',
])

function isGenericKey(key: string): boolean {
  return !key || key.length < 2 || GENERIC_PROJECT_KEYS.has(key)
}

/** 两个项目名是否指向同一项目：归一化相等，或较短核心名被较长核心名包含 */
function isSimilarProjectKey(a: string, b: string): boolean {
  if (!a || !b || isGenericKey(a) || isGenericKey(b)) return false
  if (a === b) return true
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a]
  const hasCjk = /[\u3400-\u9fff]/.test(shorter)
  if (shorter.length < (hasCjk ? 2 : 3)) return false
  let index = longer.indexOf(shorter)
  while (index >= 0) {
    const after = longer[index + shorter.length] ?? ''
    // 数字编号相邻不合并：「批量项目2」不应吞掉「批量项目20」
    if (!/\d/.test(after)) return true
    index = longer.indexOf(shorter, index + 1)
  }
  return false
}

function collectProjectKeys(name: string, aliases: string[]): string[] {
  const keys = new Set<string>()
  for (const raw of [name, ...aliases]) {
    const key = projectKey(raw)
    if (!isGenericKey(key)) keys.add(key)
  }
  return Array.from(keys)
}

function isSameProjectIdentity(
  a: { name: string; aliases: string[] },
  b: { name: string; aliases: string[] },
): boolean {
  const keysA = collectProjectKeys(a.name, a.aliases)
  const keysB = collectProjectKeys(b.name, b.aliases)
  return keysA.some(ka => keysB.some(kb => isSimilarProjectKey(ka, kb)))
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

/** 合并别名：按归一化名称去重并排除规范名本身，最多保留 20 个 */
function mergeAliases(canonical: { name: string; aliases: string[] }, additions: string[]): string[] {
  const seen = new Set<string>([normalizeName(canonical.name)])
  const result: string[] = []
  for (const raw of [...canonical.aliases, ...additions]) {
    const alias = (raw || '').trim()
    const key = normalizeName(alias)
    if (!key || seen.has(key)) continue
    seen.add(key)
    result.push(alias)
    if (result.length >= 20) break
  }
  return result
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

  /** 作用域过滤：传 employeeId 只看该员工的卡片，不传只看全局（user）卡片 */
  private scopeWhere(employeeId?: string, prefix = ''): { clause: string; params: string[] } {
    if (employeeId) {
      return {
        clause: `${prefix}scope = 'employee' AND ${prefix}employee_id = ?`,
        params: [employeeId],
      }
    }
    return { clause: `${prefix}scope = 'user'`, params: [] }
  }

  private matchesScope(entity: MemoryEntity, employeeId?: string): boolean {
    if (employeeId) return entity.scope === 'employee' && entity.employee_id === employeeId
    return entity.scope === 'user'
  }

  listEntities(employeeId?: string, limit = 50, type?: MemoryEntityType): MemoryEntity[] {
    const scope = this.scopeWhere(employeeId)
    const params: unknown[] = [...scope.params]
    let typeClause = ''
    if (type) {
      typeClause = 'AND type = ?'
      params.push(type)
    }
    params.push(limit)
    const rows = this.sqlite.prepare(`
      SELECT * FROM memory_entities
      WHERE deleted_at IS NULL
        AND ${scope.clause}
        ${typeClause}
      ORDER BY COALESCE(last_seen_at, updated_at) DESC
      LIMIT ?
    `).all(...params) as EntityRow[]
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
    if (byId && this.matchesScope(byId, employeeId)) return { entity: byId, candidates: [] }

    const target = normalizeName(raw)
    const scope = this.scopeWhere(employeeId)
    const rows = this.sqlite.prepare(`
      SELECT * FROM memory_entities
      WHERE deleted_at IS NULL
        AND ${scope.clause}
      ORDER BY COALESCE(last_seen_at, updated_at) DESC
      LIMIT 200
    `).all(...scope.params) as EntityRow[]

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
    const scope = this.scopeWhere(employeeId, 'e.')
    const rows = this.sqlite.prepare(`
      SELECT e.* FROM memory_entities_fts f
      JOIN memory_entities e ON e.id = f.entity_id
      WHERE e.deleted_at IS NULL
        AND ${scope.clause}
        AND memory_entities_fts MATCH ?
      ORDER BY bm25(memory_entities_fts) ASC
      LIMIT ?
    `).all(...scope.params, match, limit) as EntityRow[]
    return rows.map(rowToEntity)
  }

  /** upsert 实体：同 scope 内按名称/别名去重；未指定 scope 时带 employeeId 落员工作用域，否则项目落全局 */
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
    const scope: MemoryDomainScope = params.scope ?? (
      params.type === 'project'
        ? (params.employeeId ? 'employee' : 'user')
        : 'employee'
    )
    const employeeId = scope === 'employee' ? (params.employeeId ?? null) : null
    const aliases = Array.from(new Set((params.aliases || []).map(a => (a || '').trim()).filter(Boolean)))
    const now = Math.floor(Date.now() / 1000)

    const candidateScope = scope === 'employee'
      ? { clause: "scope = 'employee' AND employee_id = ?", params: [employeeId ?? ''] }
      : { clause: "scope = 'user'", params: [] }
    const candidates = this.sqlite.prepare(`
      SELECT * FROM memory_entities
      WHERE deleted_at IS NULL AND type = ?
        AND ${candidateScope.clause}
      ORDER BY COALESCE(last_seen_at, updated_at) DESC
      LIMIT 200
    `).all(params.type, ...candidateScope.params) as EntityRow[]

    const mapped = candidates.map(rowToEntity)
    const target = normalizeName(name)
    const existing = mapped
      .find(e => normalizeName(e.name) === target || e.aliases.some(a => normalizeName(a) === target))
      || (aliases.length > 0
        ? mapped.find(e => aliases.some(a => normalizeName(e.name) === normalizeName(a) || e.aliases.some(x => normalizeName(x) === normalizeName(a))))
        : undefined)
      || (params.type === 'project'
        ? mapped.find(e => isSameProjectIdentity({ name: e.name, aliases: e.aliases }, { name, aliases }))
        : undefined)

    if (existing) {
      // 自动匹配到已有项目时，把新叫法记成别名，后续会话即可复用同一张项目卡
      const additions = params.type === 'project' ? [name, ...aliases] : aliases
      const mergedAliases = mergeAliases(existing, additions)
      const summary = (existing.summary || params.summary || '').trim()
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
    const initialStatus = (params.status ?? (params.type === 'project' ? 'active' : '')).trim()
    this.sqlite.prepare(`
      INSERT INTO memory_entities
        (id, type, name, aliases_json, summary, status, attributes_json, employee_id, scope, created_at, updated_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      params.type,
      name,
      JSON.stringify(mergeAliases({ name, aliases: [] }, aliases)),
      (params.summary || '').trim(),
      initialStatus,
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

  /** 合并两个同类型实体：迁移会话卡/事实/关系，把来源名称并入目标别名，最后软删来源 */
  mergeEntities(sourceId: string, targetId: string): MemoryEntity | undefined {
    if (!sourceId || !targetId || sourceId === targetId) return undefined
    const source = this.getEntity(sourceId)
    const target = this.getEntity(targetId)
    if (!source || !target || source.type !== target.type) return undefined

    const now = Math.floor(Date.now() / 1000)
    const mergedAliases = mergeAliases(target, [source.name, ...source.aliases])
    const summary = (target.summary || source.summary || '').trim()
    const status = (target.status || source.status || '').trim()
    const attributes = { ...source.attributes, ...target.attributes }
    const lastSeen = Math.max(target.last_seen_at || 0, source.last_seen_at || 0) || now

    const tx = this.sqlite.transaction(() => {
      this.sqlite.prepare(
        'UPDATE memory_conversation_cards SET project_entity_id = ? WHERE project_entity_id = ?'
      ).run(target.id, source.id)
      this.sqlite.prepare(
        'UPDATE employee_memories SET entity_id = ? WHERE entity_id = ?'
      ).run(target.id, source.id)
      this.migrateRelations(source.id, target.id)
      this.sqlite.prepare(`
        UPDATE memory_entities
        SET aliases_json = ?, summary = ?, status = ?, attributes_json = ?, updated_at = ?, last_seen_at = ?
        WHERE id = ?
      `).run(
        JSON.stringify(mergedAliases),
        summary,
        status,
        JSON.stringify(attributes),
        now,
        lastSeen,
        target.id,
      )
      this.sqlite.prepare(
        'UPDATE memory_entities SET deleted_at = unixepoch() WHERE id = ? AND deleted_at IS NULL'
      ).run(source.id)
      this.sqlite.prepare('DELETE FROM memory_entities_fts WHERE entity_id = ?').run(source.id)
    })
    tx()

    const updated = this.getEntity(target.id)!
    this.syncFts(updated)
    logger.info(`Merged entity ${source.type}/${source.name} into ${target.name} (${target.id})`)
    return updated
  }

  /** 自动合并历史遗留的重复项目卡：按名称/别名相似度聚类到关联内容最丰富的一张 */
  dedupeDuplicateProjects(): { merged: number; groups: number } {
    const rows = this.sqlite.prepare(`
      SELECT * FROM memory_entities
      WHERE deleted_at IS NULL AND type = 'project'
      ORDER BY COALESCE(last_seen_at, updated_at) DESC
      LIMIT 500
    `).all() as EntityRow[]
    const entities = rows.map(rowToEntity)
    if (entities.length < 2) return { merged: 0, groups: 0 }

    const cardCounts = new Map<string, number>()
    const cardRows = this.sqlite.prepare(`
      SELECT project_entity_id AS id, COUNT(*) AS count
      FROM memory_conversation_cards WHERE project_entity_id IS NOT NULL
      GROUP BY project_entity_id
    `).all() as Array<{ id: string; count: number }>
    for (const row of cardRows) cardCounts.set(row.id, row.count)
    const factCounts = new Map<string, number>()
    const factRows = this.sqlite.prepare(`
      SELECT entity_id AS id, COUNT(*) AS count
      FROM employee_memories WHERE entity_id IS NOT NULL AND deleted_at IS NULL
      GROUP BY entity_id
    `).all() as Array<{ id: string; count: number }>
    for (const row of factRows) factCounts.set(row.id, row.count)

    const score = (entity: MemoryEntity) =>
      (cardCounts.get(entity.id) || 0) * 3 + (factCounts.get(entity.id) || 0) + entity.aliases.length * 0.1
    entities.sort((a, b) =>
      score(b) - score(a)
      || a.created_at - b.created_at
      || (b.last_seen_at || b.updated_at) - (a.last_seen_at || a.updated_at)
    )

    const canonical: MemoryEntity[] = []
    const touched = new Set<string>()
    let merged = 0
    for (const entity of entities) {
      const target = canonical.find(c =>
        c.scope === entity.scope
        && c.employee_id === entity.employee_id
        && isSameProjectIdentity(c, entity)
      )
      if (!target) {
        canonical.push(entity)
        continue
      }
      const updated = this.mergeEntities(entity.id, target.id)
      if (!updated) continue
      merged++
      touched.add(target.id)
      const idx = canonical.indexOf(target)
      if (idx >= 0) canonical[idx] = updated
    }
    if (merged > 0) logger.info(`Auto-merged ${merged} duplicate project(s) into ${touched.size} canonical project(s)`)
    return { merged, groups: touched.size }
  }

  /** 关系表迁移：把 source 的出入边改挂到 target，去重/自环直接丢弃 */
  private migrateRelations(sourceId: string, targetId: string): void {
    const rows = this.sqlite.prepare(
      'SELECT * FROM memory_relations WHERE from_entity_id = ? OR to_entity_id = ?'
    ).all(sourceId, sourceId) as Array<{
      id: string
      from_entity_id: string
      to_entity_id: string
      relation: string
      weight: number
    }>
    for (const row of rows) {
      const from = row.from_entity_id === sourceId ? targetId : row.from_entity_id
      const to = row.to_entity_id === sourceId ? targetId : row.to_entity_id
      this.sqlite.prepare('DELETE FROM memory_relations WHERE id = ?').run(row.id)
      if (from === to) continue
      this.sqlite.prepare(`
        INSERT INTO memory_relations (id, from_entity_id, to_entity_id, relation, weight)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(from_entity_id, to_entity_id, relation) DO UPDATE SET weight = MAX(weight, excluded.weight)
      `).run(generateId(), from, to, row.relation, row.weight)
    }
  }

  /** 把事实记忆按名称/别名挂到实体上；只补空关联，并限制在实体所属作用域内 */
  linkMemoriesToEntity(entityId: string, names: string[]): number {
    const entity = this.getEntity(entityId)
    if (!entity) return 0
    const terms = Array.from(new Set(names.map(n => (n || '').trim()).filter(n => n.length >= 2))).slice(0, 10)
    if (terms.length === 0) return 0
    const ownerClause = entity.scope === 'employee'
      ? "AND scope = 'employee' AND employee_id = ?"
      : "AND scope = 'global'"
    const ownerParams = entity.scope === 'employee' ? [entity.employee_id ?? ''] : []
    const ids = new Set<string>()
    for (const term of terms) {
      const rows = this.sqlite.prepare(`
        SELECT id FROM employee_memories
        WHERE deleted_at IS NULL AND entity_id IS NULL AND content LIKE ?
          ${ownerClause}
        LIMIT 30
      `).all(`%${term}%`, ...ownerParams) as Array<{ id: string }>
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

  /** 活跃项目指针：供常驻块注入，只取该员工自己的项目（不混入全局/其他员工项目） */
  getActiveProjects(employeeId?: string, limit = 3): MemoryEntity[] {
    const scope = this.scopeWhere(employeeId)
    const rows = this.sqlite.prepare(`
      SELECT * FROM memory_entities
      WHERE deleted_at IS NULL AND type = 'project'
        AND ${scope.clause}
      ORDER BY CASE WHEN status IN ('active', '进行中', 'in_progress') THEN 0 ELSE 1 END,
               COALESCE(last_seen_at, updated_at) DESC
      LIMIT ?
    `).all(...scope.params, limit) as EntityRow[]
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
