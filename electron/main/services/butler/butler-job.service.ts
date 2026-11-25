import path from 'path'
import DatabaseService from '../database.service'
import SubAgentRuntime from '../agent-runtime/runtime'
import WorkspaceManagerService from '../workspace-manager.service'
import { createLogger } from '../logger'
import ButlerStoreService from './butler-store.service'
import ButlerDirectoryService from './butler-directory.service'
import { BUTLER_THREAD_ID } from '../../../shared/channels/butler'
import type {
  ButlerBoardTask,
  ButlerJob,
  ButlerJobRun,
  ButlerJobStatus,
} from '../../../shared/channels/butler'
import type { GeneratedFileInfo } from '../../../shared/types'

const logger = createLogger('ButlerJob')

/** 运行中任务中间结果的持久化间隔 */
const PARTIAL_PERSIST_MS = 2500
/** 任务结果摘要上限 */
const MAX_RESULT_SUMMARY = 8000

export interface ButlerDispatchTask {
  employee_id?: string
  employee_name?: string
  instruction: string
  task_items?: string[]
}

export interface ButlerDispatchResult {
  job: ButlerJob
  runs: Array<{ runId: string; employeeId: string; employeeName: string }>
  failures: Array<{ employee: string; error: string }>
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000)
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function parseJson<T>(raw: string | undefined | null, fallback: T): T {
  if (!raw) return fallback
  try { return JSON.parse(raw) as T } catch { return fallback }
}

function isTerminal(status: string): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

/**
 * 管家任务单：独立于员工任务体系。
 * 一次诉求一个任务单，可包含多个执行者 run；支持并行、手动停止、中间结果与自动交付。
 */
class ButlerJobService {
  private static instance: ButlerJobService
  private store = ButlerStoreService.getInstance()
  private db = DatabaseService.getInstance()
  private subscribed = false
  private deliveryHandler: ((job: ButlerJob) => void) | null = null
  private jobEmitter: ((job: ButlerJob) => void) | null = null
  private turnSettledHandler: ((turnId: string) => void) | null = null
  private partialTimers = new Map<string, NodeJS.Timeout>()

  static getInstance(): ButlerJobService {
    if (!ButlerJobService.instance) {
      ButlerJobService.instance = new ButlerJobService()
    }
    return ButlerJobService.instance
  }

  setEmitter(emitter: (job: ButlerJob) => void): void {
    this.jobEmitter = emitter
  }

  setDeliveryHandler(handler: (job: ButlerJob) => void): void {
    this.deliveryHandler = handler
  }

  setTurnSettledHandler(handler: (turnId: string) => void): void {
    this.turnSettledHandler = handler
  }

  /** 订阅执行层结算事件（幂等），并恢复上次退出前的任务单 */
  ensureWatching(): void {
    if (this.subscribed) return
    this.subscribed = true
    SubAgentRuntime.getInstance().onRunSettled((run) => {
      if (!run.jobId) return
      this.onRunSettled(run.jobId, run.runId, {
        status: run.status,
        summary: run.summary || '',
        error: run.error,
        files: [...run.generatedFiles, ...run.autoDetectedFiles],
        endedAt: run.endedAt ?? nowSec(),
      })
    })
  }

  /** 启动恢复：同步僵尸运行、重算任务单、补交付 */
  resumePending(): void {
    this.ensureWatching()
    this.migrateLegacyTaskConversations()
    try {
      SubAgentRuntime.getInstance().recoverStaleRuns()
      for (const job of this.store.markUndeliveredJobsForResume()) {
        this.syncJobRunsFromDb(job.id)
        this.refreshJob(job.id)
      }
    } catch (err: any) {
      logger.warn('恢复管家任务单失败:', err?.message || err)
    }
  }

