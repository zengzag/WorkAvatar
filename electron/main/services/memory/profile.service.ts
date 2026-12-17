import DatabaseService from '../database.service'
import { createLogger } from '../logger'
import { parseJSON } from '../llm-json-parser'
import { buildProfileSynthesisPrompt, buildWorkDigestPrompt } from './memory-prompts'
import { memoryLlmChat } from './memory-llm'
import {
  PROFILE_REFRESH_SECONDS,
  type UserProfile,
  type UserProfileSections,
  type WorkDigest,
} from './memory-types'

const logger = createLogger('MemoryProfile')

function emptySections(): UserProfileSections {
  return {
    identity: '',
    role: '',
    organization: '',
    domains: [],
    goals: [],
    active_projects: [],
    preferences: [],
    constraints: [],
    artifact_expectations: [],
    interests: [],
    people: [],
    tools: [],
  }
}

function normalizeSections(raw: Partial<UserProfileSections> | null | undefined): UserProfileSections {
  const base = emptySections()
  if (!raw || typeof raw !== 'object') return base
  const strings = (value: unknown, max = 12): string[] => {
    if (!Array.isArray(value)) return []
    return value
      .map(v => (typeof v === 'string' ? v.trim() : ''))
      .filter(Boolean)
      .slice(0, max)
  }
  return {
    identity: typeof raw.identity === 'string' ? raw.identity.trim() : '',
    role: typeof raw.role === 'string' ? raw.role.trim() : '',
    organization: typeof raw.organization === 'string' ? raw.organization.trim() : '',
    domains: strings(raw.domains, 8),
    goals: strings(raw.goals, 8),
    active_projects: Array.isArray(raw.active_projects)
      ? raw.active_projects
          .filter(p => p && typeof p.name === 'string' && p.name.trim())
          .slice(0, 6)
          .map(p => ({ name: p.name.trim(), status: p.status, summary: p.summary }))
      : [],
    preferences: strings(raw.preferences, 12),
    constraints: strings(raw.constraints, 12),
    artifact_expectations: strings(raw.artifact_expectations, 8),
    interests: strings(raw.interests, 10),
    people: strings(raw.people, 10),
    tools: strings(raw.tools, 10),
  }
}

function formatDateKey(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate())
}

function periodRange(period: 'day' | 'week' | 'month', anchor?: string): { start: number; end: number; key: string; label: string } {
  const base = anchor ? new Date(anchor) : new Date()
  const valid = Number.isNaN(base.getTime()) ? new Date() : base
  if (period === 'day') {
    const start = startOfDay(valid)
    const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1)
    return { start: Math.floor(start.getTime() / 1000), end: Math.floor(end.getTime() / 1000), key: formatDateKey(start), label: formatDateKey(start) }
  }
  if (period === 'week') {
    const day = startOfDay(valid)
    const weekday = (day.getDay() + 6) % 7
    const start = new Date(day.getFullYear(), day.getMonth(), day.getDate() - weekday)
    const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7)
    const jan1 = new Date(start.getFullYear(), 0, 1)
    const week = Math.ceil((((start.getTime() - jan1.getTime()) / 86400000) + jan1.getDay() + 1) / 7)
    return {
      start: Math.floor(start.getTime() / 1000),
      end: Math.floor(end.getTime() / 1000),
      key: `${start.getFullYear()}-W${String(week).padStart(2, '0')}`,
      label: `${formatDateKey(start)} ~ ${formatDateKey(new Date(end.getTime() - 86400000))}`,
    }
  }
  const start = new Date(valid.getFullYear(), valid.getMonth(), 1)
  const end = new Date(valid.getFullYear(), valid.getMonth() + 1, 1)
  return {
    start: Math.floor(start.getTime() / 1000),
    end: Math.floor(end.getTime() / 1000),
    key: `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, '0')}`,
    label: `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, '0')}`,
  }
}

interface CardRow {
  conversation_id: string
  title: string
  summary: string
  outcome: string
  tags_json: string
  conversation_at: number | null
  updated_at: number
}

interface DigestRow {
  id: string
  period_type: WorkDigest['period_type']
  period_key: string
  scope: string
  summary: string
  highlights_json: string
  open_items_json: string
  projects_json: string
  created_at: number
  updated_at: number
}

