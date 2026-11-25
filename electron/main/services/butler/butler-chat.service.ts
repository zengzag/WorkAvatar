import { randomUUID } from 'crypto'
import LLMClientService from '../llm-client.service'
import MemoryRefinementService from '../memory-refinement.service'
import { getModelConfig, parseJsonRecord, resolveContextWindowTokens, resolveToolResultTrimThresholds } from '../llm-request-builder'
import { resolveImageSupport } from '../agent/llm/provider-compat'
import { createLogger } from '../logger'
import ButlerStoreService from './butler-store.service'
import ButlerJobService from './butler-job.service'
import ButlerDeliveryService from './butler-delivery.service'
import ButlerDirectoryService from './butler-directory.service'
import ButlerHistoryService from './butler-history.service'
import ButlerMemoryService from './butler-memory.service'
import { ButlerAgent } from './butler-agent'
import { createButlerTools } from './butler.tools'
import { BUTLER_SYSTEM_PROMPT } from './butler.prompt'
import { BUTLER_THREAD_ID } from '../../../shared/channels/butler'
import type { AgentRunStreamCallbacks, Message } from '../agent/core/types'
import type { BaseAgentOptions } from '../agent/core/base-agent'
import type {
  ButlerBootstrap,
  ButlerDeleteResult,
  ButlerEvent,
  ButlerJob,
  ButlerMessage,
  ButlerQuote,
  ButlerSendParams,
  ButlerSendResult,
  ButlerTurn,
  ButlerTurnState,
  ButlerUiCommand,
} from '../../../shared/channels/butler'

const logger = createLogger('ButlerChat')

/** 同时推理的轮次上限；超出排队 */
const MAX_PARALLEL_TURNS = 3
/** 注入历史的总字符预算（超出时从最旧消息开始丢弃） */
const CONTEXT_MAX_CHARS = 12000
const MAX_ITERATIONS = 20
/** 流式增量合并间隔 */
const DELTA_FLUSH_MS = 60

interface TurnRuntime {
  turn: ButlerTurn
  userMessage: ButlerMessage
  quote?: ButlerQuote
  controller: AbortController
  assistantMessage: ButlerMessage | null
  content: string
  pendingDelta: string
  flushTimer: NodeJS.Timeout | null
  jobIds: Set<string>
  model?: { providerId: string; modelId?: string }
  error?: string
  aborted: boolean
}

function isTerminalTurn(state: ButlerTurnState): boolean {
  return state === 'settled' || state === 'cancelled' || state === 'failed'
}