  dispatch(params: {
    turnId: string
    originMessageId: string
    title: string
    request: string
    tasks: ButlerDispatchTask[]
    model?: { providerId: string; modelId?: string }
  }): ButlerDispatchResult {
    this.ensureWatching()
    const title = String(params.title || '').trim()
    const tasks = (params.tasks || []).filter(task => String(task.instruction || '').trim())
    if (!title) throw new Error('任务标题不能为空')
    if (tasks.length === 0) throw new Error('至少需要一个执行任务')
    if (tasks.length > 6) throw new Error('单个任务最多 6 位执行者')

    const job = this.store.createJob({
      originTurnId: params.turnId,
      originMessageId: params.originMessageId,
      title,
      request: params.request || '',
    })
    this.emit(job)

    const runtime = SubAgentRuntime.getInstance()
    const runs: ButlerDispatchResult['runs'] = []
    const failures: ButlerDispatchResult['failures'] = []

    for (const task of tasks) {
      const target = this.resolveTarget(task)
      if (target.error) {
        failures.push({ employee: task.employee_name || task.employee_id || '未知执行者', error: target.error })
        continue
      }
      const launched = runtime.launchSubAgent({
        parentSessionId: `butler:turn:${params.turnId}`,
        // 管家不占用员工身份；parentEmployeeId 仅用于运行时链记录与自委托防护
        parentEmployeeId: 'butler:main',
        parentConversationId: BUTLER_THREAD_ID,
        targetEmployeeId: target.employeeId!,
        instruction: String(task.instruction).trim(),
        contextFiles: [],
        delegationDepth: 0,
        delegationChain: [],
        enableThinking: false,
        highPermission: false,
        runInBackground: true,
        bypassDelegationSettings: true,
        providerId: params.model?.providerId,
        modelId: params.model?.modelId,
        jobId: job.id,
        taskTitle: job.title,
      })
      if (launched.success && launched.runId) {
        for (const item of Array.isArray(task.task_items) ? task.task_items : []) {
          if (typeof item === 'string' && item.trim()) runtime.createTask(launched.runId, item)
        }
        this.store.createJobRun({
          jobId: job.id,
          runId: launched.runId,
          employeeId: target.employeeId!,
          employeeName: launched.targetEmployeeName || target.employeeName || target.employeeId!,
        })
        runs.push({
          runId: launched.runId,
          employeeId: target.employeeId!,
          employeeName: launched.targetEmployeeName || target.employeeName || target.employeeId!,
        })
      } else {
        failures.push({
          employee: target.employeeName || target.employeeId || '未知执行者',
          error: launched.error || '派发失败',
        })
      }
    }

    if (runs.length === 0) {
      const message = failures.map(f => `${f.employee}: ${f.error}`).join('；')
      this.store.updateJob(job.id, {
        status: 'failed',
        stage: '派发失败',
        resultSummary: message,
        completedAt: nowSec(),
        delivered: true,
      })
      this.emit(this.store.getJob(job.id)!)
      throw new Error(`全部执行者派发失败：${message}`)
    }

    this.startPartialTimer(job.id)
    const refreshed = this.refreshJob(job.id) || job
    return { job: refreshed, runs, failures }
  }

  /** 同步执行层状态，重算任务单，终态触发交付 */
  refreshJob(jobId: string): ButlerJob | null {
    const job = this.store.getJob(jobId)
    if (!job) return null
    const runs = this.store.listJobRuns(jobId)
    for (const run of runs) {
      if (isTerminal(run.status)) continue
      const live = SubAgentRuntime.getInstance().getRun(run.runId)
      if (live) {
        this.store.updateJobRun(jobId, run.runId, {
          status: live.status,
          partial: SubAgentRuntime.getInstance().getRunProgress(run.runId)?.partial || run.partial,
          summary: live.summary || run.summary,
          error: live.error || run.error,
          files: [...live.generatedFiles, ...live.autoDetectedFiles],
          startedAt: live.startedAt ?? run.startedAt,
          endedAt: live.endedAt ?? run.endedAt,
        })
      }
    }
    const latestRuns = this.store.listJobRuns(jobId)
    const status = this.deriveStatus(latestRuns)
    const stage = this.buildStage(status, latestRuns)
    const resultSummary = this.buildResultSummary(latestRuns)
    const deliverables = this.collectFiles(latestRuns)
    const terminal = status !== 'running'
    const completedAt = terminal ? (job.completedAt || nowSec()) : null

    const updated = this.store.updateJob(jobId, {
      status,
      stage,
      resultSummary,
      deliverables,
      completedAt,
      ...(status === 'cancelled' ? { delivered: true } : {}),
    })
    if (!updated) return null

    if (!terminal) {
      this.startPartialTimer(jobId)
      this.emit(updated)
      return updated
    }

    this.stopPartialTimer(jobId)
    this.emit(updated)

    // 终态：通知原始轮次（轮次可从 monitoring 进入 settled）
    if (updated.originTurnId) {
      try { this.turnSettledHandler?.(updated.originTurnId) } catch { /* ignore */ }
    }
    if (!updated.delivered && this.deliveryHandler) {
      try { this.deliveryHandler(updated) } catch (err: any) {
        logger.warn(`交付任务单失败 ${jobId}:`, err?.message || err)
      }
    }
    return updated
  }

