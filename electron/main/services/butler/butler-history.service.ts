import DatabaseService from '../database.service'
import ConversationMessageStore, { extractMessageArtifacts } from '../conversation-message-store.service'
import ButlerStoreService from './butler-store.service'
import ButlerJobService from './butler-job.service'
import ButlerDirectoryService from './butler-directory.service'
import {
  buildConversationFtsMatch,
  buildConversationLikeTerms,
  buildConversationSnippet,
} from '../conversation-fts'
import { parseNaturalTime } from '../agent/tools/utils'
import { createLogger } from '../logger'
import type { ButlerJob } from '../../../shared/channels/butler'
import type { GeneratedFileInfo } from '../../../shared/types'

const logger = createLogger('ButlerHistory')

const MAX_LIMIT = 30
const MAX_DETAIL_CHARS = 30000

export type ButlerHistoryKind = 'all' | 'task' | 'run' | 'job'

export interface ButlerHistorySearchParams {
  query?: string
  kind?: ButlerHistoryKind
  employee_id?: string
  employee_name?: string
  start_time?: string | number
  end_time?: string | number
  limit?: number
  offset?: number
}

export interface ButlerHistoryTaskEntry {
  type: 'task'
  conversationId: string
  title: string
  summary: string
  snippet: string
  employeeId: string
  employeeName: string
  messageCount: number
  updatedAt: number | null
}

export interface ButlerHistoryRunEntry {
  type: 'run'
  runId: string
  employeeId: string
  employeeName: string
  status: string
  instruction: string
  summary: string
  error: string
  startedAt: number | null
  endedAt: number | null
  files: GeneratedFileInfo[]
}

export interface ButlerHistoryJobEntry {
  type: 'job'
  job: ButlerJob
}

export type ButlerHistoryEntry = ButlerHistoryTaskEntry | ButlerHistoryRunEntry | ButlerHistoryJobEntry

export interface ButlerHistorySearchResult {
  success: boolean
  output: string
  entries?: ButlerHistoryEntry[]
  total?: number
  error?: string
}

export interface ButlerHistoryDetailParams {
  kind: 'task' | 'run' | 'job'
  id: string
  max_chars?: number
  cursor?: string
}

interface DetailCursor {
  entryIdx: number
  charOffset: number
}

interface ConversationEntry {
  role: 'user' | 'assistant'
  text: string
  timestampMs?: number
}

function formatTime(seconds: number | null | undefined): string {
  if (!seconds || !Number.isFinite(seconds)) return '未知时间'
  const date = new Date(seconds * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function parseTime(input: string | number | undefined, boundary: 'start' | 'end'): number | undefined {
  if (input === undefined || input === null || input === '') return undefined
  if (typeof input === 'string') {
    const relative = parseRelativeTime(input.trim(), boundary)
    if (relative !== undefined) return relative
  }
  const parsed = parseNaturalTime(input)
  return parsed === null ? undefined : parsed
}

/** 历史检索常用的相对时间（今天/昨天/本周/上周/本月/上个月/最近 N 天） */
export function parseRelativeTime(raw: string, boundary: 'start' | 'end'): number | undefined {
  if (!raw) return undefined
  const text = raw.toLowerCase()
  const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate())
  const endOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59)
  const now = new Date()

  if (/^(今天|今日|today)$/.test(text)) {
    return Math.floor((boundary === 'start' ? startOfDay(now) : endOfDay(now)).getTime() / 1000)
  }
  if (/^(昨天|昨日|yesterday)$/.test(text)) {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
    return Math.floor((boundary === 'start' ? startOfDay(date) : endOfDay(date)).getTime() / 1000)
  }
  if (/^(本周|这周|这个星期|this week)$/.test(text)) {
    const offset = (now.getDay() + 6) % 7
    const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset)
    if (boundary === 'start') return Math.floor(startOfDay(monday).getTime() / 1000)
    return Math.floor(endOfDay(new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6)).getTime() / 1000)
  }
  if (/^(上周|上个星期|last week)$/.test(text)) {
    const offset = (now.getDay() + 6) % 7
    const thisMonday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset)
    const lastMonday = new Date(thisMonday.getFullYear(), thisMonday.getMonth(), thisMonday.getDate() - 7)
    if (boundary === 'start') return Math.floor(startOfDay(lastMonday).getTime() / 1000)
    return Math.floor(endOfDay(new Date(lastMonday.getFullYear(), lastMonday.getMonth(), lastMonday.getDate() + 6)).getTime() / 1000)
  }
  if (/^(本月|这个月|this month)$/.test(text)) {
    const first = new Date(now.getFullYear(), now.getMonth(), 1)
    if (boundary === 'start') return Math.floor(startOfDay(first).getTime() / 1000)
    return Math.floor(endOfDay(new Date(now.getFullYear(), now.getMonth() + 1, 0)).getTime() / 1000)
  }
  if (/^(上个月|上月|last month)$/.test(text)) {
    const first = new Date(now.getFullYear(), now.getMonth() - 1, 1)
    if (boundary === 'start') return Math.floor(startOfDay(first).getTime() / 1000)
    return Math.floor(endOfDay(new Date(now.getFullYear(), now.getMonth(), 0)).getTime() / 1000)
  }
  const recentDays = text.match(/(?:最近|过去|last)\s*(\d+)\s*(天|日|days?)/)
  if (recentDays) {
    const days = Math.max(1, Math.min(365, Number(recentDays[1]) || 1))
    if (boundary === 'start') {
      return Math.floor(startOfDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1)).getTime() / 1000)
    }
    return Math.floor(endOfDay(now).getTime() / 1000)
  }
  return undefined
}