function parseArray<T>(raw: string | null | undefined): T[] {
  try {
    const parsed = JSON.parse(raw || '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/** 画像行键：不传 employeeId 为全局默认画像，传入则为该员工独立画像 */
function profileRowId(employeeId?: string): string {
  return employeeId ? `employee:${employeeId}` : 'default'
}

/** 工作日志归属键：复用 scope 列，员工日志存 employee:<id>，全局日志存 user */
function workLogScope(employeeId?: string): string {
  return employeeId ? `employee:${employeeId}` : 'user'
}

/**
 * 用户画像与工作日志。
 *
 * 画像不是「事实记忆」的替代品：它从会话卡与高价值事实中归纳，
 * 输出稳定分区供常驻注入；工作日志按日/周/月从卡片汇总，避免回读原文。
 */
class MemoryProfileService {
  private db: DatabaseService
  private static instance: MemoryProfileService

  private constructor() {
    this.db = DatabaseService.getInstance()
  }

  static getInstance(): MemoryProfileService {
    if (!MemoryProfileService.instance) {
      MemoryProfileService.instance = new MemoryProfileService()
    }
    return MemoryProfileService.instance
  }

  private get sqlite() {
    return this.db.getDb()
  }

  getProfile(employeeId?: string): UserProfile {
    const row = this.sqlite.prepare(
      'SELECT sections_json, version, updated_at FROM memory_user_profile WHERE id = ?'
    ).get(profileRowId(employeeId)) as { sections_json: string; version: number; updated_at: number } | undefined
    if (!row) return { sections: emptySections(), version: 0, updated_at: 0 }
    let parsed: Partial<UserProfileSections> | null = null
    try { parsed = JSON.parse(row.sections_json) } catch { /* ignore */ }
    return {
      sections: normalizeSections(parsed),
      version: row.version,
      updated_at: row.updated_at,
    }
  }

  saveProfile(sections: UserProfileSections, employeeId?: string): UserProfile {
    const normalized = normalizeSections(sections)
    const now = Math.floor(Date.now() / 1000)
    const current = this.getProfile(employeeId)
    this.sqlite.prepare(`
      INSERT INTO memory_user_profile (id, sections_json, version, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        sections_json = excluded.sections_json,
        version = excluded.version,
        updated_at = excluded.updated_at
    `).run(profileRowId(employeeId), JSON.stringify(normalized), current.version + 1, now)
    return this.getProfile(employeeId)
  }

  /** 从会话卡 + 事实刷新画像（传 employeeId 只汇总该员工，隔离其他员工会话） */
  async refreshProfile(providerId?: string, modelId?: string, employeeId?: string): Promise<UserProfile> {
    const current = this.getProfile(employeeId)
    if (current.updated_at > 0 && Math.floor(Date.now() / 1000) - current.updated_at < PROFILE_REFRESH_SECONDS) {
      return current
    }
    const cards = (employeeId
      ? this.sqlite.prepare(`
          SELECT conversation_id, title, summary, outcome, tags_json, conversation_at, updated_at
          FROM memory_conversation_cards
          WHERE employee_id = ?
          ORDER BY COALESCE(conversation_at, updated_at) DESC LIMIT 40
        `).all(employeeId)
      : this.sqlite.prepare(`
          SELECT conversation_id, title, summary, outcome, tags_json, conversation_at, updated_at
          FROM memory_conversation_cards
          ORDER BY COALESCE(conversation_at, updated_at) DESC LIMIT 40
        `).all()) as CardRow[]
    const facts = (employeeId
      ? this.sqlite.prepare(`
          SELECT content, topic, importance FROM employee_memories
          WHERE deleted_at IS NULL AND (valid_to IS NULL OR valid_to > unixepoch())
            AND ((scope = 'employee' AND employee_id = ?) OR scope = 'global')
          ORDER BY CASE importance WHEN 'critical' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, updated_at DESC
          LIMIT 30
        `).all(employeeId)
      : this.sqlite.prepare(`
          SELECT content, topic, importance FROM employee_memories
          WHERE deleted_at IS NULL AND scope = 'global' AND (valid_to IS NULL OR valid_to > unixepoch())
          ORDER BY CASE importance WHEN 'critical' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, updated_at DESC
          LIMIT 30
        `).all()) as Array<{ content: string; topic: string; importance: string }>

    if (!providerId || (cards.length === 0 && facts.length === 0)) return current

    try {
      const prompt = buildProfileSynthesisPrompt(
        cards.map(c => ({
          title: c.title,
          summary: c.summary || c.outcome,
          tags: parseArray<string>(c.tags_json),
          updated_at: c.conversation_at || c.updated_at,
        })),
        facts,
        current.version > 0 ? current.sections : null,
      )
      const rowId = profileRowId(employeeId)
      const raw = await memoryLlmChat(providerId, modelId, prompt, {
        maxTokens: 2048,
        logSource: 'memory_profile',
        sessionId: `memory-profile:${rowId}`,
      })
      const parsed = parseJSON<Partial<UserProfileSections> | null>(raw, null)
      if (parsed) {
        return this.saveProfile(normalizeSections(parsed), employeeId)
      }
    } catch (err: any) {
      logger.warn(`用户画像刷新失败: ${err?.message || err}`)
    }
    return current
  }

  /** 画像压缩成常驻文本；只保留最稳定的分区 */
  formatProfilePrompt(maxChars = 800, employeeId?: string): string {
    const { sections } = this.getProfile(employeeId)
    const lines: string[] = []
    const push = (line: string) => {
      if (lines.join('\n').length + line.length + 1 > maxChars) return false
      lines.push(line)
      return true
    }
    const basics = [
      sections.identity,
      sections.role,
      sections.organization,
    ].filter(Boolean)
    if (basics.length) push(`User: ${basics.join(' · ')}`)
    if (sections.domains.length) push(`Domains: ${sections.domains.join(', ')}`)
    if (sections.goals.length) push(`Goals: ${sections.goals.join('; ')}`)
    if (sections.active_projects.length) {
      push('Active projects:')
      for (const project of sections.active_projects) {
        push(`- ${project.name}${project.status ? ` (${project.status})` : ''}${project.summary ? `: ${project.summary}` : ''}`)
      }
    }
    if (sections.preferences.length) push(`Preferences: ${sections.preferences.join('; ')}`)
    if (sections.constraints.length) push(`Constraints: ${sections.constraints.join('; ')}`)
    if (sections.artifact_expectations.length) push(`Artifact expectations: ${sections.artifact_expectations.join('; ')}`)
    return lines.join('\n')
  }

  getWorkLog(
    period: 'day' | 'week' | 'month',
    anchor?: string,
    providerId?: string,
    modelId?: string,
    employeeId?: string,
  ): Promise<WorkDigest> {
    return this.buildWorkLog(period, anchor, providerId, modelId, employeeId)
  }

  /** 删除某期工作日志缓存，下次打开会重新汇总 */
  deleteWorkLog(period: 'day' | 'week' | 'month', anchor?: string, employeeId?: string): boolean {
    const range = periodRange(period, anchor)
    const result = this.sqlite.prepare(
      'DELETE FROM memory_work_digests WHERE period_type = ? AND period_key = ? AND scope = ?'
    ).run(period, range.key, workLogScope(employeeId))
    return result.changes > 0
  }

  deleteWorkLogById(id: string, employeeId?: string): boolean {
    const result = this.sqlite.prepare(
      'DELETE FROM memory_work_digests WHERE id = ? AND scope = ?'
    ).run(id, workLogScope(employeeId))
    return result.changes > 0
  }

  /** 分页列出已持久化的工作日志，避免长期使用后一次加载上百条 */
  listWorkLogs(params: {
    limit?: number
    offset?: number
    employeeId?: string
  } = {}): { items: WorkDigest[]; total: number; hasMore: boolean } {
    const rawLimit = Math.floor(Number(params.limit))
    const limit = Math.max(1, Math.min(Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 20, 50))
    const rawOffset = Math.floor(Number(params.offset))
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0
    const scope = workLogScope(params.employeeId)
    const totalRow = this.sqlite.prepare(
      'SELECT COUNT(*) AS count FROM memory_work_digests WHERE scope = ?'
    ).get(scope) as { count: number } | undefined
    const total = totalRow?.count ?? 0
    const rows = this.sqlite.prepare(`
      SELECT * FROM memory_work_digests
      WHERE scope = ?
      ORDER BY updated_at DESC, period_key DESC
      LIMIT ? OFFSET ?
    `).all(scope, limit, offset) as DigestRow[]
    const items = rows.map(row => this.rowToDigest(row))
    return { items, total, hasMore: offset + items.length < total }
  }

  private async buildWorkLog(
    period: 'day' | 'week' | 'month',
    anchor: string | undefined,
    providerId: string | undefined,
    modelId: string | undefined,
    employeeId?: string,
  ): Promise<WorkDigest> {
    const range = periodRange(period, anchor)
    const scope = workLogScope(employeeId)
    const employeeFilter = employeeId ? 'AND employee_id = ?' : ''
    const employeeParams = employeeId ? [employeeId] : []
    const latestRow = this.sqlite.prepare(`
      SELECT MAX(updated_at) as latest FROM memory_conversation_cards
      WHERE COALESCE(conversation_at, updated_at) >= ? AND COALESCE(conversation_at, updated_at) < ?
        ${employeeFilter}
    `).get(range.start, range.end, ...employeeParams) as { latest: number | null } | undefined
    const latestCardAt = latestRow?.latest ?? 0
    const cached = this.sqlite.prepare(`
      SELECT * FROM memory_work_digests WHERE period_type = ? AND period_key = ? AND scope = ?
    `).get(period, range.key, scope) as DigestRow | undefined
    // 有 LLM 时重新生成（用户点「生成摘要」）；否则优先复用缓存，避免打开面板就触发模型调用
    if (cached && !providerId && cached.updated_at >= latestCardAt) return this.rowToDigest(cached)

    const cards = this.sqlite.prepare(`
      SELECT conversation_id, title, summary, outcome, tags_json, conversation_at, updated_at
      FROM memory_conversation_cards
      WHERE COALESCE(conversation_at, updated_at) >= ? AND COALESCE(conversation_at, updated_at) < ?
        ${employeeFilter}
      ORDER BY COALESCE(conversation_at, updated_at) DESC
      LIMIT 60
    `).all(range.start, range.end, ...employeeParams) as CardRow[]

    let summary = ''
    let highlights: string[] = []
    let openItems: string[] = []
    let projects: WorkDigest['projects'] = []

    if (providerId && cards.length > 0) {
      try {
        const prompt = buildWorkDigestPrompt(
          range.label,
          cards.map(c => ({
            title: c.title,
            summary: c.summary,
            outcome: c.outcome,
            tags: parseArray<string>(c.tags_json),
            updated_at: c.conversation_at || c.updated_at,
          })),
        )
        const raw = await memoryLlmChat(providerId, modelId, prompt, {
          maxTokens: 1024,
          logSource: 'memory_work_digest',
          sessionId: `memory-work-log:${scope}:${period}:${range.key}`,
        })
        const parsed = parseJSON<{ summary?: string; highlights?: string[]; open_items?: string[]; projects?: WorkDigest['projects'] } | null>(raw, null)
        if (parsed) {
          summary = (parsed.summary || '').trim()
          highlights = (parsed.highlights || []).filter(Boolean).slice(0, 8)
          openItems = (parsed.open_items || []).filter(Boolean).slice(0, 8)
          projects = (parsed.projects || []).filter(p => p?.name).slice(0, 6)
        }
      } catch (err: any) {
        logger.warn(`工作日志 LLM 生成失败: ${err?.message || err}`)
      }
    }

    if (!summary) {
      summary = cards.length > 0
        ? `完成 ${cards.length} 个任务：${cards.slice(0, 5).map(c => c.title).join('、')}`
        : '该时间段没有记录到任务。'
      highlights = cards.slice(0, 6).map(c => c.summary || c.outcome || c.title)
    }

    const now = Math.floor(Date.now() / 1000)
    const digest: WorkDigest = {
      id: `digest:${scope}:${period}:${range.key}`,
      period_type: period,
      period_key: range.key,
      scope,
      summary,
      highlights,
      open_items: openItems,
      projects,
      created_at: now,
      updated_at: now,
    }
    this.sqlite.prepare(`
      INSERT INTO memory_work_digests
        (id, period_type, period_key, scope, summary, highlights_json, open_items_json, projects_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(period_type, period_key, scope) DO UPDATE SET
        summary = excluded.summary,
        highlights_json = excluded.highlights_json,
        open_items_json = excluded.open_items_json,
        projects_json = excluded.projects_json,
        updated_at = excluded.updated_at
    `).run(
      digest.id,
      digest.period_type,
      digest.period_key,
      digest.scope,
      digest.summary,
      JSON.stringify(digest.highlights),
      JSON.stringify(digest.open_items),
      JSON.stringify(digest.projects),
      digest.created_at,
      digest.updated_at,
    )
    return digest
  }

  formatWorkLog(digest: WorkDigest): string {
    const lines = [
      `Work log ${digest.period_type} ${digest.period_key}:`,
      digest.summary,
    ]
    if (digest.highlights.length) {
      lines.push('Highlights:')
      for (const item of digest.highlights) lines.push(`- ${item}`)
    }
    if (digest.open_items.length) {
      lines.push('Open items:')
      for (const item of digest.open_items) lines.push(`- ${item}`)
    }
    if (digest.projects.length) {
      lines.push('Projects:')
      for (const project of digest.projects) lines.push(`- ${project.name}${project.status ? ` (${project.status})` : ''}`)
    }
    return lines.join('\n')
  }

  private rowToDigest(row: DigestRow): WorkDigest {
    return {
      id: row.id,
      period_type: row.period_type,
      period_key: row.period_key,
      scope: row.scope,
      summary: row.summary,
      highlights: parseArray<string>(row.highlights_json),
      open_items: parseArray<string>(row.open_items_json),
      projects: parseArray<WorkDigest['projects'][number]>(row.projects_json),
      created_at: row.created_at,
      updated_at: row.updated_at,
    }
  }
}

export default MemoryProfileService