  inspect(jobId: string): { job: ButlerJob; runs: ButlerJobRun[] } | null {
    this.persistPartials(jobId)
    const job = this.refreshJob(jobId)
    if (!job) return null
    return { job, runs: this.store.listJobRuns(jobId) }
  }

  /** 手动停止（保留按钮 / 对话指令共用） */
  cancelJob(jobId: string, byTurnId?: string): ButlerJob | null {
    const job = this.store.getJob(jobId)
    if (!job) return null
    const runtime = SubAgentRuntime.getInstance()
    const runs = this.store.listJobRuns(jobId)
    let cancelledInMemory = false
    for (const run of runs) {
      if (isTerminal(run.status)) continue
      cancelledInMemory = runtime.cancelRun(run.runId) || cancelledInMemory
    }
    if (!cancelledInMemory) {
      // 应用重启后内存中已无运行：直接落库为取消
      this.db.getDb().prepare(
        `UPDATE butler_job_runs SET status = 'cancelled', error = COALESCE(NULLIF(error, ''), '已停止'),
           ended_at = COALESCE(ended_at, ?) WHERE job_id = ? AND status IN ('queued', 'running')`
      ).run(nowSec(), jobId)
      this.db.getDb().prepare(
        `UPDATE sub_agent_runs SET status = 'cancelled', error = COALESCE(NULLIF(error, ''), '已停止'),
           ended_at = COALESCE(ended_at, ?) WHERE job_id = ? AND status IN ('queued', 'running')`
      ).run(nowSec(), jobId)
    }
    this.store.updateJob(jobId, { cancelledByTurnId: byTurnId || '' })
    this.refreshJob(jobId)
    return this.store.getJob(jobId)
  }

  markDelivered(jobId: string): ButlerJob | null {
    this.store.updateJob(jobId, { delivered: true })
    const job = this.store.getJob(jobId)
    if (job) this.emit(job)
    return job
  }

  listJobs(limit = 40): ButlerJob[] {
    return this.store.listJobs(limit)
  }

  getJob(jobId: string): ButlerJob | null {
    return this.store.getJob(jobId)
  }

  getJobRuns(jobId: string): ButlerJobRun[] {
    return this.store.listJobRuns(jobId)
  }

  /**
   * 任务看板：按执行会话展开任务，只返回同时存在于主窗口「任务」列表中的会话。
   * 因此看板条目与主窗口任务一一对应（主窗口删除后自动消失）。
   */
  listTasks(limit = 60): ButlerBoardTask[] {
    const rows = this.db.getDb().prepare(`
      SELECT j.id AS job_id, j.title AS job_title, j.status AS job_status, j.stage AS stage,
             j.request AS request, j.created_at AS job_created_at,
             r.run_id AS run_id, r.employee_id AS employee_id, r.employee_name AS employee_name,
             r.status AS run_status, r.summary AS run_summary, r.error AS run_error,
             r.files_json AS files_json, r.started_at AS started_at, r.ended_at AS ended_at,
             c.id AS conversation_id, c.title AS conversation_title
        FROM butler_job_runs r
        JOIN butler_jobs j ON j.id = r.job_id
        JOIN sub_agent_runs s ON s.run_id = r.run_id
        JOIN conversations c ON c.id = s.conversation_id
       WHERE (c.parent_conversation_id = '' OR c.parent_conversation_id IS NULL)
         AND (c.kind = '' OR c.kind IS NULL)
         AND c.message_count > 0
       ORDER BY COALESCE(r.started_at, j.created_at) DESC
       LIMIT ?
    `).all(Math.max(1, Math.min(200, limit))) as any[]

    // 同一会话可能有追问 run：按会话去重，保留最新一条
    const seen = new Set<string>()
    const tasks: ButlerBoardTask[] = []
    for (const row of rows) {
      const conversationId = String(row.conversation_id || '')
      if (!conversationId || seen.has(conversationId)) continue
      seen.add(conversationId)
      tasks.push({
        jobId: row.job_id,
        runId: row.run_id,
        conversationId,
        employeeId: row.employee_id || '',
        employeeName: row.employee_name || row.employee_id || '',
        title: row.job_title || row.conversation_title || '未命名任务',
        conversationTitle: row.conversation_title || '',
        status: row.run_status || 'queued',
        jobStatus: row.job_status,
        stage: row.stage || '',
        request: row.request || '',
        summary: row.run_summary || '',
        error: row.run_error || undefined,
        files: parseJson<any[]>(row.files_json, []),
        createdAt: Number(row.job_created_at) || 0,
        startedAt: row.started_at ? Number(row.started_at) : null,
        endedAt: row.ended_at ? Number(row.ended_at) : null,
      })
    }
    return tasks
  }