function truncate(text: string, max: number): string {
  const value = String(text || '').replace(/\s+/g, ' ').trim()
  return value.length > max ? `${value.slice(0, max)}…` : value
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try { return JSON.parse(raw) as T } catch { return fallback }
}

/** 抽出可读对话正文：只保留 user / assistant answer，剥离思考与工具过程 */
export function extractConversationEntries(messages: any[]): ConversationEntry[] {
  if (!Array.isArray(messages)) return []
  const entries: ConversationEntry[] = []
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    const rawTs = typeof message.timestamp === 'number' ? message.timestamp : undefined
    const timestampMs = rawTs !== undefined ? (rawTs > 1e12 ? rawTs : rawTs * 1000) : undefined
    if (message.role === 'user') {
      if (typeof message.content === 'string' && message.content.trim()) {
        entries.push({ role: 'user', text: message.content, timestampMs })
      }
      continue
    }
    if (message.role !== 'assistant') continue
    const parts: string[] = []
    const seenParts = new Set<string>()
    const pushPart = (value: unknown) => {
      if (typeof value !== 'string') return
      const text = value.trim()
      if (!text || seenParts.has(text)) return
      seenParts.add(text)
      parts.push(text)
    }
    pushPart(message.content)
    if (Array.isArray(message.segments)) {
      for (const segment of message.segments) {
        if (segment?.type === 'answer') pushPart(segment.content)
      }
    }
    const text = parts.join('\n').trim()
    if (text) entries.push({ role: 'assistant', text, timestampMs })
  }
  return entries
}

function sliceEntries(entries: ConversationEntry[], cursor: DetailCursor, maxChars: number) {
  const parts: string[] = []
  let used = 0
  let index = Math.max(0, cursor.entryIdx)
  let charOffset = Math.max(0, cursor.charOffset)
  while (index < entries.length) {
    const entry = entries[index]
    const remaining = entry.text.slice(charOffset)
    const budget = maxChars - used
    const time = entry.timestampMs ? ` @ ${new Date(entry.timestampMs).toLocaleString('zh-CN')}` : ''
    const header = `[${index + 1}] ${entry.role === 'user' ? '用户' : '助手'}${time}:`
    if (remaining.length <= budget) {
      parts.push(`${header}\n${remaining}`)
      used += remaining.length
      index += 1
      charOffset = 0
    } else {
      const slice = remaining.slice(0, budget)
      parts.push(`${header}\n${slice}\n…(本条已截断，续取请传 nextCursor)`)
      used += slice.length
      charOffset += budget
      break
    }
  }
  const nextCursor = index < entries.length ? { entryIdx: index, charOffset } : null
  return { text: parts.join('\n\n'), nextCursor, totalChars: used }
}

function encodeCursor(cursor: DetailCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf-8').toString('base64')
}

function decodeCursor(raw: string): DetailCursor {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64').toString('utf-8'))
    return {
      entryIdx: Math.max(0, Math.floor(Number(parsed?.entryIdx) || 0)),
      charOffset: Math.max(0, Math.floor(Number(parsed?.charOffset) || 0)),
    }
  } catch {
    return { entryIdx: 0, charOffset: 0 }
  }
}

