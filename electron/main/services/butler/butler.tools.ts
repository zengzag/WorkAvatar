import type { ToolDefinition } from '../agent/tools/types'
import type ButlerStoreService from './butler-store.service'
import type ButlerJobService from './butler-job.service'
import type ButlerDirectoryService from './butler-directory.service'
import type ButlerHistoryService from './butler-history.service'
import type ButlerMemoryService from './butler-memory.service'
import type { ButlerDispatchTask } from './butler-job.service'
import type { ButlerJob, ButlerUiCommand } from '../../../shared/channels/butler'

const ALLOWED_PATH_PREFIXES = ['/tasks', '/employees', '/kms', '/settings', '/oneavatar', '/plugin']

export function isAllowedButlerPath(value: string): boolean {
  if (!value.startsWith('/')) return false
  return ALLOWED_PATH_PREFIXES.some(prefix => value === prefix || value.startsWith(`${prefix}/`) || value.startsWith(`${prefix}?`))
}

const SETTINGS_TABS = new Set([
  'general', 'appearance', 'models', 'default-model', 'kms', 'plugins', 'secretary', 'storage', 'about', 'nav', 'internet-search',
])

export interface ButlerToolDeps {
  turnId: string
  userMessageId: string
  /** 本轮引用消息关联的任务 id（优先作为任务操作默认目标） */
  quotedJobId?: string
  store: ButlerStoreService
  jobService: ButlerJobService
  directory: ButlerDirectoryService
  history: ButlerHistoryService
  memory: ButlerMemoryService
  emitUiCommand: (command: ButlerUiCommand) => boolean
  /** 任务创建后追加任务卡消息（并广播） */
  emitJobCard: (job: ButlerJob) => void
  /** 本轮创建的任务 id（用于轮次 monitoring 状态） */
  onJobsCreated: (jobIds: string[]) => void
  resolveModel: () => { providerId: string; modelId?: string } | undefined
}

function formatJobLine(job: ButlerJob): string {
  return `- [${job.id}] ${job.title} — ${job.status}；${job.stage || '执行中'}`
}

/**
 * 管家原生工具：员工路由 / 任务创建与查询 / 停止 / 修订 / 历史检索 / 应用操作 / 记忆。
 * 工具以轮次闭包注入上下文，不依赖员工工具配置。
 */