  /** 手动停止看板中的单个任务（仅停止该执行者，不影响同一任务单的其它任务） */
  cancelTask(jobId: string, runId: string): ButlerJob | null {
    const job = this.store.getJob(jobId)
    if (!job) return null
    const run = this.store.listJobRuns(jobId).find(item => item.runId === runId)
    if (!run || isTerminal(run.status)) return job
    const cancelled = SubAgentRuntime.getInstance().cancelRun(runId)
    if (!cancelled) {
      // 应用重启后内存中已无运行：直接落库为取消
      this.db.getDb().prepare(
        `UPDATE butler_job_runs SET status = 'cancelled', error = COALESCE(NULLIF(error, ''), '已停止'),
           ended_at = COALESCE(ended_at, ?) WHERE job_id = ? AND run_id = ? AND status IN ('queued', 'running')`
      ).run(nowSec(), jobId, runId)
      this.db.getDb().prepare(
        `UPDATE sub_agent_runs SET status = 'cancelled', error = COALESCE(NULLIF(error, ''), '已停止'),
           ended_at = COALESCE(ended_at, ?) WHERE run_id = ? AND status IN ('queued', 'running')`
      ).run(nowSec(), runId)
    }
    this.refreshJob(jobId)
    return this.store.getJob(jobId)
  }

  /** 主窗口删除任务后：把失去执行会话的运行标记为已停止，避免任务单卡在运行中 */
  syncConversationsDeleted(): void {
    try {
      const db = this.db.getDb()
      const stale = db.prepare(
        `SELECT DISTINCT job_id FROM butler_job_runs
          WHERE status IN ('queued', 'running')
            AND run_id NOT IN (SELECT run_id FROM sub_agent_runs)`
      ).all() as Array<{ job_id: string }>
      if (stale.length === 0) return
      db.prepare(
        `UPDATE butler_job_runs SET status = 'cancelled',
           error = COALESCE(NULLIF(error, ''), '任务已从主窗口删除'),
           ended_at = COALESCE(ended_at, ?)
         WHERE status IN ('queued', 'running')
           AND run_id NOT IN (SELECT run_id FROM sub_agent_runs)`
      ).run(nowSec())
      for (const { job_id } of stale) this.refreshJob(job_id)
    } catch (err: any) {
      logger.warn('同步已删除任务失败:', err?.message || err)
    }
  }

  /** 注入管家的任务看板（紧凑） */
  formatBoard(limit = 8): string {
    const jobs = this.store.listJobs(limit)
    if (jobs.length === 0) return ''
    const now = nowSec()
    return jobs.map((job) => {
      const runs = this.store.listJobRuns(job.id)
      const executors = runs.map(run => `${run.employeeName}(${run.status})`).join('、') || '未派发'
      const elapsed = Math.max(0, Math.round(((job.completedAt || now) - job.createdAt) / 60))
      const preview = job.resultSummary
        ? `；结果：${truncate(job.resultSummary.replace(/\s+/g, ' '), 160)}`
        : (job.stage ? `；阶段：${job.stage}` : '')
      return `- [${job.id}] ${job.title} — ${job.status}（${elapsed} 分钟，执行者：${executors}）${preview}`
    }).join('\n')
  }

