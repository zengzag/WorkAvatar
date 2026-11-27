import type { GeneratedFileInfo, ThinkingLevel } from '../../../../shared/types'

export interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  reasoning_content?: string
  toolCallId?: string
  toolCalls?: ToolCall[]
  /** tool 消息：工具调用本身是否失败（异常/中止），用于 Anthropic tool_result.is_error 等协议回放 */
  isError?: boolean
  timestamp?: number
  metadata?: MessageMetadata
  images?: string[]
}

export interface ToolCall {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string
  }
}

export interface MessageMetadata {
  tokenCount?: number
  latencyMs?: number
  model?: string
  finishReason?: string
}

/**
 * 传给 pi-ai stream 的采样与传输设置（由供应商 / 模型配置派生）。
 * 键名与 LLMCallOptions 保持一致，便于直接展开进 PiAIProvider.defaultOptions 或 pi-ai StreamOptions。
 */
export interface AgentStreamSettings {
  temperature?: number
  maxTokens?: number
  topP?: number
  frequencyPenalty?: number
  presencePenalty?: number
  /** 思考 token 预算（映射到 pi-ai thinkingBudgets） */
  thinkingBudget?: number
  /** 单次请求超时（毫秒，映射到 pi-ai timeoutMs） */
  timeoutMs?: number
  /** 供应商级附加请求头（映射到 pi-ai options.headers） */
  extraHeaders?: Record<string, string>
  /** 供应商级附加请求体字段（映射到 pi-ai options.onPayload） */
  extraBody?: Record<string, any>
}

export interface AgentConfig {
  name?: string
  instructions?: string
  role?: string
  model: string
  apiKey?: string
  baseUrl?: string
  providerType?: string
  /** 接口形式：chat-completions（默认）/ anthropic-messages / openai-responses */
  apiFormat?: string
  /** 模型是否支持图片（视觉）输入；由 provider 预设 + 模型设置 supports_image_input 解析 */
  supportsImageInput?: boolean
  enableThinking?: ThinkingLevel
  maxIterations?: number
  debug?: boolean
  logLevel?: LogLevel
  /** 会话 ID，用于支持 prompt caching 的 provider 最大化 cache 命中 */
  sessionId?: string
  /** 工具结果裁剪高水位（token）：超过后整块裁剪到低水位；由模型上下文窗口派生 */
  trimHighWaterTokens?: number
  /** 工具结果裁剪低水位（token）：裁剪后保留的工具结果预算 */
  trimLowWaterTokens?: number
  /** 采样 / 传输设置（temperature、max_tokens、top_p、penalties、thinking budget、超时、附加头/体） */
  stream?: AgentStreamSettings
  /** LLM 请求失败重试间隔（毫秒），默认 [5000, 10000, 30000]；空数组表示不重试 */
  llmRetryDelaysMs?: number[]
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface AgentRunOptions {
  query: string
  tools?: string[]
  stream?: boolean
  maxIterations?: number
  history?: Message[]
  metadata?: Record<string, any>
  useSkills?: boolean
  /** 本次 run 的 system 提示词覆盖（插件调用方注入）：只作用于本轮，不写入 agent 缓存、不持久化 */
  systemPromptOverride?: string
  /** 稳定锚点上下文（合成 user 消息）：置于 system 之后、history 之前，不参与压缩 */
  contextHead?: Message[]
  /**
   * 易变任务上下文（记忆/知识库范围）：作为本次 run 首次请求及 ask_user 返回后请求的末尾追加文本注入，
   * 不进入 history，也不写入 pi 上下文。其余工具轮次不重复注入，减少未缓存 token；
   * 工作区/任务时间由稳定上下文头承载。
   */
  requestTail?: string
}

export interface AgentResponse {
  content: string
  reasoning_content?: string
  toolCalls?: ToolCallRecord[]
  success: boolean
  error?: string
  metadata?: AgentResponseMetadata
}

export interface ToolCallRecord {
  name: string
  args: any
  result: any
  latencyMs?: number
  success?: boolean
}

export interface AgentResponseMetadata {
  totalLatencyMs?: number
  iterations?: number
  /** 本次 run 是否被中止（用户停止/切换/异常中断），前端据此展示中断提醒 */
  aborted?: boolean
  /** 中断原因描述，便于排查 aborted 是用户主动停止还是底层异常 */
  abortReason?: string
  tokenUsage?: TokenUsage
  contextStats?: {
    totalMessages: number
    estimatedTokens: number
    actualPromptTokens?: number
    maxTokens: number
    utilizationPercent: number
    strategy: string
    wasCompressed: boolean
  }
}

export interface TokenUsage {
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
  cachedTokens?: number
  /** 流式输出耗时（ms）：首 token 到末 token，用于计算输出速度 */
  generationMs?: number
}

export interface AgentRunStreamCallbacks {
  onChunk?: (chunk: string) => void
  onThought?: (thought: string) => void
  /** iteration 为模型请求轮次（同一 assistant 消息内的工具调用共享同一值），用于前端还原 assistant 消息边界 */
  onToolCall?: (toolCall: { id: string; name: string; args: any; iteration?: number }) => void
  onToolCallDelta?: (delta: { index: number; id?: string; name?: string; arguments: string }) => void
  /** resultRaw 是发给 LLM 的工具结果原文（与展示值不同时才下发），前端据此原样重建 history。
   *  isError 表示工具调用本身失败（异常/中止），用于跨轮回放 Anthropic tool_result.is_error。 */
  onToolResult?: (toolResult: { name: string; result: any; rawResult?: any; resultRaw?: string; generatedFiles?: GeneratedFileInfo[]; images?: string[]; success?: boolean; isError?: boolean }) => void
  onToolProgress?: (progress: { toolCallId: string; name: string; progress: any }) => void
  onDone?: (metadata?: AgentResponseMetadata) => void
  onError?: (error: string) => void
  onPlan?: (plan: string) => void
  onIterationStart?: (iteration: number) => void
  onIterationEnd?: (iteration: number) => void
}

export type AgentState =
  | 'idle'
  | 'planning'
  | 'running'
  | 'tool_calling'
  | 'responding'
  | 'completed'
  | 'error'
  | 'aborted'
