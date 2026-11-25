/**
 * OneAvatar（管家）IPC 通道与共享类型。
 * 管家是独立于数字员工体系的智能体：拥有自己的会话、轮次、消息、任务单与事件流，
 * 不复用 employees / conversations / conversation_messages。
 */

import type { GeneratedFileInfo } from '../types'

export const BUTLER_CHANNELS = {
  /** 启动数据：线程、最近消息、轮次、任务单 */
  BUTLER_BOOTSTRAP: 'butler:bootstrap',
  /** 发送一条用户消息（可带引用），立即返回轮次 */
  BUTLER_SEND: 'butler:send',
  /** 加载更早消息 */
  BUTLER_HISTORY: 'butler:history',
  /** 停止某一轮的回复（不影响已派发任务） */
  BUTLER_CANCEL_TURN: 'butler:cancel-turn',
  /** 删除消息：用户消息会连同本轮回复一起删除 */
  BUTLER_DELETE_MESSAGE: 'butler:delete-message',
  /** 任务单：列表 / 详情 / 手动停止 / 标记已读 */
  BUTLER_LIST_JOBS: 'butler:list-jobs',
  BUTLER_GET_JOB: 'butler:get-job',
  BUTLER_GET_JOB_RUNS: 'butler:get-job-runs',
  BUTLER_CANCEL_JOB: 'butler:cancel-job',
  BUTLER_ACK_JOB: 'butler:ack-job',
  /** 任务看板：与主窗口「任务」一一对应的任务列表 / 停止单个任务 */
  BUTLER_LIST_TASKS: 'butler:list-tasks',
  BUTLER_CANCEL_TASK: 'butler:cancel-task',
  /** 主进程 → 渲染端：线程事件（消息增量、轮次状态、任务变化） */
  BUTLER_EVENT: 'butler:event',
  /** 主进程 → 渲染端：管家发起的界面操作 */
  BUTLER_UI_COMMAND: 'butler:ui-command',
} as const

export const BUTLER_THREAD_ID = 'butler:main'
export const BUTLER_CONVERSATION_PARENT = 'butler:thread'

export type ButlerTurnState =
  | 'queued'
  | 'thinking'
  | 'acting'
  | 'replying'
  | 'monitoring'
  | 'settled'
  | 'cancelled'
  | 'failed'

export type ButlerMessageRole = 'user' | 'assistant' | 'system'

/** 消息种类：用户输入 / 管家回答 / 任务卡 / 交付 / 临时结果 / 系统 / 错误 */
export type ButlerMessageKind = 'user' | 'answer' | 'job_card' | 'delivery' | 'temp_result' | 'system' | 'error'

/** 被引用消息的快照（渲染端只做展示，服务端解析为准） */
export interface ButlerQuote {
  messageId: string
  /** 被引用消息的种类：user / answer / job_card / delivery / temp_result */
  kind: ButlerMessageKind
  turnId?: string
  jobId?: string
  /** 被引用内容摘要 */
  excerpt: string
  /** 展示用作者标签 */
  author: 'user' | 'butler' | 'job'
}

export interface ButlerMessage {
  id: string
  threadId: string
  turnId: string
  seq: number
  role: ButlerMessageRole
  kind: ButlerMessageKind
  content: string
  quote?: ButlerQuote
  jobId?: string
  /** 任务卡状态快照等附加信息（不参与上下文） */
  meta?: Record<string, any>
  createdAt: number
}

export interface ButlerTurn {
  id: string
  threadId: string
  userMessageId: string
  state: ButlerTurnState
  quote?: ButlerQuote
  error?: string
  createdAt: number
  settledAt?: number
}

export type ButlerJobStatus = 'running' | 'partial' | 'completed' | 'failed' | 'cancelled'

export interface ButlerJobRun {
  id: string
  jobId: string
  runId: string
  employeeId: string
  employeeName: string
  status: string
  /** 运行中已产出的正文（临时结果） */
  partial: string
  summary: string
  error?: string
  files: GeneratedFileInfo[]
  startedAt: number | null
  endedAt: number | null
}

export interface ButlerJob {
  id: string
  threadId: string
  originTurnId: string
  originMessageId: string
  title: string
  request: string
  status: ButlerJobStatus
  /** 当前阶段（一句话），运行中实时更新 */
  stage: string
  resultSummary: string
  deliverables: GeneratedFileInfo[]
  /** 执行者概览（名称与状态） */
  executors: Array<{ employeeId: string; employeeName: string; status: string }>
  delivered: boolean
  createdAt: number
  updatedAt: number
  completedAt: number | null
}

/**
 * 任务看板条目：管家派发的一次执行（run）对应主窗口中的一个员工任务会话。
 * conversationId 即主窗口任务的 id，看板与主窗口任务列表一一对应。
 */
export interface ButlerBoardTask {
  jobId: string
  runId: string
  conversationId: string
  employeeId: string
  employeeName: string
  /** 任务标题（任务单标题） */
  title: string
  /** 主窗口任务会话标题 */
  conversationTitle: string
  /** 执行状态（run 状态） */
  status: string
  jobStatus: ButlerJobStatus
  stage: string
  request: string
  summary: string
  error?: string
  files: GeneratedFileInfo[]
  createdAt: number
  startedAt: number | null
  endedAt: number | null
}

export interface ButlerThread {
  id: string
  title: string
  summary: string
  defaultModel?: { providerId: string; modelId?: string }
  createdAt: number
  updatedAt: number
}

export interface ButlerBootstrap {
  thread: ButlerThread
  messages: ButlerMessage[]
  turns: ButlerTurn[]
  jobs: ButlerJob[]
  totalMessages: number
  hasOlderMessages: boolean
  oldestSeq: number | null
}

export interface ButlerSendParams {
  text: string
  /** 引用某条历史消息：服务端解析引用目标与关联任务 */
  quoteMessageId?: string
  /** 前端幂等 id */
  clientMessageId?: string
  /** 来源入口：主窗口 / 小秘书 / 飞书 */
  source?: 'main' | 'secretary' | 'feishu'
}

export interface ButlerSendResult {
  turn: ButlerTurn
  message: ButlerMessage
}

export interface ButlerDeleteResult {
  success: boolean
  /** 实际删除的消息 id（用户消息会级联删除本轮其它消息） */
  messageIds: string[]
  /** 整轮删除时返回轮次 id */
  turnId?: string
  error?: string
}

export interface ButlerJobListParams {
  limit?: number
  status?: ButlerJobStatus
}

/** 线程事件 */
export type ButlerEvent =
  | { type: 'message'; message: ButlerMessage }
  | { type: 'delta'; turnId: string; messageId: string; delta: string }
  | { type: 'turn'; turn: ButlerTurn }
  | { type: 'job'; job: ButlerJob }
  | { type: 'deleted'; messageIds: string[]; turnId?: string }
  | { type: 'error'; turnId: string; error: string }

/** 管家发起的界面操作（安全操作直接执行，破坏性操作需确认） */
export type ButlerUiCommand =
  | { kind: 'navigate'; path: string }
  | { kind: 'open-settings'; tab?: string }
  | { kind: 'open-task'; conversationId: string; employeeId?: string }
  | { kind: 'new-task'; employeeId?: string }
  | { kind: 'new-employee' }
  | { kind: 'theme'; theme: 'light' | 'dark' }
  | { kind: 'language'; language: 'zh-CN' | 'en-US' }
  | { kind: 'search-kms'; query: string }