function formatTaskEntry(entry: ButlerHistoryTaskEntry): string {
  const lines = [
    `[task] ${formatTime(entry.updatedAt)} · ${entry.employeeName || '未知员工'} · ${truncate(entry.title, 80) || '无标题任务'}`,
    `  conversationId: ${entry.conversationId} · ${entry.messageCount} 条消息`,
  ]
  if (entry.summary) lines.push(`  摘要: ${truncate(entry.summary, 220)}`)
  if (entry.snippet) lines.push(`  相关片段: ${truncate(entry.snippet, 220)}`)
  return lines.join('\n')
}

function formatRunEntry(entry: ButlerHistoryRunEntry): string {
  const lines = [
    `[run] ${formatTime(entry.endedAt || entry.startedAt)} · ${entry.employeeName || '未知员工'} · ${entry.status}`,
    `  runId: ${entry.runId}`,
    `  任务: ${truncate(entry.instruction, 220)}`,
  ]
  if (entry.summary) lines.push(`  结果: ${truncate(entry.summary, 260)}`)
  if (entry.error) lines.push(`  问题: ${truncate(entry.error, 160)}`)
  if (entry.files.length > 0) lines.push(`  产物: ${entry.files.slice(0, 4).map(file => file.path).join('; ')}`)
  return lines.join('\n')
}

function formatJobEntry(entry: ButlerHistoryJobEntry): string {
  const job = entry.job
  const lines = [
    `[job] ${formatTime(job.completedAt || job.updatedAt)} · ${truncate(job.title, 80) || '未命名任务'} · ${job.status}`,
    `  jobId: ${job.id}`,
  ]
  if (job.resultSummary) lines.push(`  结果: ${truncate(job.resultSummary, 260)}`)
  if (job.deliverables.length > 0) lines.push(`  产物: ${job.deliverables.slice(0, 4).map(file => file.path).join('; ')}`)
  return lines.join('\n')
}

export function formatHistoryEntry(entry: ButlerHistoryEntry): string {
  if (entry.type === 'task') return formatTaskEntry(entry)
  if (entry.type === 'run') return formatRunEntry(entry)
  return formatJobEntry(entry)
}

function entryTime(entry: ButlerHistoryEntry): number {
  if (entry.type === 'task') return entry.updatedAt || 0
  if (entry.type === 'run') return entry.endedAt || entry.startedAt || 0
  return entry.job.completedAt || entry.job.updatedAt || 0
}

/**
 * 数字员工历史检索：
 * - 任务会话：跨员工搜索 conversations（FTS + LIKE + 消息行兜底）
 * - 子任务：sub_agent_runs（委托/后台执行记录，排除管家任务单避免重复）
 * - 管家任务：butler_jobs
 */
class ButlerHistoryService {
  private static instance: ButlerHistoryService
  private db = DatabaseService.getInstance()
  private store = ButlerStoreService.getInstance()
  private jobService = ButlerJobService.getInstance()
  private directory = ButlerDirectoryService.getInstance()

  static getInstance(): ButlerHistoryService {
    if (!ButlerHistoryService.instance) {
      ButlerHistoryService.instance = new ButlerHistoryService()
    }
    return ButlerHistoryService.instance
  }

  overview(): { taskCount: number; latestTitle: string; latestAt: number | null; recentTitles: string[] } {
    try {
      const row = this.db.getDb().prepare(
        `SELECT COUNT(*) AS n FROM conversations
         WHERE status = 'active'
           AND (parent_conversation_id = '' OR parent_conversation_id IS NULL)
           AND COALESCE(kind, '') = ''`
      ).get() as { n?: number } | undefined
      const recent = this.db.getDb().prepare(
        `SELECT title, COALESCE(last_message_at, created_at) AS ts FROM conversations
         WHERE status = 'active'
           AND (parent_conversation_id = '' OR parent_conversation_id IS NULL)
           AND COALESCE(kind, '') = ''
         ORDER BY COALESCE(last_message_at, created_at) DESC LIMIT 3`
      ).all() as Array<{ title?: string; ts?: number }>
      const jobRow = this.db.getDb().prepare(
        'SELECT COUNT(*) AS n, MAX(COALESCE(completed_at, updated_at)) AS ts FROM butler_jobs'
      ).get() as { n?: number; ts?: number } | undefined
      const latestJob = this.db.getDb().prepare(
        'SELECT title FROM butler_jobs ORDER BY COALESCE(completed_at, updated_at) DESC LIMIT 1'
      ).get() as { title?: string } | undefined
      const jobCount = Number(jobRow?.n || 0)
      const jobAt = jobRow?.ts ? Number(jobRow.ts) : null
      const latest = recent[0]
      const latestAt = Math.max(Number(latest?.ts || 0), Number(jobAt || 0)) || null
      const latestTitle = jobAt && jobAt >= Number(latest?.ts || 0)
        ? (latestJob?.title || latest?.title || '')
        : (latest?.title || '')
      const recentTitles = [
        ...(jobCount > 0 && latestJob?.title ? [latestJob.title] : []),
        ...recent.map(item => item.title || ''),
      ].filter(Boolean)
      return {
        taskCount: Number(row?.n || 0) + jobCount,
        latestTitle,
        latestAt,
        recentTitles: Array.from(new Set(recentTitles)).slice(0, 4),
      }
    } catch {
      return { taskCount: 0, latestTitle: '', latestAt: null, recentTitles: [] }
    }
  }

