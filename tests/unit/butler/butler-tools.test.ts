import { describe, expect, it, vi } from 'vitest'
import { createButlerTools, isAllowedButlerPath, type ButlerToolDeps } from '../../../electron/main/services/butler/butler.tools'
import { BUTLER_SYSTEM_PROMPT } from '../../../electron/main/services/butler/butler.prompt'
import type { ButlerJob } from '../../../electron/shared/channels/butler'

function makeJob(overrides: Partial<ButlerJob> = {}): ButlerJob {
  return {
    id: 'job_1',
    threadId: 'butler:main',
    originTurnId: 'turn_1',
    originMessageId: 'bmsg_1',
    title: '整理周报',
    request: '帮我整理周报',
    status: 'running',
    stage: '文档助手 正在执行',
    resultSummary: '',
    deliverables: [],
    executors: [{ employeeId: 'e1', employeeName: '文档助手', status: 'running' }],
    delivered: false,
    createdAt: 1,
    updatedAt: 1,
    completedAt: null,
    ...overrides,
  }
}

function makeDeps(overrides: Partial<ButlerToolDeps> = {}): ButlerToolDeps {
  const jobs: ButlerJob[] = []
  const memories = new Map<string, { key: string; topic: string; content: string }>()
  const store = {
    getJob: (id: string) => jobs.find(job => job.id === id) || null,
    listMemories: () => Array.from(memories.values()),
    upsertMemory: (params: { key: string; topic?: string; content: string }) => {
      memories.set(params.key, { key: params.key, topic: params.topic || '', content: params.content })
    },
  } as any
  const jobService = {
    listJobs: () => jobs.slice(),
    getJob: (id: string) => jobs.find(job => job.id === id) || null,
    getJobRuns: () => [],
    cancelJob: vi.fn((id: string) => {
      const job = jobs.find(item => item.id === id)
      return job ? { ...job, status: 'cancelled' as const } : null
    }),
    formatJobDetail: vi.fn((id: string) => `详情:${id}`),
    dispatch: vi.fn((params: any) => {
      const job = makeJob({ id: `job_${jobs.length + 1}`, title: params.title, request: params.request })
      jobs.push(job)
      return { job, runs: [{ runId: 'run_1', employeeId: 'e1', employeeName: '文档助手' }], failures: [] }
    }),
  } as any
  const directory = {
    listEnabled: () => [
      { id: 'e1', name: '文档助手', source: 'user', description: '文档写作', rules: '', tools: ['docx'], skills: [], capabilities: ['docx'], enabled: true },
      { id: 'e2', name: '资料搜索助手', source: 'builtin', description: '网络搜索与天气查询', rules: '', tools: ['web_search'], skills: [], capabilities: ['web'], enabled: true },
    ],
    formatDirectoryBlock: () => '<employee_directory></employee_directory>',
    formatSearchResult: (query: string) => `搜索结果:${query}`,
    search: () => [],
  } as any
  const history = {
    search: vi.fn(() => ({ success: true, output: '历史结果', entries: [], total: 0 })),
    detail: vi.fn(() => ({ success: true, output: '历史详情' })),
  } as any
  const memory = {
    search: vi.fn((query: string) => ({ success: true, output: `记忆:${query}` })),
    write: vi.fn((params: { key: string; topic?: string; content: string }) => {
      memories.set(params.key, { key: params.key, topic: params.topic || '', content: params.content })
      return { key: params.key, topic: params.topic || '', content: params.content }
    }),
  } as any
  return {
    turnId: 'turn_1',
    userMessageId: 'bmsg_1',
    store,
    jobService,
    directory,
    history,
    memory,
    emitUiCommand: vi.fn(() => true),
    emitJobCard: vi.fn(),
    onJobsCreated: vi.fn(),
    resolveModel: () => ({ providerId: 'p1', modelId: 'm1' }),
    ...overrides,
  }
}

const tool = (deps: ButlerToolDeps, id: string) => {
  const found = createButlerTools(deps).find(item => item.id === id)
  if (!found) throw new Error(`tool ${id} not found`)
  return found
}