function nowText(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function capText(text: string, max: number): string {
  const value = String(text || '').trim()
  return value.length > max ? `${value.slice(0, max)}…` : value
}

/**
 * 管家轮次引擎：
 * - 一条用户消息一个轮次，轮次之间互不阻塞
 * - 每轮独立 Agent 实例与上下文快照
 * - 回复通过 turnId 路由增量事件；任务通过 job 事件独立更新
 */
class ButlerChatService {
  private static instance: ButlerChatService
  private store = ButlerStoreService.getInstance()
  private jobService = ButlerJobService.getInstance()
  private deliveryService = ButlerDeliveryService.getInstance()
  private directory = ButlerDirectoryService.getInstance()
  private historyService = ButlerHistoryService.getInstance()
  private memory = ButlerMemoryService.getInstance()
  private initialized = false
  private emitEvent: (event: ButlerEvent) => void = () => {}
  private uiCommandEmitter: ((command: ButlerUiCommand) => void) | null = null
  private running = new Map<string, TurnRuntime>()
  private queue: string[] = []
  private clientIndex = new Map<string, string>()

  static getInstance(): ButlerChatService {
    if (!ButlerChatService.instance) {
      ButlerChatService.instance = new ButlerChatService()
    }
    return ButlerChatService.instance
  }

  setEventEmitter(emitter: (event: ButlerEvent) => void): void {
    this.emitEvent = emitter
  }

  setUiCommandEmitter(emitter: (command: ButlerUiCommand) => void): void {
    this.uiCommandEmitter = emitter
  }

  init(): void {
    if (this.initialized) return
    this.initialized = true
    this.store.ensureThread()
    this.store.recoverUnfinishedTurns()

    this.jobService.setEmitter((job) => this.emit({ type: 'job', job }))
    this.jobService.setTurnSettledHandler((turnId) => this.onJobsSettled(turnId))
    this.deliveryService.setEmitter((message) => {
      this.emit({ type: 'message', message })
      if (message.jobId) this.jobService.refreshJob(message.jobId)
    })
    this.jobService.setDeliveryHandler((job) => this.deliveryService.enqueue(job))
    this.jobService.resumePending()
  }

  bootstrap(): ButlerBootstrap {
    this.init()
    const page = this.store.getMessagePage({ limit: 60 })
    return {
      thread: this.store.getThread(),
      messages: page.messages,
      turns: this.store.listTurns(30),
      jobs: this.jobService.listJobs(40),
      totalMessages: page.total,
      hasOlderMessages: page.hasOlder,
      oldestSeq: page.oldestSeq,
    }
  }

  history(params: { beforeSeq?: number; limit?: number } = {}) {
    this.init()
    return this.store.getMessagePage({ beforeSeq: params.beforeSeq, limit: params.limit ?? 60 })
  }

  send(params: ButlerSendParams): ButlerSendResult {
    this.init()
    const text = String(params.text || '').trim()
    if (!text) throw new Error('消息不能为空')
    const clientId = String(params.clientMessageId || '').trim()
    if (clientId) {
      const existingTurnId = this.clientIndex.get(clientId)
      if (existingTurnId) {
        const turn = this.store.getTurn(existingTurnId)
        const message = turn ? this.store.getMessage(turn.userMessageId) : null
        if (turn && message) return { turn, message }
      }
    }

    const quote = this.resolveQuote(params.quoteMessageId)
    const userMessageId = `bmsg_${randomUUID()}`
    const turn = this.store.createTurn({ userMessageId, quote })
    const message = this.store.appendMessage({
      id: userMessageId,
      turnId: turn.id,
      role: 'user',
      kind: 'user',
      content: text,
      quote,
      meta: params.source && params.source !== 'main' ? { source: params.source } : undefined,
    })
    if (clientId) this.clientIndex.set(clientId, turn.id)
    this.emit({ type: 'message', message })
    this.emit({ type: 'turn', turn })

    if (this.running.size >= MAX_PARALLEL_TURNS) {
      this.queue.push(turn.id)
    } else {
      this.startTurn(turn, message, quote)
    }
    return { turn, message }
  }

  cancelTurn(turnId: string): boolean {
    const runtime = this.running.get(turnId)
    if (runtime) {
      runtime.aborted = true
      runtime.controller.abort()
      return true
    }
    const idx = this.queue.indexOf(turnId)
    if (idx >= 0) {
      this.queue.splice(idx, 1)
      const turn = this.store.updateTurn(turnId, { state: 'cancelled', settledAt: Math.floor(Date.now() / 1000) })
      if (turn) this.emit({ type: 'turn', turn })
      return true
    }
    return false
  }

  cancelJob(jobId: string): ButlerJob | null {
    this.init()
    return this.jobService.cancelJob(jobId)
  }

  /**
   * 删除消息：用户消息删除整轮（含回复、任务卡、交付卡），其它消息只删单条。
   * 正在推理/回复的轮次不允许删除，避免流式收尾写回已删除的消息。
   */
  deleteMessage(messageId: string): ButlerDeleteResult {
    this.init()
    const message = this.store.getMessage(messageId)
    if (!message) return { success: true, messageIds: [] }
    const turn = message.turnId ? this.store.getTurn(message.turnId) : null
    const active = turn && (turn.state === 'queued' || turn.state === 'thinking' || turn.state === 'acting' || turn.state === 'replying')
    if (active) {
      return { success: false, messageIds: [], error: '该消息正在处理中，请先停止回复' }
    }
    const cascade = message.role === 'user' && !!turn
    const messageIds = cascade ? this.store.deleteTurn(turn!.id) : this.store.deleteMessage(message.id)
    if (messageIds.length === 0) return { success: true, messageIds: [] }
    this.emit({ type: 'deleted', messageIds, turnId: cascade ? turn!.id : undefined })
    this.refreshThreadSummary()
    return { success: true, messageIds, turnId: cascade ? turn!.id : undefined }
  }

  listJobs(limit = 40): ButlerJob[] {
    this.init()
    return this.jobService.listJobs(limit)
  }

  getJob(jobId: string): ButlerJob | null {
    this.init()
    return this.jobService.getJob(jobId)
  }

  getJobRuns(jobId: string) {
    this.init()
    return this.jobService.getJobRuns(jobId)
  }

  /** 任务看板：与主窗口任务一一对应的任务列表 */
  listTasks(limit = 60) {
    this.init()
    return this.jobService.listTasks(limit)
  }

  /** 停止看板中的单个任务 */
  cancelTask(jobId: string, runId: string) {
    this.init()
    return this.jobService.cancelTask(jobId, runId)
  }

  /** 主窗口删除任务后同步清理管家执行记录 */
  syncConversationsDeleted(): void {
    this.jobService.syncConversationsDeleted()
  }

  ackJob(jobId: string): ButlerJob | null {
    this.init()
    return this.jobService.markDelivered(jobId)
  }

  // ==================== 轮次执行 ====================

  private startTurn(turn: ButlerTurn, userMessage: ButlerMessage, quote?: ButlerQuote): void {
    const runtime: TurnRuntime = {
      turn,
      userMessage,
      quote,
      controller: new AbortController(),
      assistantMessage: null,
      content: '',
      pendingDelta: '',
      flushTimer: null,
      jobIds: new Set(),
      aborted: false,
    }
    this.running.set(turn.id, runtime)
    void this.executeTurn(runtime)
      .catch((err: any) => {
        const current = this.store.getTurn(runtime.turn.id)
        if (current && !isTerminalTurn(current.state)) {
          void this.failTurn(runtime, err?.message || String(err))
        }
      })
      .finally(() => {
        this.running.delete(turn.id)
        this.pumpQueue()
      })
  }

  private pumpQueue(): void {
    while (this.running.size < MAX_PARALLEL_TURNS && this.queue.length > 0) {
      const turnId = this.queue.shift()!
      const turn = this.store.getTurn(turnId)
      if (!turn || turn.state !== 'queued') continue
      const userMessage = this.store.getMessage(turn.userMessageId)
      if (!userMessage) {
        this.store.updateTurn(turnId, { state: 'failed', error: '用户消息丢失', settledAt: Math.floor(Date.now() / 1000) })
        continue
      }
      this.startTurn(turn, userMessage, turn.quote)
    }
  }

  private async executeTurn(runtime: TurnRuntime): Promise<void> {
    this.setState(runtime, 'thinking')

    const model = await this.resolveModel()
    if (!model) {
      await this.failTurn(runtime, '未配置可用的模型，请在设置中配置默认模型')
      return
    }
    runtime.model = model

    const providerConfig = await LLMClientService.getInstance().getProviderConfig(model.providerId)
    if (!providerConfig) {
      await this.failTurn(runtime, '模型供应商不可用，请在设置中检查配置')
      return
    }
    const modelConfig: any = model.modelId ? getModelConfig(providerConfig, model.modelId) : null
    const resolvedModelName = modelConfig?.model || model.modelId || providerConfig.model
    if (!resolvedModelName?.trim()) {
      await this.failTurn(runtime, '模型名称未配置')
      return
    }
    const contextWindowTokens = resolveContextWindowTokens(modelConfig)
    const trimThresholds = resolveToolResultTrimThresholds(contextWindowTokens)

    const history = this.buildHistory(contextWindowTokens < 16000 ? 6 : 12)
    const requestTail = this.buildRequestTail(runtime, contextWindowTokens)

    const agentConfig = {
      name: 'OneAvatar',
      instructions: BUTLER_SYSTEM_PROMPT,
      model: resolvedModelName,
      apiKey: providerConfig.api_key,
      baseUrl: providerConfig.base_url || LLMClientService.getInstance().getBaseURL(providerConfig),
      providerType: providerConfig.provider_type,
      apiFormat: providerConfig.api_format,
      supportsImageInput: resolveImageSupport(providerConfig.provider_type, resolvedModelName, modelConfig?.supports_image_input),
      enableThinking: false as const,
      sessionId: BUTLER_THREAD_ID,
      trimHighWaterTokens: trimThresholds.high,
      trimLowWaterTokens: trimThresholds.low,
      stream: {
        temperature: modelConfig?.temperature ?? providerConfig.temperature,
        maxTokens: modelConfig?.max_tokens ?? providerConfig.max_tokens,
        topP: modelConfig?.top_p,
        frequencyPenalty: modelConfig?.frequency_penalty,
        presencePenalty: modelConfig?.presence_penalty,
        thinkingBudget: modelConfig?.thinking_budget,
        timeoutMs: providerConfig.timeout_ms,
        extraHeaders: parseJsonRecord(providerConfig.extra_headers_json),
        extraBody: parseJsonRecord(providerConfig.extra_body_json),
      },
    }

    const agentOptions: BaseAgentOptions = {
      memoryConfig: {
        maxTokens: contextWindowTokens,
        strategy: modelConfig?.memory_strategy ?? 'sliding_window_with_summary',
        recentTurnsToKeep: modelConfig?.recent_turns_to_keep ?? 10,
      },
      toolTimeoutMs: modelConfig?.tool_timeout_ms ?? 30000,
      toolMaxRetries: modelConfig?.tool_max_retries ?? 2,
      toolMaxResultSize: modelConfig?.tool_max_result_size ?? 50000,
      onEvent: (event) => {
        if (event.includes('error')) logger.warn(`${event}`)
      },
    }

    const agent = new ButlerAgent(agentConfig, agentOptions)
    agent.registerTools(createButlerTools({
      turnId: runtime.turn.id,
      userMessageId: runtime.userMessage.id,
      quotedJobId: runtime.quote?.jobId,
      store: this.store,
      jobService: this.jobService,
      directory: this.directory,
      history: this.historyService,
      memory: this.memory,
      emitUiCommand: (command) => {
        if (!this.uiCommandEmitter) return false
        this.uiCommandEmitter(command)
        return true
      },
      emitJobCard: (job) => this.appendJobCard(runtime, job),
      onJobsCreated: (jobIds) => {
        for (const id of jobIds) runtime.jobIds.add(id)
        if (runtime.turn.state !== 'acting') this.setState(runtime, 'acting')
      },
      resolveModel: () => runtime.model,
    }))

    const callbacks: AgentRunStreamCallbacks = {
      onChunk: (chunk) => {
        if (runtime.aborted) return
        if (runtime.turn.state !== 'replying') this.setState(runtime, 'replying')
        runtime.content += chunk
        runtime.pendingDelta += chunk
        this.scheduleDelta(runtime)
      },
      onThought: () => { /* 管家不展示思维链 */ },
      onToolCall: () => {
        if (runtime.turn.state !== 'acting') this.setState(runtime, 'acting')
      },
      onToolResult: () => { /* 过程不进入对话 */ },
      onToolProgress: () => { /* 过程不进入对话 */ },
      onDone: (meta) => {
        runtime.aborted = runtime.aborted || !!meta?.aborted
      },
      onError: (error) => {
        runtime.error = error
      },
    }

    try {
      await agent.runStream(
        {
          query: runtime.userMessage.content,
          history,
          requestTail,
          maxIterations: MAX_ITERATIONS,
        },
        callbacks,
        runtime.controller.signal,
      )
    } finally {
      await this.finalizeTurn(runtime)
    }
  }

  private async finalizeTurn(runtime: TurnRuntime): Promise<void> {
    this.flushDelta(runtime)
    if (runtime.flushTimer) {
      clearTimeout(runtime.flushTimer)
      runtime.flushTimer = null
    }

    const createdAt = Math.floor(Date.now() / 1000)
    if (runtime.content.trim()) {
      if (runtime.assistantMessage) {
        const updated = this.store.updateMessage(runtime.assistantMessage.id, { content: runtime.content })
        if (updated) this.emit({ type: 'message', message: updated })
      } else {
        const message = this.store.appendMessage({
          turnId: runtime.turn.id,
          role: 'assistant',
          kind: 'answer',
          content: runtime.content,
        })
        runtime.assistantMessage = message
        this.emit({ type: 'message', message })
      }
    }

    let state: ButlerTurnState
    if (runtime.aborted) state = 'cancelled'
    else if (runtime.error && !runtime.content.trim()) state = 'failed'
    else if (runtime.jobIds.size > 0) state = 'monitoring'
    else state = 'settled'

    if (state === 'failed' && !runtime.content.trim()) {
      const message = this.store.appendMessage({
        turnId: runtime.turn.id,
        role: 'assistant',
        kind: 'error',
        content: runtime.error || '本轮处理失败',
      })
      this.emit({ type: 'message', message })
    }
    if (state === 'cancelled' && !runtime.content.trim()) {
      const message = this.store.appendMessage({
        turnId: runtime.turn.id,
        role: 'system',
        kind: 'system',
        content: '回复已停止，已派发的任务仍在后台执行。',
      })
      this.emit({ type: 'message', message })
    }

    const turn = this.store.updateTurn(runtime.turn.id, {
      state,
      error: runtime.error || '',
      ...(isTerminalTurn(state) ? { settledAt: createdAt } : {}),
    })
    if (turn) {
      runtime.turn = turn
      this.emit({ type: 'turn', turn })
    }

    if (state === 'monitoring') this.onJobsSettled(runtime.turn.id)

    if ((state === 'settled' || state === 'monitoring') && runtime.content.trim()) {
      this.memory.scheduleExtraction({
        userText: runtime.userMessage.content,
        answer: runtime.content,
        quoteExcerpt: runtime.quote?.excerpt,
        model: runtime.model,
      })
    }
    this.refreshThreadSummary()
  }

  /** 滚动摘要：最近 12 轮保留原文，更早轮次压缩为摘要，避免长会话丢上下文 */
  private refreshThreadSummary(): void {
    try {
      const summary = this.store.buildOlderTurnDigest(12, 20)
      if (!summary) return
      if (summary === this.store.getThread().summary) return
      this.store.setThreadSummary(summary)
    } catch { /* ignore */ }
  }

  private async failTurn(runtime: TurnRuntime, error: string): Promise<void> {
    runtime.error = error
    this.setState(runtime, 'failed')
    if (!runtime.content.trim()) {
      const message = this.store.appendMessage({
        turnId: runtime.turn.id,
        role: 'assistant',
        kind: 'error',
        content: error,
      })
      this.emit({ type: 'message', message })
    }
    const turn = this.store.updateTurn(runtime.turn.id, {
      state: 'failed',
      error,
      settledAt: Math.floor(Date.now() / 1000),
    })
    if (turn) this.emit({ type: 'turn', turn })
  }

  private setState(runtime: TurnRuntime, state: ButlerTurnState): void {
    if (runtime.turn.state === state) return
    const turn = this.store.updateTurn(runtime.turn.id, { state })
    if (!turn) return
    runtime.turn = turn
    this.emit({ type: 'turn', turn })
  }

  private scheduleDelta(runtime: TurnRuntime): void {
    if (!runtime.assistantMessage) {
      runtime.assistantMessage = this.store.appendMessage({
        turnId: runtime.turn.id,
        role: 'assistant',
        kind: 'answer',
        content: '',
      })
      this.emit({ type: 'message', message: runtime.assistantMessage })
    }
    if (!runtime.flushTimer) {
      runtime.flushTimer = setTimeout(() => {
        runtime.flushTimer = null
        this.flushDelta(runtime)
      }, DELTA_FLUSH_MS)
    }
  }

  private flushDelta(runtime: TurnRuntime): void {
    if (!runtime.assistantMessage) return
    const pending = runtime.pendingDelta
    runtime.pendingDelta = ''
    // 增量统一由前端按完整内容同步：这里发送的 delta 仅用于即时渲染
    const delta = pending || ''
    if (delta) this.emit({ type: 'delta', turnId: runtime.turn.id, messageId: runtime.assistantMessage.id, delta })
  }

  private appendJobCard(runtime: TurnRuntime, job: ButlerJob): void {
    const message = this.store.appendMessage({
      turnId: runtime.turn.id,
      role: 'assistant',
      kind: 'job_card',
      content: job.title,
      jobId: job.id,
      meta: { title: job.title, status: job.status },
    })
    this.emit({ type: 'message', message })
  }

  /** 任务全部终态后，把 monitoring 轮次收尾 */
  private onJobsSettled(turnId: string): void {
    const turn = this.store.getTurn(turnId)
    if (!turn || turn.state !== 'monitoring') return
    const jobs = this.store.listJobsByTurn(turnId)
    if (jobs.length === 0) return
    if (jobs.some(job => job.status === 'running')) return
    const updated = this.store.updateTurn(turnId, {
      state: 'settled',
      settledAt: Math.floor(Date.now() / 1000),
    })
    if (updated) this.emit({ type: 'turn', turn: updated })
  }

  // ==================== 上下文 ====================

  private buildHistory(turnLimit = 12): Message[] {
    const recent = this.store.listContextMessages(turnLimit)
    const history: Message[] = []
    for (const message of recent) {
      const content = message.content.trim()
      if (!content) continue
      if (message.kind === 'user') {
        const quote = message.quote?.excerpt ? `[引用：${capText(message.quote.excerpt, 240)}]\n` : ''
        history.push({ role: 'user', content: `${quote}${capText(content, 800)}` })
      } else if (message.kind === 'answer') {
        history.push({ role: 'assistant', content: capText(content, 1500) })
      } else if (message.kind === 'delivery') {
        history.push({ role: 'assistant', content: `[任务交付]\n${capText(content, 1000)}` })
      }
    }
    // 摘要单独保留，预算只裁剪近期原文，避免摘要被最先丢弃
    const summary = this.store.getThread().summary.trim()
    const recentBudget = CONTEXT_MAX_CHARS - (summary ? 1800 : 0)
    let total = history.reduce((sum, message) => sum + message.content.length, 0)
    while (total > recentBudget && history.length > 2) {
      const removed = history.shift()!
      total -= removed.content.length
    }
    if (summary) {
      history.unshift({ role: 'assistant', content: `[较早对话摘要]\n${summary}` })
    }
    return history
  }

  private buildRequestTail(runtime: TurnRuntime, contextWindowTokens = 128000): string {
    const directoryLimit = contextWindowTokens < 16000 ? 12 : contextWindowTokens < 64000 ? 24 : 40
    const memoryLimit = contextWindowTokens < 16000 ? 4 : 8
    // 合成上下文用统一前缀标记，避免被模型或测试工具误认为用户真实请求
    const parts: string[] = [
      '[System-provided context · butler runtime · not part of the user\'s request]',
      `<now>${nowText()}</now>`,
      this.directory.formatDirectoryBlock(directoryLimit),
    ]

    const board = this.jobService.formatBoard(10)
    if (board) parts.push(`<task_board>\n${capText(board, 3000)}\n</task_board>`)

    parts.push(this.historyService.formatOverviewBlock())

    const inFlight = this.store.listTurns(20)
      .filter(turn => turn.id !== runtime.turn.id && !isTerminalTurn(turn.state))
      .map(turn => `- ${capText(this.store.getUserMessageText(turn.userMessageId), 160)}（${turn.state}）`)
      .filter(line => line.trim().length > 3)
    if (inFlight.length > 0) {
      parts.push(`<in_flight>\n${inFlight.join('\n')}\n</in_flight>`)
    }

    const quote = this.buildQuoteBlock(runtime.quote)
    if (quote) parts.push(`<quoted_context>\n${capText(quote, 3000)}\n</quoted_context>`)

    const memoryBlock = this.memory.formatMemoryBlock([
      runtime.userMessage.content,
      runtime.quote?.excerpt || '',
    ].join('\n'), memoryLimit)
    if (memoryBlock) parts.push(memoryBlock)
    return parts.join('\n\n')
  }

  private resolveQuote(messageId?: string): ButlerQuote | undefined {
    const id = String(messageId || '').trim()
    if (!id) return undefined
    const message = this.store.getMessage(id)
    if (!message) return undefined
    const job = message.jobId ? this.store.getJob(message.jobId) : null
    const kind = message.kind
    const excerpt = job
      ? `${job.title}（${job.status}${job.stage ? ` · ${job.stage}` : ''}）`
      : message.content.slice(0, 200)
    return {
      messageId: message.id,
      kind,
      turnId: message.turnId || undefined,
      jobId: message.jobId || undefined,
      excerpt,
      author: message.role === 'user' ? 'user' : (message.jobId ? 'job' : 'butler'),
    }
  }

  private buildQuoteBlock(quote?: ButlerQuote): string {
    if (!quote) return ''
    const message = this.store.getMessage(quote.messageId)
    if (!message) return '引用的消息已不存在，请按当前文本理解用户需求。'
    const lines: string[] = []
    if (quote.jobId) {
      lines.push(`用户引用了任务卡：`)
      lines.push(this.jobService.formatJobDetail(quote.jobId))
    } else {
      const role = message.role === 'user' ? '用户' : '管家'
      lines.push(`用户引用了${role}消息：`)
      lines.push(message.content.slice(0, 800))
    }
    lines.push('（引用目标优先于模糊指代：这个任务 / 它 / 上面那条都指向上面的引用内容。）')
    return lines.join('\n')
  }

  private async resolveModel(): Promise<{ providerId: string; modelId?: string } | null> {
    const thread = this.store.getThread()
    if (thread.defaultModel?.providerId) {
      const config = await LLMClientService.getInstance().getProviderConfig(thread.defaultModel.providerId)
      if (config) return thread.defaultModel
    }
    try {
      // 管家推理优先使用工作台场景模型；记忆场景模型仅作兜底
      return await MemoryRefinementService.getInstance().resolveEmployeeLLM(['default_model_workbench', 'default_model_memory'])
    } catch {
      return null
    }
  }

  private emit(event: ButlerEvent): void {
    try { this.emitEvent(event) } catch (err: any) {
      logger.warn('管家事件广播失败:', err?.message || err)
    }
  }
}

export default ButlerChatService