  formatOverviewBlock(): string {
    const overview = this.overview()
    if (overview.taskCount === 0) {
      return '<history_overview>No digital-employee task history is recorded yet.</history_overview>'
    }
    const latest = overview.latestTitle
      ? ` Latest: 「${truncate(overview.latestTitle, 60)}」 at ${formatTime(overview.latestAt)}.`
      : ''
    const recent = overview.recentTitles.length > 0
      ? ` Recent tasks: ${overview.recentTitles.map(title => `「${truncate(title, 40)}」`).join(', ')}.`
      : ''
    return `<history_overview>${overview.taskCount} tasks are recorded across employee conversations and butler jobs.${latest}${recent} When the user asks about past work, call butler_history_search before answering; never claim there are no records without searching.</history_overview>`
  }

  search(params: ButlerHistorySearchParams = {}): ButlerHistorySearchResult {
    try {
      const kind = params.kind && ['all', 'task', 'run', 'job'].includes(params.kind) ? params.kind : 'all'
      const query = String(params.query || '').trim()
      const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(Number(params.limit) || 10)))
      const offset = Math.max(0, Math.min(200, Math.floor(Number(params.offset) || 0)))
      const fetchLimit = Math.min(260, limit + offset)
      const employeeIds = this.resolveEmployeeIds(params.employee_id, params.employee_name)
      if (employeeIds.error) return { success: false, output: employeeIds.error, error: employeeIds.error }
      const startTime = parseTime(params.start_time, 'start')
      const endTime = parseTime(params.end_time, 'end')

      const entries: ButlerHistoryEntry[] = []
      if (kind === 'all' || kind === 'task') {
        entries.push(...this.searchTasks(query, employeeIds.ids, startTime, endTime, fetchLimit))
      }
      if (kind === 'all' || kind === 'run') {
        entries.push(...this.searchRuns(query, employeeIds.ids, startTime, endTime, fetchLimit))
      }
      if (kind === 'all' || kind === 'job') {
        entries.push(...this.searchJobs(query, fetchLimit))
      }

      entries.sort((a, b) => entryTime(b) - entryTime(a))
      const total = entries.length
      const paged = entries.slice(offset, offset + limit)
      if (paged.length === 0) {
        const label = query ? `「${query}」` : ''
        return {
          success: true,
          output: `没有找到${label}相关的历史记录。已检索数字员工任务、子任务与管家任务。`,
          entries: [],
          total: 0,
        }
      }