describe('butler / 工具契约', () => {
  it('管家工具 id 唯一且齐全', () => {
    const ids = createButlerTools(makeDeps()).map(item => item.id)
    expect(ids).toEqual([
      'butler_task_create',
      'butler_task_list',
      'butler_task_inspect',
      'butler_task_cancel',
      'butler_task_followup',
      'butler_employee_search',
      'butler_history_search',
      'butler_history_detail',
      'butler_app_control',
      'butler_memory_search',
      'butler_memory_write',
    ])
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('界面操作路径白名单', () => {
    expect(isAllowedButlerPath('/tasks')).toBe(true)
    expect(isAllowedButlerPath('/plugin/notes')).toBe(true)
    expect(isAllowedButlerPath('/tasks-evil')).toBe(false)
    expect(isAllowedButlerPath('https://example.com')).toBe(false)
    expect(isAllowedButlerPath('/unknown')).toBe(false)
  })
})

describe('butler / 任务工具', () => {
  it('创建任务后回执任务卡并标记本轮的 job', async () => {
    const deps = makeDeps()
    const result: any = await tool(deps, 'butler_task_create').handler!({
      title: '整理周报',
      request: '帮我整理周报',
      tasks: [{ employee_name: '文档助手', instruction: '整理市场部周报' }],
    }, {} as any)
    expect(result.success).toBe(true)
    expect(result.jobId).toBe('job_1')
    expect(deps.jobService.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      title: '整理周报',
      tasks: [expect.objectContaining({ employee_name: '文档助手' })],
      model: { providerId: 'p1', modelId: 'm1' },
    }))
    expect(deps.emitJobCard).toHaveBeenCalledWith(expect.objectContaining({ id: 'job_1' }))
    expect(deps.onJobsCreated).toHaveBeenCalledWith(['job_1'])
  })

  it('未指定执行者时按任务内容自动匹配员工', async () => {
    const deps = makeDeps()
    deps.directory.search = vi.fn(() => [{
      profile: { id: 'builtin:knowledge-base', name: '资料搜索助手', enabled: true },
      score: 20,
    }])
    const result: any = await tool(deps, 'butler_task_create').handler!({
      title: '查天气',
      tasks: [{ instruction: '查询明天北京天气' }],
    }, {} as any)
    expect(result.success).toBe(true)
    expect(deps.directory.search).toHaveBeenCalled()
    expect(deps.jobService.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      tasks: [expect.objectContaining({ employee_id: 'builtin:knowledge-base' })],
    }))
  })

  it('缺少标题或执行任务时失败', async () => {
    const deps = makeDeps()
    expect((await tool(deps, 'butler_task_create').handler!({ title: '', tasks: [] }, {} as any) as any).success).toBe(false)
    expect((await tool(deps, 'butler_task_create').handler!({ title: '周报', tasks: [{ instruction: ' ' }] }, {} as any) as any).success).toBe(false)
  })

  it('未指定 job_id 时优先使用引用任务', async () => {
    const job = makeJob()
    const deps = makeDeps({ quotedJobId: job.id })
    deps.store.getJob = (id: string) => (id === job.id ? job : null)
    deps.jobService.cancelJob = vi.fn(() => ({ ...job, status: 'cancelled' }))
    const result: any = await tool(deps, 'butler_task_cancel').handler!({}, {} as any)
    expect(result.success).toBe(true)
    expect(deps.jobService.cancelJob).toHaveBeenCalledWith('job_1', 'turn_1')
  })

  it('多个运行中任务且无引用时要求指定', async () => {
    const deps = makeDeps()
    const runningA = makeJob({ id: 'job_a', title: 'A' })
    const runningB = makeJob({ id: 'job_b', title: 'B' })
    deps.jobService.listJobs = () => [runningA, runningB]
    deps.store.getJob = (id: string) => [runningA, runningB].find(job => job.id === id) || null
    const result: any = await tool(deps, 'butler_task_cancel').handler!({}, {} as any)
    expect(result.success).toBe(false)
    expect(result.error).toContain('多个任务')
  })

  it('停止任务返回中间结果详情', async () => {
    const job = makeJob()
    const deps = makeDeps({ quotedJobId: job.id })
    deps.store.getJob = (id: string) => (id === job.id ? job : null)
    deps.jobService.cancelJob = vi.fn(() => ({ ...job, status: 'cancelled' }))
    const result: any = await tool(deps, 'butler_task_cancel').handler!({}, {} as any)
    expect(result.output).toContain('详情:job_1')
    expect(result.job.status).toBe('cancelled')
  })

  it('查看任务未指定时返回候选错误', async () => {
    const deps = makeDeps()
    const result: any = await tool(deps, 'butler_task_inspect').handler!({}, {} as any)
    expect(result.success).toBe(false)
    expect(result.error).toContain('请指定任务')
  })
})

