import { randomUUID } from 'crypto'
import DatabaseService from '../database.service'
import { createLogger } from '../logger'
import { BUTLER_THREAD_ID } from '../../../shared/channels/butler'
import type {
  ButlerJob,
  ButlerJobRun,
  ButlerMessage,
  ButlerQuote,
  ButlerThread,
  ButlerTurn,
  ButlerTurnState,
} from '../../../shared/channels/butler'

const logger = createLogger('ButlerStore')

function nowSec(): number {
  return Math.floor(Date.now() / 1000)
}

function parseJson<T>(raw: string | undefined | null, fallback: T): T {
  if (!raw) return fallback
  try { return JSON.parse(raw) as T } catch { return fallback }
}

function rowToMessage(row: any): ButlerMessage {
  return {
    id: row.id,
    threadId: row.thread_id,
    turnId: row.turn_id || '',
    seq: Number(row.seq) || 0,
    role: row.role,
    kind: row.kind,
    content: row.content || '',
    quote: parseJson<ButlerQuote | undefined>(row.quote_json, undefined),
    jobId: row.job_id || undefined,
    meta: parseJson<Record<string, any> | undefined>(row.meta_json, undefined),
    createdAt: Number(row.created_at) || 0,
  }
}

function rowToTurn(row: any): ButlerTurn {
  return {
    id: row.id,
    threadId: row.thread_id,
    userMessageId: row.user_message_id || '',
    state: row.state as ButlerTurnState,
    quote: parseJson<ButlerQuote | undefined>(row.quote_json, undefined),
    error: row.error || undefined,
    createdAt: Number(row.created_at) || 0,
    settledAt: row.settled_at ? Number(row.settled_at) : undefined,
  }
}

function rowToJob(row: any): ButlerJob {
  return {
    id: row.id,
    threadId: row.thread_id,
    originTurnId: row.origin_turn_id || '',
    originMessageId: row.origin_message_id || '',
    title: row.title || '',
    request: row.request || '',
    status: row.status,
    stage: row.stage || '',
    resultSummary: row.result_summary || '',
    deliverables: parseJson<any[]>(row.deliverables_json, []),
    executors: [],
    delivered: Number(row.delivered) === 1,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    completedAt: row.completed_at ? Number(row.completed_at) : null,
  }
}

function rowToJobRun(row: any): ButlerJobRun {
  return {
    id: row.id,
    jobId: row.job_id,
    runId: row.run_id || '',
    employeeId: row.employee_id || '',
    employeeName: row.employee_name || '',
    status: row.status || 'queued',
    partial: row.partial_text || '',
    summary: row.summary || '',
    error: row.error || undefined,
    files: parseJson<any[]>(row.files_json, []),
    startedAt: row.started_at ? Number(row.started_at) : null,
    endedAt: row.ended_at ? Number(row.ended_at) : null,
  }
}

/**
 * 管家独立存储：线程 / 轮次 / 消息 / 任务单 / 执行者 / 记忆。
 * 不写入 employees / conversations / conversation_messages。
 */
class ButlerStoreService {
  private db = DatabaseService.getInstance()
  private static instance: ButlerStoreService

  static getInstance(): ButlerStoreService {
    if (!ButlerStoreService.instance) {
      ButlerStoreService.instance = new ButlerStoreService()
    }
    return ButlerStoreService.instance
  }

  // ==================== 线程 ====================