      const output = `找到 ${total} 条历史记录（显示 ${offset + 1}-${offset + paged.length}）：\n\n${paged.map(formatHistoryEntry).join('\n\n')}`
      return { success: true, output, entries: paged, total }
    } catch (err: any) {
      logger.warn('历史检索失败:', err?.message || err)
      return { success: false, output: `历史检索失败: ${err?.message || err}`, error: `历史检索失败: ${err?.message || err}` }
    }
  }

  detail(params: ButlerHistoryDetailParams): { success: boolean; output: string; nextCursor?: string | null; hasMore?: boolean; error?: string } {
    const kind = params.kind
    const id = String(params.id || '').trim()
    if (!id) return { success: false, output: 'id 不能为空', error: 'id 不能为空' }
    if (kind === 'job') {
      const job = this.jobService.getJob(id)
      if (!job) return { success: false, output: `未找到管家任务 ${id}`, error: `未找到管家任务 ${id}` }
      return { success: true, output: this.jobService.formatJobDetail(id) }
    }
    if (kind === 'run') {
      return this.runDetail(id)
    }
    return this.taskDetail(id, params)
  }

  private taskDetail(conversationId: string, params: ButlerHistoryDetailParams) {
    const db = this.db.getDb()
    const row = db.prepare(
      `SELECT c.id, c.title, c.summary, c.message_count, c.last_message_at, c.created_at,
              c.employee_id, e.name AS employee_name
       FROM conversations c LEFT JOIN employees e ON e.id = c.employee_id
       WHERE c.id = ? LIMIT 1`
    ).get(conversationId) as any
    if (!row) return { success: false, output: `未找到任务 ${conversationId}`, error: `未找到任务 ${conversationId}` }

    const messages = ConversationMessageStore.getInstance().getAll(conversationId)
    const entries = extractConversationEntries(messages)
    const maxChars = Math.max(500, Math.min(MAX_DETAIL_CHARS, Math.floor(Number(params.max_chars) || 8000)))
    const cursor = params.cursor ? decodeCursor(params.cursor) : { entryIdx: 0, charOffset: 0 }
    const slice = sliceEntries(entries, cursor, maxChars)
    const nextCursor = slice.nextCursor ? encodeCursor(slice.nextCursor) : null
    const files = new Map<string, GeneratedFileInfo>()
    for (const message of messages) {
      for (const file of extractMessageArtifacts(message)) {
        if (file?.path) files.set(file.path, file)
      }
    }

    const header = [
      `标题: ${row.title || '无标题任务'}`,
      `conversationId: ${row.id}`,
      `员工: ${row.employee_name || '未知员工'}`,
      `最后消息: ${formatTime(row.last_message_at || row.created_at)}`,
      `消息数: ${row.message_count || 0}`,
      row.summary ? `摘要: ${row.summary}` : '',
      files.size > 0 ? `产物:\n${Array.from(files.values()).slice(0, 20).map(file => `- ${file.path}`).join('\n')}` : '',
    ].filter(Boolean).join('\n')
    const tail = nextCursor
      ? '还有更多内容，可用相同 id 与 nextCursor 续取。'
      : '已到末尾。'
    return {
      success: true,
      output: `${header}\n\n--- 任务内容 ---\n${slice.text || '(无文本内容)'}\n\n--- ${tail} ---`,
      nextCursor,
      hasMore: !!nextCursor,
    }
  }

  private runDetail(runId: string) {
    const row = this.db.getDb().prepare(
      `SELECT r.*, e.name AS employee_name FROM sub_agent_runs r
       LEFT JOIN employees e ON e.id = r.employee_id WHERE r.run_id = ? LIMIT 1`
    ).get(runId) as any
    if (!row) return { success: false, output: `未找到子任务 ${runId}`, error: `未找到子任务 ${runId}` }
    const inputs = parseJson<any>(row.inputs_json, {})
    const result = parseJson<any>(row.result_json, {})
    const files = [...(result.generatedFiles || []), ...(result.autoDetectedFiles || [])] as GeneratedFileInfo[]
    const lines = [
      `runId: ${row.run_id}`,
      `员工: ${row.employee_name || row.employee_id || '未知员工'}`,
      `状态: ${row.status}`,
      `时间: ${formatTime(row.started_at)} → ${formatTime(row.ended_at)}`,
      `任务: ${inputs.instruction || '(未记录)'}`,
      result.summary ? `\n结果:\n${truncate(String(result.summary), 4000)}` : '',
      row.error ? `\n问题: ${row.error}` : '',
      files.length > 0 ? `\n产物:\n${files.slice(0, 20).map(file => `- ${file.path}`).join('\n')}` : '',
    ].filter(Boolean)
    return { success: true, output: lines.join('\n') }
  }

  private resolveEmployeeIds(employeeId?: string, employeeName?: string): { ids?: string[]; error?: string } {
    const id = String(employeeId || '').trim()
    if (id) {
      const profile = this.directory.get(id)
      if (!profile) return { error: `未找到执行者 ${id}` }
      return { ids: [id] }
    }
    const name = String(employeeName || '').trim()
    if (!name) return { ids: [] }
    const matches = this.directory.listEnabled().filter(profile => (
      profile.name === name || profile.name.includes(name) || name.includes(profile.name)
    ))
    if (matches.length === 0) return { error: `未找到执行者「${name}」` }
    return { ids: matches.map(profile => profile.id) }
  }

  private searchTasks(query: string, employeeIds: string[] | undefined, startTime?: number, endTime?: number, limit = 10): ButlerHistoryTaskEntry[] {
    const db = this.db.getDb()
    const clauses: string[] = [
      "c.status = 'active'",
      "(c.parent_conversation_id = '' OR c.parent_conversation_id IS NULL)",
      "COALESCE(c.kind, '') = ''",
    ]
    const params: any[] = []
    if (employeeIds && employeeIds.length > 0) {
      clauses.push(`c.employee_id IN (${employeeIds.map(() => '?').join(',')})`)
      params.push(...employeeIds)
    }
    if (startTime !== undefined) {
      clauses.push('COALESCE(c.last_message_at, c.created_at) >= ?')
      params.push(startTime)
    }
    if (endTime !== undefined) {
      clauses.push('COALESCE(c.last_message_at, c.created_at) <= ?')
      params.push(endTime)
    }
    const baseWhere = clauses.join(' AND ')
    const rows: any[] = []

    if (query) {
      const ftsQueries = Array.from(new Set([
        buildConversationFtsMatch(query, 'all'),
        buildConversationFtsMatch(query, 'any'),
      ].filter((value): value is string => !!value)))
      for (const ftsQuery of ftsQueries) {
        if (rows.length > 0) break
        try {
          rows.push(...db.prepare(
            `SELECT c.id, c.title, c.summary, c.message_count, c.last_message_at, c.created_at,
                    c.employee_id, e.name AS employee_name, COALESCE(f.content_raw, '') AS preview_raw
             FROM conversations_fts f
             JOIN conversations c ON c.id = f.conversation_id
             LEFT JOIN employees e ON e.id = c.employee_id
             WHERE ${baseWhere} AND conversations_fts MATCH ?
             ORDER BY f.rank LIMIT ?`
          ).all(...params, ftsQuery, limit))
        } catch { /* FTS 语法异常时走 LIKE */ }
      }

      if (rows.length === 0) {
        const tokens = buildConversationLikeTerms(query)
        if (tokens.length > 0) {
          const tokenCond = `(c.title LIKE ? ESCAPE '\\' OR COALESCE(c.summary, '') LIKE ? ESCAPE '\\' OR EXISTS (
            SELECT 1 FROM conversations_fts f WHERE f.conversation_id = c.id AND f.content_raw LIKE ? ESCAPE '\\'
          ))`
          const likeClause = tokens.map(() => tokenCond).join(' AND ')
          const likeParams = tokens.flatMap(token => {
            const pattern = `%${token.replace(/[%_]/g, m => `\\${m}`)}%`
            return [pattern, pattern, pattern]
          })
          rows.push(...db.prepare(
            `SELECT c.id, c.title, c.summary, c.message_count, c.last_message_at, c.created_at,
                    c.employee_id, e.name AS employee_name,
                    COALESCE((SELECT f.content_raw FROM conversations_fts f WHERE f.conversation_id = c.id), '') AS preview_raw
             FROM conversations c LEFT JOIN employees e ON e.id = c.employee_id
             WHERE ${baseWhere} AND (${likeClause})
             ORDER BY COALESCE(c.last_message_at, c.created_at) DESC LIMIT ?`
          ).all(...params, ...likeParams, limit))
        }
      }

      // FTS 尚未建索引（新任务 600ms 内）时，直接扫消息行兜底
      if (rows.length === 0) {
        const tokens = buildConversationLikeTerms(query)
        if (tokens.length > 0) {
          const tokenCond = `(c.title LIKE ? ESCAPE '\\' OR COALESCE(c.summary, '') LIKE ? ESCAPE '\\' OR EXISTS (
            SELECT 1 FROM conversation_messages cm WHERE cm.conversation_id = c.id AND cm.data_json LIKE ? ESCAPE '\\'
          ))`
          const likeClause = tokens.map(() => tokenCond).join(' AND ')
          const likeParams = tokens.flatMap(token => {
            const pattern = `%${token.replace(/[%_]/g, m => `\\${m}`)}%`
            return [pattern, pattern, pattern]
          })
          rows.push(...db.prepare(
            `SELECT c.id, c.title, c.summary, c.message_count, c.last_message_at, c.created_at,
                    c.employee_id, e.name AS employee_name, '' AS preview_raw
             FROM conversations c LEFT JOIN employees e ON e.id = c.employee_id
             WHERE ${baseWhere} AND (${likeClause})
             ORDER BY COALESCE(c.last_message_at, c.created_at) DESC LIMIT ?`
          ).all(...params, ...likeParams, limit))
        }
      }
    } else {
      rows.push(...db.prepare(
        `SELECT c.id, c.title, c.summary, c.message_count, c.last_message_at, c.created_at,
                c.employee_id, e.name AS employee_name, '' AS preview_raw
         FROM conversations c LEFT JOIN employees e ON e.id = c.employee_id
         WHERE ${baseWhere}
         ORDER BY COALESCE(c.last_message_at, c.created_at) DESC LIMIT ?`
      ).all(...params, limit))
    }

    return rows.map(row => ({
      type: 'task' as const,
      conversationId: row.id,
      title: row.title || '无标题任务',
      summary: row.summary || '',
      snippet: buildConversationSnippet(row.preview_raw || '', query),
      employeeId: row.employee_id || '',
      employeeName: row.employee_name || '',
      messageCount: Number(row.message_count) || 0,
      updatedAt: row.last_message_at || row.created_at || null,
    }))
  }

  private searchRuns(query: string, employeeIds: string[] | undefined, startTime?: number, endTime?: number, limit = 10): ButlerHistoryRunEntry[] {
    const db = this.db.getDb()
    const clauses: string[] = [
      "COALESCE(r.job_id, '') = ''",
      "COALESCE(r.lifecycle, 'persistent') != 'ephemeral'",
      "COALESCE(r.employee_id, '') != ''",
    ]
    const params: any[] = []
    if (employeeIds && employeeIds.length > 0) {
      clauses.push(`r.employee_id IN (${employeeIds.map(() => '?').join(',')})`)
      params.push(...employeeIds)
    }
    if (startTime !== undefined) {
      clauses.push('COALESCE(r.ended_at, r.started_at, 0) >= ?')
      params.push(startTime)
    }
    if (endTime !== undefined) {
      clauses.push('COALESCE(r.ended_at, r.started_at, 0) <= ?')
      params.push(endTime)
    }
    if (query) {
      const tokens = buildConversationLikeTerms(query)
      if (tokens.length > 0) {
        const tokenClauses: string[] = []
        for (const token of tokens) {
          tokenClauses.push('(r.inputs_json LIKE ? ESCAPE \'\\\' OR r.result_json LIKE ? ESCAPE \'\\\')')
          const pattern = `%${token.replace(/[%_]/g, m => `\\${m}`)}%`
          params.push(pattern, pattern)
        }
        clauses.push(`(${tokenClauses.join(' OR ')})`)
      }
    }
    const rows = db.prepare(
      `SELECT r.run_id, r.employee_id, r.status, r.inputs_json, r.result_json, r.error, r.started_at, r.ended_at,
              e.name AS employee_name
       FROM sub_agent_runs r LEFT JOIN employees e ON e.id = r.employee_id
       WHERE ${clauses.join(' AND ')}
       ORDER BY COALESCE(r.ended_at, r.started_at, 0) DESC LIMIT ?`
    ).all(...params, limit) as any[]

    return rows.map(row => {
      const inputs = parseJson<any>(row.inputs_json, {})
      const result = parseJson<any>(row.result_json, {})
      return {
        type: 'run' as const,
        runId: row.run_id,
        employeeId: row.employee_id || '',
        employeeName: row.employee_name || row.employee_id || '',
        status: row.status || 'unknown',
        instruction: String(inputs.instruction || ''),
        summary: String(result.summary || ''),
        error: String(row.error || ''),
        startedAt: row.started_at ? Number(row.started_at) : null,
        endedAt: row.ended_at ? Number(row.ended_at) : null,
        files: [...(result.generatedFiles || []), ...(result.autoDetectedFiles || [])],
      }
    })
  }

  private searchJobs(query: string, limit = 10): ButlerHistoryJobEntry[] {
    const terms = query ? buildConversationLikeTerms(query) : []
    const jobs = this.store.listJobs(200)
      .filter(job => {
        if (terms.length === 0) return true
        const text = `${job.title} ${job.request} ${job.resultSummary}`.toLowerCase()
        return terms.every(term => text.includes(term.toLowerCase()))
      })
      .slice(0, limit)
    return jobs.map(job => ({ type: 'job' as const, job }))
  }
}

export default ButlerHistoryService