  /** 任务详情（供工具/交付使用） */
  formatJobDetail(jobId: string): string {
    const inspected = this.inspect(jobId)
    if (!inspected) return `未找到任务单: ${jobId}`
    const { job, runs } = inspected
    const lines = [
      `任务单：${job.title}`,
      `状态：${job.status}${job.delivered ? '（已交付）' : ''}`,
      `阶段：${job.stage || '-'}`,
    ]
    if (job.request) lines.push(`用户诉求：${job.request}`)
    for (const run of runs) {
      lines.push('', `【${run.employeeName}】${run.status}`)
      if (run.error) lines.push(`错误：${run.error}`)
      const body = (run.summary || run.partial || '').trim()
      if (body) lines.push(truncate(body, 1500))
      if (run.files.length > 0) {
        lines.push('产物：')
        for (const file of run.files) lines.push(`- ${file.path}`)
      }
    }
    return lines.join('\n')
  }

  // ==================== 内部 ====================

  private onRunSettled(jobId: string, runId: string, patch: {
    status: string
    summary: string
    error?: string
    files: GeneratedFileInfo[]
    endedAt: number
  }): void {
    const live = SubAgentRuntime.getInstance().getRunProgress(runId)
    this.store.updateJobRun(jobId, runId, {
      status: patch.status,
      partial: live?.partial || '',
      summary: patch.summary,
      error: patch.error || '',
      files: patch.files,
      endedAt: patch.endedAt,
    })
    this.refreshJob(jobId)
  }

  private startPartialTimer(jobId: string): void {
    if (this.partialTimers.has(jobId)) return
    const timer = setInterval(() => {
      try {
        this.persistPartials(jobId)
        const job = this.store.getJob(jobId)
        if (!job || job.status !== 'running') {
          this.stopPartialTimer(jobId)
        }
      } catch { /* ignore */ }
    }, PARTIAL_PERSIST_MS)
    // 不阻止应用退出
    if (typeof timer.unref === 'function') timer.unref()
    this.partialTimers.set(jobId, timer)
  }

  private stopPartialTimer(jobId: string): void {
    const timer = this.partialTimers.get(jobId)
    if (timer) clearInterval(timer)
    this.partialTimers.delete(jobId)
  }

  private persistPartials(jobId: string): void {
    const runtime = SubAgentRuntime.getInstance()
    for (const run of this.store.listJobRuns(jobId)) {
      if (isTerminal(run.status)) continue
      const live = runtime.getRun(run.runId)
      const progress = runtime.getRunProgress(run.runId)
      if (!live) continue
      this.store.updateJobRun(jobId, run.runId, {
        status: live.status,
        partial: progress?.partial || run.partial,
        startedAt: live.startedAt ?? run.startedAt,
      })
    }
  }

  /** 兼容旧数据：历史管家执行会话提升为顶层任务，并补齐指令/结果消息 */
  private migrateLegacyTaskConversations(): void {
    try {
      const db = this.db.getDb()
      const rows = db.prepare(`
        SELECT DISTINCT s.conversation_id AS conversation_id, s.run_id AS run_id,
               s.inputs_json AS inputs_json, s.result_json AS result_json, s.error AS error,
               c.message_count AS message_count
          FROM sub_agent_runs s
          JOIN butler_job_runs r ON r.run_id = s.run_id
          JOIN conversations c ON c.id = s.conversation_id
         WHERE s.job_id != ''
           AND c.parent_conversation_id IS NOT NULL
           AND c.parent_conversation_id != ''
      `).all() as any[]
      if (rows.length === 0) return
      const ws = WorkspaceManagerService.getInstance()
      const now = Date.now()
      for (const row of rows) {
        const conversationId = String(row.conversation_id || '')
        if (!conversationId) continue
        db.prepare('UPDATE conversations SET parent_conversation_id = ? WHERE id = ?').run('', conversationId)
        if (Number(row.message_count) > 0) continue
        const inputs = parseJson<Record<string, any>>(row.inputs_json, {})
        const result = parseJson<Record<string, any>>(row.result_json, {})
        const instruction = String(inputs.instruction || '').trim()
        if (instruction) {
          ws.appendConversationMessage(conversationId, {
            id: `msg_${row.run_id}_user`,
            role: 'user',
            content: instruction,
            timestamp: now,
          })
        }
        ws.appendConversationMessage(conversationId, {
          id: `msg_${row.run_id}_assistant`,
          role: 'assistant',
          content: String(result.summary || '').trim() || (row.error ? `执行失败：${row.error}` : '任务已结束'),
          timestamp: now,
        })
        ws.updateConversation(conversationId, { last_message_at: Math.floor(now / 1000) })
      }
      logger.info(`已将 ${rows.length} 个历史管家任务会话提升为主窗口任务`)
    } catch (err: any) {
      logger.warn('迁移历史管家任务会话失败:', err?.message || err)
    }
  }