  ensureThread(): ButlerThread {
    const db = this.db.getDb()
    const row = db.prepare('SELECT * FROM butler_threads WHERE id = ?').get(BUTLER_THREAD_ID) as any
    if (row) {
      return {
        id: row.id,
        title: row.title || 'OneAvatar',
        summary: row.summary || '',
        defaultModel: parseJson<any>(row.default_model_json, undefined),
        createdAt: Number(row.created_at) || 0,
        updatedAt: Number(row.updated_at) || 0,
      }
    }
    const now = nowSec()
    db.prepare(
      'INSERT INTO butler_threads (id, title, summary, default_model_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(BUTLER_THREAD_ID, 'OneAvatar', '', '', now, now)
    return { id: BUTLER_THREAD_ID, title: 'OneAvatar', summary: '', createdAt: now, updatedAt: now }
  }

  getThread(): ButlerThread {
    return this.ensureThread()
  }

  setThreadModel(model: { providerId: string; modelId?: string } | null): void {
    this.ensureThread()
    this.db.getDb().prepare(
      'UPDATE butler_threads SET default_model_json = ?, updated_at = ? WHERE id = ?'
    ).run(model ? JSON.stringify(model) : '', nowSec(), BUTLER_THREAD_ID)
  }

  setThreadSummary(summary: string): void {
    this.ensureThread()
    this.db.getDb().prepare(
      'UPDATE butler_threads SET summary = ?, updated_at = ? WHERE id = ?'
    ).run(summary, nowSec(), BUTLER_THREAD_ID)
  }

  // ==================== 轮次 ====================

  createTurn(params: { userMessageId: string; quote?: ButlerQuote }): ButlerTurn {
    const id = `turn_${randomUUID()}`
    const now = nowSec()
    this.db.getDb().prepare(
      'INSERT INTO butler_turns (id, thread_id, user_message_id, state, quote_json, context_json, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      id,
      BUTLER_THREAD_ID,
      params.userMessageId,
      'queued',
      params.quote ? JSON.stringify(params.quote) : '',
      '',
      '',
      now,
    )
    return {
      id,
      threadId: BUTLER_THREAD_ID,
      userMessageId: params.userMessageId,
      state: 'queued',
      quote: params.quote,
      createdAt: now,
    }
  }

  getTurn(turnId: string): ButlerTurn | null {
    const row = this.db.getDb().prepare('SELECT * FROM butler_turns WHERE id = ?').get(turnId) as any
    return row ? rowToTurn(row) : null
  }

  updateTurn(turnId: string, patch: { state?: ButlerTurnState; error?: string; settledAt?: number }): ButlerTurn | null {
    const fields: string[] = []
    const values: any[] = []
    if (patch.state !== undefined) { fields.push('state = ?'); values.push(patch.state) }
    if (patch.error !== undefined) { fields.push('error = ?'); values.push(patch.error) }
    if (patch.settledAt !== undefined) { fields.push('settled_at = ?'); values.push(patch.settledAt) }
    if (fields.length > 0) {
      values.push(turnId)
      this.db.getDb().prepare(`UPDATE butler_turns SET ${fields.join(', ')} WHERE id = ?`).run(...values)
    }
    return this.getTurn(turnId)
  }

  listTurns(limit = 30): ButlerTurn[] {
    const rows = this.db.getDb().prepare(
      'SELECT * FROM butler_turns WHERE thread_id = ? ORDER BY created_at DESC LIMIT ?'
    ).all(BUTLER_THREAD_ID, Math.max(1, Math.min(200, limit))) as any[]
    return rows.map(rowToTurn)
  }

  /** 启动恢复：上次退出时未结束的轮次标记失败 */
  recoverUnfinishedTurns(): void {
    try {
      const info = this.db.getDb().prepare(
        `UPDATE butler_turns SET state = 'failed',
           error = COALESCE(NULLIF(error, ''), '应用重启，回复中断'),
           settled_at = COALESCE(settled_at, ?)
         WHERE state NOT IN ('settled', 'cancelled', 'failed')`
      ).run(nowSec())
      if (Number(info.changes) > 0) logger.warn(`恢复中断的管家轮次 ${info.changes} 条`)
    } catch (err: any) {
      logger.warn('恢复管家轮次失败:', err?.message || err)
    }
  }

  // ==================== 消息 ====================

  appendMessage(params: {
    turnId?: string
    role: ButlerMessage['role']
    kind: ButlerMessage['kind']
    content: string
    quote?: ButlerQuote
    jobId?: string
    meta?: Record<string, any>
    id?: string
    createdAt?: number
  }): ButlerMessage {
    const db = this.db.getDb()
    const id = params.id || `bmsg_${randomUUID()}`
    const createdAt = params.createdAt || Date.now()
    const tx = db.transaction(() => {
      const maxRow = db.prepare(
        'SELECT COALESCE(MAX(seq), -1) AS maxSeq FROM butler_messages WHERE thread_id = ?'
      ).get(BUTLER_THREAD_ID) as { maxSeq?: number } | undefined
      const seq = Number(maxRow?.maxSeq ?? -1) + 1
      db.prepare(
        `INSERT INTO butler_messages (id, thread_id, turn_id, seq, role, kind, content, quote_json, job_id, meta_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        BUTLER_THREAD_ID,
        params.turnId || '',
        seq,
        params.role,
        params.kind,
        params.content || '',
        params.quote ? JSON.stringify(params.quote) : '',
        params.jobId || '',
        params.meta ? JSON.stringify(params.meta) : '',
        createdAt,
      )
      return seq
    })
    const seq = tx()
    return {
      id,
      threadId: BUTLER_THREAD_ID,
      turnId: params.turnId || '',
      seq,
      role: params.role,
      kind: params.kind,
      content: params.content || '',
      quote: params.quote,
      jobId: params.jobId,
      meta: params.meta,
      createdAt,
    }
  }

  updateMessage(id: string, patch: { content?: string; meta?: Record<string, any>; quote?: ButlerQuote }): ButlerMessage | null {
    const fields: string[] = []
    const values: any[] = []
    if (patch.content !== undefined) { fields.push('content = ?'); values.push(patch.content) }
    if (patch.meta !== undefined) { fields.push('meta_json = ?'); values.push(patch.meta ? JSON.stringify(patch.meta) : '') }
    if (patch.quote !== undefined) { fields.push('quote_json = ?'); values.push(patch.quote ? JSON.stringify(patch.quote) : '') }
    if (fields.length > 0) {
      values.push(id)
      this.db.getDb().prepare(`UPDATE butler_messages SET ${fields.join(', ')} WHERE id = ?`).run(...values)
    }
    return this.getMessage(id)
  }

  getMessage(id: string): ButlerMessage | null {
    const row = this.db.getDb().prepare('SELECT * FROM butler_messages WHERE id = ?').get(id) as any
    return row ? rowToMessage(row) : null
  }

  deleteMessage(id: string): string[] {
    const info = this.db.getDb().prepare('DELETE FROM butler_messages WHERE id = ?').run(id)
    return Number(info.changes) > 0 ? [id] : []
  }

  /** 删除整轮：消息与轮次记录一并移除，任务单不受影响 */
  deleteTurn(turnId: string): string[] {
    const db = this.db.getDb()
    const rows = db.prepare('SELECT id FROM butler_messages WHERE turn_id = ?').all(turnId) as Array<{ id: string }>
    const ids = rows.map(row => row.id)
    const tx = db.transaction(() => {
      db.prepare('DELETE FROM butler_messages WHERE turn_id = ?').run(turnId)
      db.prepare('DELETE FROM butler_turns WHERE id = ?').run(turnId)
    })
    tx()
    return ids
  }

  getMessagePage(params: { limit?: number; beforeSeq?: number } = {}): {
    messages: ButlerMessage[]
    total: number
    hasOlder: boolean
    oldestSeq: number | null
  } {
    const db = this.db.getDb()
    const limit = Math.max(1, Math.min(200, params.limit ?? 60))
    const total = Number((db.prepare('SELECT COUNT(*) AS n FROM butler_messages WHERE thread_id = ?')
      .get(BUTLER_THREAD_ID) as { n?: number } | undefined)?.n || 0)
    const rows = (params.beforeSeq === undefined
      ? db.prepare('SELECT * FROM butler_messages WHERE thread_id = ? ORDER BY seq DESC LIMIT ?')
          .all(BUTLER_THREAD_ID, limit)
      : db.prepare('SELECT * FROM butler_messages WHERE thread_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?')
          .all(BUTLER_THREAD_ID, params.beforeSeq, limit)) as any[]
    rows.reverse()
    const oldestSeq = rows.length > 0 ? Number(rows[0].seq) : null
    return {
      messages: rows.map(rowToMessage),
      total,
      hasOlder: oldestSeq !== null && oldestSeq > 0,
      oldestSeq,
    }
  }

  /** 上下文构建：取最近 N 个已结束轮次的可读消息（用户 / 回复 / 交付） */
  listContextMessages(limitTurns = 12): ButlerMessage[] {
    const db = this.db.getDb()
    const turns = db.prepare(
      `SELECT id FROM butler_turns
       WHERE thread_id = ? AND state IN ('settled', 'monitoring', 'cancelled', 'failed')
       ORDER BY created_at DESC LIMIT ?`
    ).all(BUTLER_THREAD_ID, Math.max(1, Math.min(50, limitTurns))) as Array<{ id: string }>
    const turnIds = turns.map(turn => turn.id)
    if (turnIds.length === 0) return []
    const placeholders = turnIds.map(() => '?').join(',')
    const rows = db.prepare(
      `SELECT * FROM butler_messages
       WHERE thread_id = ? AND turn_id IN (${placeholders}) AND kind IN ('user', 'answer', 'delivery')
       ORDER BY seq ASC`
    ).all(BUTLER_THREAD_ID, ...turnIds) as any[]
    return rows.map(rowToMessage)
  }

  /** 较早轮次摘要：跳过最近 recentTurns 个轮次，压缩更早的用户诉求与结果 */
  buildOlderTurnDigest(recentTurns = 12, limit = 20): string {
    const db = this.db.getDb()
    const rows = db.prepare(
      `SELECT m.turn_id, m.kind, m.content, t.created_at
       FROM butler_messages m
       JOIN (
         SELECT id, created_at FROM butler_turns
         WHERE thread_id = ? AND state IN ('settled', 'monitoring', 'cancelled', 'failed')
         ORDER BY created_at DESC LIMIT ? OFFSET ?
       ) t ON t.id = m.turn_id
       WHERE m.kind IN ('user', 'answer', 'delivery')
       ORDER BY t.created_at ASC, m.seq ASC`
    ).all(BUTLER_THREAD_ID, Math.max(1, Math.min(100, limit)), Math.max(0, recentTurns)) as any[]
    const turns = new Map<string, { user: string; answer: string; delivery: string; at: number }>()
    for (const row of rows) {
      const entry = turns.get(row.turn_id) || { user: '', answer: '', delivery: '', at: Number(row.created_at) || 0 }
      const content = String(row.content || '').replace(/\s+/g, ' ').trim()
      if (row.kind === 'user') entry.user = content
      else if (row.kind === 'answer') entry.answer = content
      else if (row.kind === 'delivery') entry.delivery = content
      turns.set(row.turn_id, entry)
    }
    const lines = Array.from(turns.values())
      .filter(turn => turn.user)
      .map(turn => {
        const date = new Date(turn.at * 1000)
        const pad = (n: number) => String(n).padStart(2, '0')
        const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
        const tail = turn.delivery || turn.answer
        return `- ${stamp} 用户：${turn.user.slice(0, 160)}${tail ? `；结果：${tail.slice(0, 220)}` : ''}`
      })
    const digest = lines.join('\n')
    return digest.length > 1800 ? `…${digest.slice(-1800)}` : digest
  }

  // ==================== 任务单 ====================

  createJob(params: {
    originTurnId: string
    originMessageId: string
    title: string
    request: string
  }): ButlerJob {
    const id = `job_${randomUUID()}`
    const now = nowSec()
    this.db.getDb().prepare(
      `INSERT INTO butler_jobs (id, thread_id, origin_turn_id, origin_message_id, title, request, status, stage,
         result_summary, deliverables_json, delivered, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'running', '', '', '[]', 0, ?, ?)`
    ).run(id, BUTLER_THREAD_ID, params.originTurnId, params.originMessageId, params.title, params.request, now, now)
    return this.getJob(id)!
  }

  getJob(jobId: string): ButlerJob | null {
    const row = this.db.getDb().prepare('SELECT * FROM butler_jobs WHERE id = ?').get(jobId) as any
    return row ? this.enrichJob(rowToJob(row)) : null
  }

  listJobs(limit = 40): ButlerJob[] {
    const rows = this.db.getDb().prepare(
      'SELECT * FROM butler_jobs WHERE thread_id = ? ORDER BY created_at DESC LIMIT ?'
    ).all(BUTLER_THREAD_ID, Math.max(1, Math.min(200, limit))) as any[]
    return rows.map(row => this.enrichJob(rowToJob(row)))
  }

  private enrichJob(job: ButlerJob): ButlerJob {
    const runs = this.listJobRuns(job.id)
    return {
      ...job,
      executors: runs.map(run => ({
        employeeId: run.employeeId,
        employeeName: run.employeeName,
        status: run.status,
      })),
    }
  }

  listJobsByTurn(turnId: string): ButlerJob[] {
    const rows = this.db.getDb().prepare(
      'SELECT * FROM butler_jobs WHERE thread_id = ? AND origin_turn_id = ? ORDER BY created_at ASC'
    ).all(BUTLER_THREAD_ID, turnId) as any[]
    return rows.map(rowToJob)
  }

  /** 读取指定轮次的用户消息文本（构建并行上下文用） */
  getUserMessageText(messageId: string): string {
    const row = this.db.getDb().prepare('SELECT content FROM butler_messages WHERE id = ?').get(messageId) as { content?: string } | undefined
    return row?.content || ''
  }

  listJobRuns(jobId: string): ButlerJobRun[] {
    const rows = this.db.getDb().prepare(
      'SELECT * FROM butler_job_runs WHERE job_id = ? ORDER BY rowid ASC'
    ).all(jobId) as any[]
    return rows.map(rowToJobRun)
  }

  updateJob(jobId: string, patch: Partial<{
    status: ButlerJob['status']
    stage: string
    resultSummary: string
    deliverables: any[]
    delivered: boolean
    completedAt: number | null
    cancelledByTurnId: string
  }>): ButlerJob | null {
    const fields: string[] = []
    const values: any[] = []
    if (patch.status !== undefined) { fields.push('status = ?'); values.push(patch.status) }
    if (patch.stage !== undefined) { fields.push('stage = ?'); values.push(patch.stage) }
    if (patch.resultSummary !== undefined) { fields.push('result_summary = ?'); values.push(patch.resultSummary) }
    if (patch.deliverables !== undefined) { fields.push('deliverables_json = ?'); values.push(JSON.stringify(patch.deliverables)) }
    if (patch.delivered !== undefined) { fields.push('delivered = ?'); values.push(patch.delivered ? 1 : 0) }
    if (patch.completedAt !== undefined) { fields.push('completed_at = ?'); values.push(patch.completedAt) }
    if (patch.cancelledByTurnId !== undefined) { fields.push('cancelled_by_turn_id = ?'); values.push(patch.cancelledByTurnId) }
    if (fields.length > 0) {
      fields.push('updated_at = ?'); values.push(nowSec())
      values.push(jobId)
      this.db.getDb().prepare(`UPDATE butler_jobs SET ${fields.join(', ')} WHERE id = ?`).run(...values)
    }
    return this.getJob(jobId)
  }

  createJobRun(params: {
    jobId: string
    runId: string
    employeeId: string
    employeeName: string
  }): ButlerJobRun {
    const id = `jobrun_${randomUUID()}`
    this.db.getDb().prepare(
      `INSERT INTO butler_job_runs (id, job_id, run_id, employee_id, employee_name, status, partial_text, summary, error, files_json, started_at, ended_at)
       VALUES (?, ?, ?, ?, ?, 'queued', '', '', '', '[]', ?, NULL)`
    ).run(id, params.jobId, params.runId, params.employeeId, params.employeeName, nowSec())
    return this.listJobRuns(params.jobId).find(run => run.id === id)!
  }

  updateJobRun(jobId: string, runId: string, patch: Partial<{
    status: string
    partial: string
    summary: string
    error: string
    files: any[]
    startedAt: number | null
    endedAt: number | null
  }>): void {
    const fields: string[] = []
    const values: any[] = []
    if (patch.status !== undefined) { fields.push('status = ?'); values.push(patch.status) }
    if (patch.partial !== undefined) { fields.push('partial_text = ?'); values.push(patch.partial) }
    if (patch.summary !== undefined) { fields.push('summary = ?'); values.push(patch.summary) }
    if (patch.error !== undefined) { fields.push('error = ?'); values.push(patch.error) }
    if (patch.files !== undefined) { fields.push('files_json = ?'); values.push(JSON.stringify(patch.files)) }
    if (patch.startedAt !== undefined) { fields.push('started_at = ?'); values.push(patch.startedAt) }
    if (patch.endedAt !== undefined) { fields.push('ended_at = ?'); values.push(patch.endedAt) }
    if (fields.length === 0) return
    values.push(jobId, runId)
    this.db.getDb().prepare(`UPDATE butler_job_runs SET ${fields.join(', ')} WHERE job_id = ? AND run_id = ?`).run(...values)
  }

  markUndeliveredJobsForResume(): ButlerJob[] {
    const rows = this.db.getDb().prepare(
      'SELECT * FROM butler_jobs WHERE delivered = 0 ORDER BY created_at ASC'
    ).all() as any[]
    return rows.map(rowToJob)
  }

  // ==================== 记忆 ====================

  upsertMemory(params: { key: string; topic?: string; content: string }): void {
    const now = nowSec()
    const existing = this.db.getDb().prepare('SELECT id FROM butler_memories WHERE key = ?')
      .get(params.key) as { id?: string } | undefined
    if (existing?.id) {
      this.db.getDb().prepare(
        'UPDATE butler_memories SET topic = ?, content = ?, updated_at = ? WHERE id = ?'
      ).run(params.topic || '', params.content, now, existing.id)
      return
    }
    this.db.getDb().prepare(
      'INSERT INTO butler_memories (id, key, topic, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(`mem_${randomUUID()}`, params.key, params.topic || '', params.content, now, now)
  }

  listMemories(limit = 50): Array<{ key: string; topic: string; content: string; updatedAt: number }> {
    const rows = this.db.getDb().prepare(
      'SELECT key, topic, content, updated_at FROM butler_memories ORDER BY updated_at DESC LIMIT ?'
    ).all(Math.max(1, Math.min(200, limit))) as any[]
    return rows.map(row => ({
      key: row.key,
      topic: row.topic || '',
      content: row.content || '',
      updatedAt: Number(row.updated_at) || 0,
    }))
  }
}

export default ButlerStoreService