export function createButlerTools(deps: ButlerToolDeps): ToolDefinition[] {
  const { store, jobService, directory, history, memory } = deps

  const resolveJobId = (explicit?: string): { jobId?: string; error?: string } => {
    const requested = String(explicit || '').trim()
    if (requested) {
      return store.getJob(requested) ? { jobId: requested } : { error: `未找到任务: ${requested}` }
    }
    if (deps.quotedJobId && store.getJob(deps.quotedJobId)) {
      return { jobId: deps.quotedJobId }
    }
    const running = jobService.listJobs(20).filter(job => job.status === 'running')
    if (running.length === 1) return { jobId: running[0].id }
    if (running.length > 1) {
      return {
        error: `有多个任务正在执行，请指定任务：\n${running.map(formatJobLine).join('\n')}`,
      }
    }
    return { error: '当前没有正在执行的任务，请指定任务 id' }
  }

  const createTaskTool: ToolDefinition = {
    id: 'butler_task_create',
    name: 'butler_task_create',
    title: '创建任务',
    description: `Create a job and dispatch its executors in the BACKGROUND. Returns immediately with job ids.

One job = one user intent. For independent requests, create separate jobs so they run in parallel. Each task names an enabled employee from <employee_directory> (employee_id preferred) and carries a self-contained instruction: goal, inputs, constraints, expected deliverable and format, and the language to write in. When the right executor is not obvious, call butler_employee_search first. Never invent employee ids or names. Never wait for the executors in this turn.`,
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short job title in the user language' },
        request: { type: 'string', description: 'The user original request, verbatim or lightly compressed' },
        tasks: {
          type: 'array',
          description: 'Executors to run in parallel (1-6)',
          items: {
            type: 'object',
            properties: {
              employee_id: { type: 'string', description: 'Existing employee id from <employee_directory> or butler_employee_search (preferred)' },
              employee_name: { type: 'string', description: 'Employee name when the id is unknown; the server resolves exact/fuzzy names' },
              instruction: { type: 'string', description: 'Self-contained instruction for this executor' },
              task_items: { type: 'array', items: { type: 'string' }, description: 'Optional checklist' },
            },
            required: ['instruction'],
          },
        },
      },
      required: ['title', 'tasks'],
    },
    handler: async (args: any) => {
      const title = String(args?.title || '').trim()
      const tasks: ButlerDispatchTask[] = (Array.isArray(args?.tasks) ? args.tasks : [])
        .filter((task: any) => task && typeof task.instruction === 'string' && task.instruction.trim())
        .map((task: any) => ({
          employee_id: task.employee_id ? String(task.employee_id) : undefined,
          employee_name: task.employee_name ? String(task.employee_name) : undefined,
          instruction: String(task.instruction).trim(),
          task_items: Array.isArray(task.task_items)
            ? task.task_items.filter((item: any) => typeof item === 'string')
            : [],
        }))
      if (!title || tasks.length === 0) {
        return { success: false, error: '创建任务需要 title 和至少一个 task' }
      }
      if (tasks.length > 6) {
        return { success: false, error: '单个任务最多 6 位执行者' }
      }
      // 执行者缺失时按任务内容自动选最匹配的员工，避免模型漏填导致整单派发失败
      for (const task of tasks) {
        if (task.employee_id || task.employee_name) continue
        const best = directory.search(`${title} ${task.instruction}`, 1)[0]
        if (best) task.employee_id = best.profile.id
      }
      try {
        const result = jobService.dispatch({
          turnId: deps.turnId,
          originMessageId: deps.userMessageId,
          title,
          request: args?.request ? String(args.request) : '',
          tasks,
          model: deps.resolveModel(),
        })
        deps.emitJobCard(result.job)
        deps.onJobsCreated([result.job.id])
        const lines = [`已创建任务「${result.job.title}」（${result.job.id}），后台派发 ${result.runs.length} 位执行者。`]
        for (const run of result.runs) lines.push(`- ${run.employeeName}`)
        if (result.failures.length > 0) {
          lines.push('未派发成功：')
          for (const failure of result.failures) lines.push(`- ${failure.employee}: ${failure.error}`)
          const available = directory.listEnabled().slice(0, 8).map(profile => `${profile.name}(${profile.id})`)
          if (available.length > 0) lines.push(`可用执行者：${available.join('、')}`)
          lines.push('如有失败，请立即用 butler_employee_search 确认执行者，再用正确 id 重新创建，不要让用户重复说明。')
        }
        lines.push('任务在后台执行。现在直接告诉用户已安排，不要等待，也不要罗列执行过程。')
        return {
          success: true,
          jobId: result.job.id,
          jobIds: [result.job.id],
          runs: result.runs,
          failures: result.failures,
          output: lines.join('\n'),
        }
      } catch (error: any) {
        return { success: false, error: `创建任务失败: ${error?.message || String(error)}` }
      }
    },
    source: 'builtin',
    permission: 'safe',
    noRetry: true,
  }

  const listTaskTool: ToolDefinition = {
    id: 'butler_task_list',
    name: 'butler_task_list',
    title: '任务列表',
    description: 'List jobs on the butler task board with status and executors. Use it when the user asks what is running or refers to earlier butler-dispatched work. For all digital-employee history use butler_history_search.',
    parameters: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['all', 'running', 'completed', 'failed', 'cancelled'], description: 'Filter by status' },
        limit: { type: 'number', description: 'Max jobs (default 20)' },
      },
      required: [],
    },
    handler: async (args: any) => {
      const status = String(args?.status || 'all')
      const limit = typeof args?.limit === 'number' ? args.limit : 20
      const jobs = jobService.listJobs(limit).filter(job => status === 'all' || job.status === status)
      const hint = '（这里只包含管家派发的任务。数字员工的历史任务请用 butler_history_search 检索。）'
      if (jobs.length === 0) return { success: true, output: `任务看板为空。${hint}`, jobs: [] }
      return { success: true, output: `${jobs.map(formatJobLine).join('\n')}\n\n${hint}`, jobs }
    },
    source: 'builtin',
    permission: 'safe',
  }

  const inspectTaskTool: ToolDefinition = {
    id: 'butler_task_inspect',
    name: 'butler_task_inspect',
    title: '查看任务',
    description: 'Read a job status, its executors, the current partial result and deliverables. Use it for progress questions or before answering about a finished job.',
    parameters: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Job id; defaults to the quoted job or the only running job' },
      },
      required: [],
    },
    handler: async (args: any) => {
      const resolved = resolveJobId(args?.job_id)
      if (resolved.error) return { success: false, error: resolved.error }
      const detail = jobService.formatJobDetail(resolved.jobId!)
      return { success: true, output: detail, job: jobService.getJob(resolved.jobId!) }
    },
    source: 'builtin',
    permission: 'safe',
  }

  const cancelTaskTool: ToolDefinition = {
    id: 'butler_task_cancel',
    name: 'butler_task_cancel',
    title: '停止任务',
    description: 'Stop a job and immediately return its partial results. Use it when the user no longer wants the work or asks for what has been produced so far.',
    parameters: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Job id; defaults to the quoted job or the only running job' },
        reason: { type: 'string', description: 'Optional reason for stopping' },
      },
      required: [],
    },
    handler: async (args: any) => {
      const resolved = resolveJobId(args?.job_id)
      if (resolved.error) return { success: false, error: resolved.error }
      const job = jobService.cancelJob(resolved.jobId!, deps.turnId)
      if (!job) return { success: false, error: '任务停止失败' }
      return {
        success: true,
        output: `已停止任务「${job.title}」。以下是停止时拿到的中间结果：\n\n${jobService.formatJobDetail(job.id)}`,
        job,
      }
    },
    source: 'builtin',
    permission: 'safe',
    noRetry: true,
  }

  const followupTaskTool: ToolDefinition = {
    id: 'butler_task_followup',
    name: 'butler_task_followup',
    title: '修订任务',
    description: 'Create a revision job for the same executor after the user asks to change something. It carries the original request plus the new instruction.',
    parameters: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Original job id; defaults to the quoted job' },
        employee_id: { type: 'string', description: 'Executor to revise when the original job had several executors' },
        instruction: { type: 'string', description: 'The concrete revision the executor must apply' },
        title: { type: 'string', description: 'Optional title for the revision job' },
      },
      required: ['instruction'],
    },
    handler: async (args: any) => {
      const resolved = resolveJobId(args?.job_id)
      if (resolved.error) return { success: false, error: resolved.error }
      const original = jobService.getJob(resolved.jobId!)
      if (!original) return { success: false, error: '原任务不存在' }
      const runs = jobService.getJobRuns(original.id).filter(run => run.employeeId)
      if (runs.length === 0) return { success: false, error: '原任务没有可用的执行者' }
      const requestedEmployee = String(args?.employee_id || '').trim()
      const executor = requestedEmployee ? runs.find(run => run.employeeId === requestedEmployee) : runs[0]
      if (!executor) return { success: false, error: `原任务没有执行者 ${requestedEmployee}` }
      if (!requestedEmployee && runs.length > 1) {
        return {
          success: false,
          error: `原任务有多个执行者，请指定 employee_id 后再修订：${runs.map(run => `${run.employeeId}(${run.employeeName})`).join(', ')}`,
        }
      }
      const instruction = [
        `这是在原任务「${original.title}」基础上的修订。`,
        original.request ? `原诉求：${original.request}` : '',
        `修订要求：${String(args.instruction || '').trim()}`,
        '请在原结果基础上调整，并交付最终版本。',
      ].filter(Boolean).join('\n')
      try {
        const result = jobService.dispatch({
          turnId: deps.turnId,
          originMessageId: deps.userMessageId,
          title: String(args?.title || `${original.title}（修订）`),
          request: original.request,
          tasks: [{ employee_id: executor.employeeId, instruction }],
          model: deps.resolveModel(),
        })
        deps.emitJobCard(result.job)
        deps.onJobsCreated([result.job.id])
        return {
          success: true,
          output: `已为「${original.title}」创建修订任务（${result.job.id}），执行者：${result.runs[0]?.employeeName || executor.employeeName}。`,
          jobId: result.job.id,
          jobIds: [result.job.id],
        }
      } catch (error: any) {
        return { success: false, error: `创建修订任务失败: ${error?.message || String(error)}` }
      }
    },
    source: 'builtin',
    permission: 'safe',
    noRetry: true,
  }

  const employeeSearchTool: ToolDefinition = {
    id: 'butler_employee_search',
    name: 'butler_employee_search',
    title: '查找执行者',
    description: `Find enabled digital employees by capability. Use it before dispatching when the right executor is not obvious from <employee_directory>, for example a weather/news lookup, calendar work, document writing, or a plugin-specific capability.

It scores name, description, rules, enabled tools, and skills, then returns exact employee ids and capabilities. Never invent an executor; only dispatch ids returned here or listed in the directory.`,
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Capability words, e.g. "天气 实时 信息 查询" or "合同 条款 审阅"' },
        limit: { type: 'number', description: 'Max results (1-10, default 5)' },
      },
      required: ['query'],
    },
    handler: async (args: any) => {
      const query = String(args?.query || '').trim()
      const limit = typeof args?.limit === 'number' ? args.limit : 5
      if (!query) {
        return { success: true, output: directory.formatDirectoryBlock() }
      }
      return { success: true, output: directory.formatSearchResult(query, limit) }
    },
    source: 'builtin',
    permission: 'safe',
  }

  const historySearchTool: ToolDefinition = {
    id: 'butler_history_search',
    name: 'butler_history_search',
    title: '检索历史任务',
    description: `Search ALL recorded work: digital-employee task conversations, delegated sub-agent runs, and butler jobs. Use it whenever the user asks what was done before, refers to an earlier task, or asks for a past result.

Never claim there are no historical records before calling this tool. Keep query short (topic keywords). Set kind=all unless the user explicitly narrows it. Results include ids; call butler_history_detail for the full text.`,
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Topic keywords; empty lists the most recent records' },
        kind: { type: 'string', enum: ['all', 'task', 'run', 'job'], description: 'Record type (default all)' },
        employee_id: { type: 'string', description: 'Only records from this employee id' },
        employee_name: { type: 'string', description: 'Only records from employees whose name matches' },
        start_time: { type: 'string', description: 'Inclusive start time: Unix seconds, date like 2026-11-01, or relative like 今天/昨天/上周/最近7天/last week' },
        end_time: { type: 'string', description: 'Inclusive end time (same formats as start_time)' },
        limit: { type: 'number', description: 'Max records (1-30, default 10)' },
        offset: { type: 'number', description: 'Pagination offset (default 0)' },
      },
      required: [],
    },
    handler: async (args: any) => {
      const result = history.search(args || {})
      return {
        success: result.success,
        output: result.output,
        entries: result.entries,
        total: result.total,
        error: result.error,
      }
    },
    source: 'builtin',
    permission: 'safe',
  }

  const historyDetailTool: ToolDefinition = {
    id: 'butler_history_detail',
    name: 'butler_history_detail',
    title: '读取历史任务详情',
    description: `Read one historical record in full. kind=task reads a conversation (user/assistant text only, thinking and tool calls stripped); kind=run reads a sub-agent run; kind=job reads a butler job. Use max_chars + nextCursor for long content.`,
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['task', 'run', 'job'], description: 'Record type' },
        id: { type: 'string', description: 'conversationId / runId / jobId returned by butler_history_search' },
        max_chars: { type: 'number', description: 'Max characters per call (500-30000, default 8000)' },
        cursor: { type: 'string', description: 'Continuation cursor from the previous call' },
      },
      required: ['kind', 'id'],
    },
    handler: async (args: any) => {
      const result = history.detail({
        kind: args?.kind === 'run' ? 'run' : args?.kind === 'job' ? 'job' : 'task',
        id: String(args?.id || ''),
        max_chars: typeof args?.max_chars === 'number' ? args.max_chars : undefined,
        cursor: args?.cursor ? String(args.cursor) : undefined,
      })
      return {
        success: result.success,
        output: result.output,
        nextCursor: result.nextCursor,
        hasMore: result.hasMore,
        error: result.error,
      }
    },
    source: 'builtin',
    permission: 'safe',
  }

  const appControlTool: ToolDefinition = {
    id: 'butler_app_control',
    name: 'butler_app_control',
    title: '界面操作',
    description: 'Drive the app UI for the user: navigate, open settings or a plugin page, open or create a task, open the new-employee wizard, switch theme or language, or search the knowledge library. Safe actions only; destructive operations require explicit user confirmation outside this tool.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['navigate', 'open-settings', 'open-task', 'new-task', 'new-employee', 'theme', 'language', 'search-kms', 'open-plugin'],
          description: 'Action to perform',
        },
        path: { type: 'string', description: 'navigate: target route' },
        tab: { type: 'string', description: 'open-settings: tab key' },
        conversation_id: { type: 'string', description: 'open-task: conversation id' },
        employee_id: { type: 'string', description: 'open-task / new-task: employee id' },
        plugin_id: { type: 'string', description: 'open-plugin: plugin id' },
        query: { type: 'string', description: 'search-kms: query' },
        theme: { type: 'string', enum: ['light', 'dark'] },
        language: { type: 'string', enum: ['zh-CN', 'en-US'] },
      },
      required: ['action'],
    },
    handler: async (args: any) => {
      const action = String(args?.action || '').trim()
      let command: ButlerUiCommand | null = null
      if (action === 'navigate') {
        const target = String(args?.path || '').trim()
        if (!isAllowedButlerPath(target)) return { success: false, error: `不允许的路径: ${target}` }
        command = { kind: 'navigate', path: target }
      } else if (action === 'open-settings') {
        const tab = String(args?.tab || '').trim()
        command = { kind: 'open-settings', tab: SETTINGS_TABS.has(tab) ? tab : undefined }
      } else if (action === 'open-task') {
        const conversationId = String(args?.conversation_id || '').trim()
        if (!conversationId) return { success: false, error: 'open-task 需要 conversation_id' }
        command = { kind: 'open-task', conversationId, employeeId: args?.employee_id ? String(args.employee_id) : undefined }
      } else if (action === 'new-task') {
        command = { kind: 'new-task', employeeId: args?.employee_id ? String(args.employee_id) : undefined }
      } else if (action === 'new-employee') {
        command = { kind: 'new-employee' }
      } else if (action === 'theme') {
        const theme = String(args?.theme || '')
        if (theme !== 'light' && theme !== 'dark') return { success: false, error: 'theme 只能是 light 或 dark' }
        command = { kind: 'theme', theme }
      } else if (action === 'language') {
        const language = String(args?.language || '')
        if (language !== 'zh-CN' && language !== 'en-US') return { success: false, error: 'language 只能是 zh-CN 或 en-US' }
        command = { kind: 'language', language }
      } else if (action === 'search-kms') {
        const query = String(args?.query || '').trim()
        if (!query) return { success: false, error: 'search-kms 需要 query' }
        command = { kind: 'search-kms', query }
      } else if (action === 'open-plugin') {
        const pluginId = String(args?.plugin_id || '').trim()
        if (!/^[a-zA-Z0-9_-]+$/.test(pluginId)) return { success: false, error: 'open-plugin 需要合法的 plugin_id' }
        command = { kind: 'navigate', path: `/plugin/${pluginId}` }
      } else {
        return { success: false, error: `不支持的操作: ${action}` }
      }
      if (!deps.emitUiCommand(command)) {
        return { success: false, error: '当前没有可接收界面操作的窗口，请让用户手动操作' }
      }
      return { success: true, output: `已执行界面操作: ${action}` }
    },
    source: 'builtin',
    permission: 'safe',
    noRetry: true,
  }

  const memorySearchTool: ToolDefinition = {
    id: 'butler_memory_search',
    name: 'butler_memory_search',
    title: '检索记忆',
    description: 'Search durable memory: butler preferences plus digital-employee global and personal memories. Use it before asking the user to repeat a preference, routing rule, or past conclusion. Empty query returns recent memory.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keyword; empty returns recent memory' },
        limit: { type: 'number', description: 'Max results (1-30, default 12)' },
      },
      required: [],
    },
    handler: async (args: any) => {
      const query = String(args?.query || '').trim()
      const limit = typeof args?.limit === 'number' ? args.limit : 12
      return memory.search(query, limit)
    },
    source: 'builtin',
    permission: 'safe',
  }

  const memoryWriteTool: ToolDefinition = {
    id: 'butler_memory_write',
    name: 'butler_memory_write',
    title: '写入管家记忆',
    description: 'Save a durable preference or fact stated by the user, e.g. routing preferences, delivery format, or a recurring constraint. Use a stable key so later updates overwrite the same memory.',
    parameters: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Stable key, e.g. "routing:contract" or "delivery:format"' },
        topic: { type: 'string', description: 'Short topic label' },
        content: { type: 'string', description: 'What to remember' },
      },
      required: ['key', 'content'],
    },
    handler: async (args: any) => {
      const key = String(args?.key || '').trim()
      const content = String(args?.content || '').trim()
      if (!key || !content) return { success: false, error: 'key 与 content 不能为空' }
      const saved = memory.write({ key, topic: args?.topic ? String(args.topic) : '', content })
      return { success: true, output: `已记住：${saved.key}`, memory: saved }
    },
    source: 'builtin',
    permission: 'safe',
  }

  return [
    createTaskTool,
    listTaskTool,
    inspectTaskTool,
    cancelTaskTool,
    followupTaskTool,
    employeeSearchTool,
    historySearchTool,
    historyDetailTool,
    appControlTool,
    memorySearchTool,
    memoryWriteTool,
  ]
}