  private syncJobRunsFromDb(jobId: string): void {
    const runtime = SubAgentRuntime.getInstance()
    for (const run of this.store.listJobRuns(jobId)) {
      if (isTerminal(run.status)) continue
      const live = runtime.getRun(run.runId)
      if (live) continue
      const row = this.db.getDb().prepare(
        'SELECT status, error, ended_at FROM sub_agent_runs WHERE run_id = ?'
      ).get(run.runId) as { status?: string; error?: string; ended_at?: number } | undefined
      if (!row?.status) continue
      this.store.updateJobRun(jobId, run.runId, {
        status: row.status,
        error: row.error || run.error,
        endedAt: row.ended_at ?? run.endedAt,
      })
    }
  }

  private deriveStatus(runs: ButlerJobRun[]): ButlerJobStatus {
    if (runs.length === 0) return 'running'
    if (runs.some(run => run.status === 'queued' || run.status === 'running')) return 'running'
    const completed = runs.filter(run => run.status === 'completed').length
    const failed = runs.filter(run => run.status === 'failed').length
    const cancelled = runs.filter(run => run.status === 'cancelled').length
    if (completed > 0) return failed > 0 ? 'partial' : 'completed'
    if (failed > 0) return 'failed'
    if (cancelled === runs.length) return 'cancelled'
    return 'partial'
  }

  private buildStage(status: ButlerJobStatus, runs: ButlerJobRun[]): string {
    if (status !== 'running') {
      if (status === 'completed') return '已完成'
      if (status === 'partial') return '部分完成'
      if (status === 'failed') return '执行失败'
      return '已停止'
    }
    const active = runs.find(run => run.status === 'running')
    if (active) return `${active.employeeName} 正在执行`
    const queued = runs.find(run => run.status === 'queued')
    if (queued) return `${queued.employeeName} 排队中`
    return '执行中'
  }

  private buildResultSummary(runs: ButlerJobRun[]): string {
    const blocks: string[] = []
    for (const run of runs) {
      const body = (run.summary || run.partial || '').trim()
      if (!body && !run.error) continue
      const status = run.status === 'completed' ? '完成' : run.status === 'cancelled' ? '已停止' : run.status === 'failed' ? '失败' : '运行中'
      blocks.push(`【${run.employeeName} · ${status}】\n${body}${run.error ? `\n错误：${run.error}` : ''}`)
    }
    return truncate(blocks.join('\n\n'), MAX_RESULT_SUMMARY)
  }

  private collectFiles(runs: ButlerJobRun[]): GeneratedFileInfo[] {
    const seen = new Set<string>()
    const out: GeneratedFileInfo[] = []
    for (const run of runs) {
      for (const file of run.files) {
        const key = path.resolve(file.path)
        if (seen.has(key)) continue
        seen.add(key)
        out.push(file)
      }
    }
    return out
  }

  private resolveTarget(task: ButlerDispatchTask): { employeeId?: string; employeeName?: string; error?: string } {
    const resolved = ButlerDirectoryService.getInstance().resolve({
      employeeId: task.employee_id,
      employeeName: task.employee_name,
    })
    if (resolved.error || !resolved.profile) {
      return { error: resolved.error || '未找到可用执行者' }
    }
    return { employeeId: resolved.profile.id, employeeName: resolved.profile.name }
  }

  private emit(job: ButlerJob): void {
    try { this.jobEmitter?.(job) } catch { /* ignore */ }
  }
}

export default ButlerJobService