describe('butler / 应用操作与记忆', () => {
  it('合法导航下发界面操作', async () => {
    const deps = makeDeps()
    const result: any = await tool(deps, 'butler_app_control').handler!({ action: 'navigate', path: '/kms' }, {} as any)
    expect(result.success).toBe(true)
    expect(deps.emitUiCommand).toHaveBeenCalledWith({ kind: 'navigate', path: '/kms' })
  })

  it('非法路径不下发', async () => {
    const deps = makeDeps()
    const result: any = await tool(deps, 'butler_app_control').handler!({ action: 'navigate', path: '/evil' }, {} as any)
    expect(result.success).toBe(false)
    expect(deps.emitUiCommand).not.toHaveBeenCalled()
  })

  it('记忆写入后可检索', async () => {
    const deps = makeDeps()
    const write: any = await tool(deps, 'butler_memory_write').handler!({ key: 'routing:contract', topic: '路由', content: '合同交给法务助手' }, {} as any)
    expect(write.success).toBe(true)
    expect(deps.memory.write).toHaveBeenCalledWith({ key: 'routing:contract', topic: '路由', content: '合同交给法务助手' })
    const search: any = await tool(deps, 'butler_memory_search').handler!({ query: '合同' }, {} as any)
    expect(search.success).toBe(true)
    expect(deps.memory.search).toHaveBeenCalledWith('合同', 12)
  })

  it('员工搜索与历史检索直接委托给对应服务', async () => {
    const deps = makeDeps()
    const employee: any = await tool(deps, 'butler_employee_search').handler!({ query: '天气' }, {} as any)
    expect(employee.output).toContain('搜索结果:天气')

    const history: any = await tool(deps, 'butler_history_search').handler!({ query: '周报', kind: 'all' }, {} as any)
    expect(history.success).toBe(true)
    expect(deps.history.search).toHaveBeenCalledWith({ query: '周报', kind: 'all' })

    const detail: any = await tool(deps, 'butler_history_detail').handler!({ kind: 'task', id: 'conv-1' }, {} as any)
    expect(detail.output).toBe('历史详情')
    expect(deps.history.detail).toHaveBeenCalledWith({ kind: 'task', id: 'conv-1', max_chars: undefined, cursor: undefined })
  })
})

describe('butler / 系统提示词', () => {
  it('声明独立管家定位、并行消息、员工目录与历史检索规则', () => {
    expect(BUTLER_SYSTEM_PROMPT).toContain('NOT a digital employee')
    expect(BUTLER_SYSTEM_PROMPT).toContain('may arrive while you are still answering another turn')
    expect(BUTLER_SYSTEM_PROMPT).toContain('<quoted_context>')
    expect(BUTLER_SYSTEM_PROMPT).toContain('butler_task_cancel')
    expect(BUTLER_SYSTEM_PROMPT).toContain('butler_employee_search')
    expect(BUTLER_SYSTEM_PROMPT).toContain('butler_history_search')
    expect(BUTLER_SYSTEM_PROMPT).toContain('Never say "no records"')
    expect(BUTLER_SYSTEM_PROMPT).toContain('Never dump raw tool logs')
  })
})
