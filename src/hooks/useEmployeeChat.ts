import { useState, useEffect, useRef, useCallback, useMemo, startTransition } from 'react'
import dayjs from 'dayjs'
import { useTranslation } from 'react-i18next'
import type { Conversation } from '../types'
import type { MessageWithThought, MessageBranch, ModelSelection } from '../components/workbench'
import type { MessageSegment } from '../components/workbench/types'
import { ensureSegments, patchMissingCompletedAt } from '../components/workbench'
import { clearChatQueue, getChatQueue, takeChatMessage } from '../components/workbench/chat-queue'
import { setActiveWorkbenchConversation } from '../components/workbench/active-conversation'
import { generateId } from '../utils/format'
import { LRUCache } from '../utils/lru-cache'
import { getToolDisplayName } from '../utils/tool-display'
import { useChatScroll } from './useChatScroll'
import { useLlmSettings } from './useLlmSettings'
import { useTaskPermissionStore } from '../stores/task-permission.store'
import {
  defaultConversationTitle,
  generateConversationTitle as requestConversationTitle,
} from '../utils/conversation-title'
import {
  type ConversationStreamState,
  MIN_LOADING_DISPLAY_MS,
  CONVERSATION_PAGE_SIZE,
  CONVERSATION_MESSAGE_PAGE_SIZE,
  SCROLL_BOTTOM_THRESHOLD_PX,
  buildEnrichedHistory,
  clearLlmRequestSegStart,
  createPersistentMessagesCache,
  completeConversations,
  findRunSegment,
  fullMessagesCache,
  invalidateFullMessages,
  isConversationComplete,
  markConversationComplete,
  nextStreamCounters,
  rememberFullMessages,
  rollbackFailedAttempt,
  toggleSegmentInTree,
} from './chat-helpers'
import { useStreamListeners, getPersistentEmployeeId, setPersistentEmployeeId } from './useStreamListeners'
import { recoverSubSegmentsFromLog } from './run-recovery'
import { forEachChunked } from '../utils/schedule'
import { REMOTE_RECONNECTED_EVENT } from '../../electron/shared/remote/protocol'

interface UseEmployeeChatParams {
  id: string | undefined
  message: ReturnType<typeof import('antd').App.useApp>['message']
  /** 跳过自动选择对话/新建对话，由外部页面控制对话选择（任务页使用） */
  skipAutoInit?: boolean
  /**
   * 页面不可见（KeepAlive 后台 / 窗口隐藏）时暂停消息渲染：
   * 流式增量只写入内存缓存，不触发 React 渲染，切回页面时一次性补齐。
   * 避免后台任务持续重渲染整棵消息树抢占主线程，导致前台导航/鼠标操作卡顿。
   */
  renderPaused?: boolean
}

// 按 employeeId 分组的消息缓存：切换员工时不再清空旧员工缓存，
// 切回时可直接命中内存缓存，避免重新 IPC + JSON.parse。
// Map<employeeId, LRUCache<convId, messages>>
const _persistentMessagesByEmployee = new Map<string, LRUCache<string, MessageWithThought[]>>()
const _persistentStreamStates = new Map<string, ConversationStreamState>()

// 按 employeeId 缓存员工元数据和对话列表：切回时优先从缓存恢复 UI（秒开），
// 后台 IPC 完成后再更新最新数据。这是"切回秒开"的关键。
const _persistentEmployeeData = new Map<string, any>()
const _persistentConvList = new Map<string, Conversation[]>()

/** 剥离消息中仅供 UI 使用的运行时字段，用于分支/保存等持久化场景。
 *  buildEnrichedHistory 不读取这些字段，剥离不会影响 LLM 上下文一致性。 */
function stripMessageRuntimeFields(m: MessageWithThought): MessageWithThought {
  const copy: any = { ...m }
  delete copy.isStreaming
  delete copy._comparisonBranchMsgs
  // 失败重试的运行时标记（会话/回滚点）随分支复制会指错目标
  delete copy.failedSessionId
  delete copy.failedRequestSegStart
  if (Array.isArray(copy.segments)) {
    copy.segments = copy.segments.map((s: any) => {
      const seg = { ...s }
      delete seg.isStreaming
      delete seg.isToolArgsStreaming
      delete seg.toolArgsRaw
      delete seg.toolProgress
      return seg
    })
  }
  return copy
}

/** 清理从 DB 恢复的残留流式标记：应用/渲染进程被中断时可能留下空的"生成中"消息，
 *  不清掉气泡会永远停在生成状态。流式中的消息本就不会落库，故对 DB 数据无条件安全。 */
function clearStaleStreamingState(msgs: MessageWithThought[]): MessageWithThought[] {
  let changed = false
  const next = msgs.map(m => {
    if (m.role !== 'assistant' || !m.isStreaming) return m
    changed = true
    const empty = !m.content && (!m.segments || m.segments.length === 0)
    return {
      ...m,
      isStreaming: false,
      ...(empty ? { isAborted: true } : {}),
      segments: (m.segments || []).map(s => (
        s.isStreaming || s.isToolArgsStreaming
          ? { ...s, isStreaming: false, isToolArgsStreaming: false }
          : s
      )),
    }
  })
  return changed ? next : msgs
}

// 按 employeeId 缓存当前活动对话 ID：主 tab 切换（如 资料库→任务）后，
// 页面完全卸载再重新挂载，activeConversationId 状态丢失。
// 有了此缓存，initEmployee 可以直接恢复上次的对话，避免 selectConversation IPC。
const _persistentActiveConvId = new Map<string, string>()

// 会话归属员工：流事件必须写回所属员工的消息缓存。
// 渲染进程重建后缓存为空，若按"当前显示员工"兜底，后台任务（尤其完全允许模式的长任务）
// 的输出会落到别的员工缓存里，界面上表现为 LLM 输出消失。
const _conversationOwner = new Map<string, string>()

const rememberConversationOwner = (convId: string | null | undefined, employeeId: string | null | undefined) => {
  if (convId && employeeId) _conversationOwner.set(convId, employeeId)
}

// 按 conversationId 缓存输入框草稿：切换对话/员工时保留各自草稿，切回时恢复
const _persistentDrafts = new Map<string, string>()

// 按 conversationId 缓存输入框选中的模型：切换对话时恢复各自模型选择，避免跨任务串扰
const _persistentModels = new Map<string, ModelSelection[]>()

// 按 conversationId 绑定输入框默认模型（模型按钮）：各任务独立，切换对话时恢复各自绑定的模型
const _persistentDefaultModels = new Map<string, { providerId: string; modelId: string }>()

// 按 conversationId 缓存输入框选中的资料库合集：各任务独立，切换对话时恢复各自选择，避免跨任务串扰
const _persistentCollectionIds = new Map<string, string[]>()
/** 会话消息分页状态：切换回来时保留“是否还有更早消息 / 最旧 seq” */
const _persistentPaging = new Map<string, { hasOlder: boolean; oldestSeq: number | null; total: number }>()

// 解析对话绑定的默认模型（default_model_json，DB 持久化），无效/空返回 null
const parseConvDefaultModel = (conv: any): { providerId: string; modelId: string } | null => {
  const raw = conv?.default_model_json
  if (!raw) return null
  try {
    const obj = JSON.parse(raw)
    if (obj && obj.providerId && obj.modelId) return { providerId: obj.providerId, modelId: obj.modelId }
  } catch {
    // JSON 解析失败忽略
  }
  return null
}

// 解析对话绑定的资料库合集（collection_ids_json，DB 持久化），无效/空返回空数组
const parseConvCollectionIds = (conv: any): string[] => {
  const raw = conv?.collection_ids_json
  if (!raw) return []
  try {
    const arr = JSON.parse(raw)
    return Array.isArray(arr) ? arr.filter((x: any) => typeof x === 'string') : []
  } catch {
    return []
  }
}

// 按 conversationId 缓存上下文用量：切换窗口/员工后真空期 onDone 更新不会丢失，
// 组件重挂载时优先从此缓存恢复，避免 DB 查询竞争条件导致显示 0/0
const _persistentContextStats = new Map<string, any>()

/** 同时保留缓存的员工数上限：最近用过的员工仍可秒开，更早的员工重新走 IPC 加载 */
const MESSAGES_CACHE_MAX_EMPLOYEES = 3
/** 员工缓存 LRU 顺序（最近访问在末尾） */
const _employeeCacheOrder: string[] = []
/** 当前窗口正在展示的员工：后台任务不得淘汰其缓存，否则后续发送会写进已脱离的缓存对象 */
let _visibleEmployeeId: string | null = null

/** 该员工是否有流式会话：有则不能淘汰其消息缓存，否则 onDone 会用不完整消息覆盖 DB */
const hasActiveStream = (employeeId: string): boolean => {
  for (const s of _persistentStreamStates.values()) {
    if (s.isStreaming && _conversationOwner.get(s.conversationId) === employeeId) return true
  }
  return false
}

/** 员工缓存超过上限时淘汰最久未使用且无流式任务的员工（连同其轻量元数据） */
const pruneEmployeeCaches = (keepEmployeeId: string): void => {
  // 先清掉顺序表中已不存在的 ID，避免名单与缓存不一致导致反复空转
  for (let i = _employeeCacheOrder.length - 1; i >= 0; i--) {
    if (!_persistentMessagesByEmployee.has(_employeeCacheOrder[i])) {
      _employeeCacheOrder.splice(i, 1)
    }
  }
  while (_persistentMessagesByEmployee.size > MESSAGES_CACHE_MAX_EMPLOYEES) {
    const idx = _employeeCacheOrder.findIndex(id =>
      id !== keepEmployeeId &&
      id !== _visibleEmployeeId &&
      !hasActiveStream(id)
    )
    if (idx === -1) break
    const [evicted] = _employeeCacheOrder.splice(idx, 1)
    _persistentMessagesByEmployee.delete(evicted)
    _persistentEmployeeData.delete(evicted)
    _persistentConvList.delete(evicted)
  }
}

// 获取或创建指定员工的消息缓存
const getOrCreateEmployeeMessagesCache = (employeeId: string): LRUCache<string, MessageWithThought[]> => {
  let cache = _persistentMessagesByEmployee.get(employeeId)
  if (!cache) {
    cache = createPersistentMessagesCache()
    _persistentMessagesByEmployee.set(employeeId, cache)
  }
  const idx = _employeeCacheOrder.indexOf(employeeId)
  if (idx !== -1) _employeeCacheOrder.splice(idx, 1)
  _employeeCacheOrder.push(employeeId)
  pruneEmployeeCaches(employeeId)
  return cache
}

const useEmployeeChat = ({ id, message, skipAutoInit, renderPaused = false }: UseEmployeeChatParams) => {
  const { t } = useTranslation()

  const [employee, setEmployee] = useState<any | null>(null)
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null)
  const [isCreatingConversation, setIsCreatingConversation] = useState(false)
  const [pendingMessage, setPendingMessage] = useState<string | null>(null)
  const [pendingHighPermission, setPendingHighPermission] = useState(false)
  const [messages, setMessages] = useState<MessageWithThought[]>([])
  const [isStreaming, setIsStreaming] = useState(false)
  const [contextStats, setContextStats] = useState<Record<string, any>>({})
  const [isCompacting, setIsCompacting] = useState(false)
  const inputDraftRef = useRef('')
  const inputModelsRef = useRef<ModelSelection[]>([])
  const inputDefaultModelRef = useRef<{ providerId: string; modelId: string } | null>(null)
  // 分支任务创建中的防抖标记，避免重复点击创建多个任务
  const isBranchingRef = useRef(false)
  // 响应式默认模型状态：与 inputDefaultModelRef 同步，供 ChatInput 展示并触发重渲染
  const [inputDefaultModel, setInputDefaultModelState] = useState<{ providerId: string; modelId: string } | null>(null)
  const [showSidePanel, setShowSidePanel] = useState(true)
  const [isComparisonMode, setIsComparisonMode] = useState(false)
  const [comparisonMessageIds, setComparisonMessageIds] = useState<string[]>([])
  const [pendingComparisonAggregation, setPendingComparisonAggregation] = useState<string[] | null>(null)

  const {
    providers,
    selectedLlmProviderId,
    selectedLlmModelId,
    handleLlmChange,
    enableThinking,
    setEnableThinking,
    selectedCollectionIds,
    setSelectedCollectionIds,
    minimalMode,
    setMinimalMode,
    loadProviders,
  } = useLlmSettings(id)

  const activeConvIdStorageKey = id ? `employeeWorkbench:activeConvId:${id}` : null

  const [editingConversationId, setEditingConversationId] = useState<string | null>(null)
  const [editingTitle, setEditingTitle] = useState('')
  const [displayedCount, setDisplayedCount] = useState(CONVERSATION_PAGE_SIZE)
  const [allConversations, setAllConversations] = useState<Conversation[]>([])

  const conversations = useMemo(() => {
    const sorted = [...allConversations].sort((a, b) => {
      const aTime = a.last_message_at ?? a.created_at
      const bTime = b.last_message_at ?? b.created_at
      return bTime - aTime
    })
    return sorted.slice(0, displayedCount)
  }, [allConversations, displayedCount])

  const updateConvLastMessageAt = useCallback((convId: string, timestamp: number) => {
    setAllConversations(prev => {
      let found = false
      const updated = prev.map(c => {
        if (c.id === convId) {
          found = true
          return { ...c, last_message_at: timestamp }
        }
        return c
      })
      return found ? updated : prev
    })
  }, [])
  const { chatContainerRef, handleScroll, forceScrollToBottom } = useChatScroll(messages)
  const initializedRef = useRef(false)

  const streamStatesRef = useRef<Map<string, ConversationStreamState>>(_persistentStreamStates)
  // 初始用临时空 cache，useEffect 中按当前员工 id 切换到对应 cache
  const conversationMessagesRef = useRef<LRUCache<string, MessageWithThought[]>>(createPersistentMessagesCache())
  const activeConversationIdRef = useRef<string | null>(null)
  const isStreamingRef = useRef<boolean>(false)
  /** 主进程历史事件回放入口（由 useStreamListeners 注册） */
  const replaySessionEventsRef = useRef<(events: Array<{ channel: string; payload: any }>) => void>(() => {})
  /** 后台续发待发送队列（定义在 sendMessage 之后，通过 ref 供流式结束回调调用） */
  const flushQueuedRef = useRef<(convId: string) => void>(() => {})
  const initVersionRef = useRef(0)
  const selectConvVersionRef = useRef(0)
  // 新建对话后延迟发送的微任务标记，组件卸载时清理避免 setState-after-unmount（B#7）
  // 用微任务而非 setTimeout：保证 sendMessage 内消息持久化先于任务列表刷新（IPC 顺序）
  const pendingSendMicrotaskRef = useRef(false)
  /** 远程连接恢复后的原地状态同步入口（浏览器直连模式，无需整页刷新） */
  const resyncAfterReconnectRef = useRef<() => Promise<void>>(async () => {})
  const resyncInFlightRef = useRef(false)

  useEffect(() => {
    activeConversationIdRef.current = activeConversationId
    // 委托卡片按需拉取子过程时需要知道所属会话
    setActiveWorkbenchConversation(activeConversationId)
  }, [activeConversationId])
  useEffect(() => {
    isStreamingRef.current = isStreaming
  }, [isStreaming])

  // 页面可见性（由 Tasks 传入）：不可见时暂停消息渲染，仅写内存缓存
  const renderPausedRef = useRef(renderPaused)

  const currentContextStats = useMemo(() => {
    if (!activeConversationId) return undefined
    const stats = contextStats[activeConversationId]
    if (!stats) return undefined
    if ((stats.actualPromptTokens === 0 || stats.actualPromptTokens === undefined) &&
        (stats.estimatedTokens === 0 || stats.estimatedTokens === undefined) &&
        (stats.maxTokens === 0 || stats.maxTokens === undefined)) {
      return undefined
    }
    return stats
  }, [contextStats, activeConversationId])

  // 定位会话所属员工的消息缓存：切走员工后，仍在后台运行（自动续跑）的会话
  // 其流事件要写回原员工缓存，而非当前活动的员工缓存，保证结果不丢失/不串位
  const resolveConvCache = (convId: string): LRUCache<string, MessageWithThought[]> => {
    // 已知归属直接定向到该员工缓存（必要时创建），避免渲染进程重建后
    // 因缓存为空而回退到当前显示员工，导致后台任务输出写错位置
    const owner = _conversationOwner.get(convId)
    if (owner) return getOrCreateEmployeeMessagesCache(owner)
    for (const cache of _persistentMessagesByEmployee.values()) {
      if (cache.get(convId) !== undefined) return cache
    }
    return conversationMessagesRef.current
  }

  const updateConvMessages = (convId: string, updater: (prev: MessageWithThought[]) => MessageWithThought[]) => {
    const targetCache = resolveConvCache(convId)
    const prev = targetCache.get(convId)
    const base = prev || []
    const next = updater(base)
    if (next !== base) {
      targetCache.set(convId, next)
    }
    // 页面不可见时只更新缓存：后台流式不再驱动整棵消息树重渲染
    if (!renderPausedRef.current && convId === activeConversationIdRef.current) {
      setMessages(next)
    }
  }

  const setConvMessages = (convId: string, msgs: MessageWithThought[]) => {
    const targetCache = resolveConvCache(convId)
    targetCache.set(convId, msgs)
    if (!renderPausedRef.current && convId === activeConversationIdRef.current) {
      setMessages(msgs)
    }
  }

  // 页面恢复可见：把暂停期间累积到缓存的消息一次性渲染出来
  useEffect(() => {
    const wasPaused = renderPausedRef.current
    renderPausedRef.current = renderPaused
    if (!wasPaused || renderPaused) return
    const convId = activeConversationIdRef.current
    if (!convId) return
    const latest = resolveConvCache(convId).get(convId)
    if (latest !== undefined) {
      startTransition(() => setMessages(latest))
    }
    const hasActiveStream = Array.from(streamStatesRef.current.values())
      .some(s => s.conversationId === convId && s.isStreaming)
    setIsStreaming(hasActiveStream)
    isStreamingRef.current = hasActiveStream
  }, [renderPaused])

  const deleteConvMessages = (convId: string) => {
    resolveConvCache(convId).delete(convId)
  }

  // branch/comparison 等列表级变更：非 updater 内的持久化收口
  // （updater 必须纯：IPC 写在 updater 里会被并发重试/StrictMode 双调用重复执行）
  const commitMessages = (convId: string, updater: (prev: MessageWithThought[]) => MessageWithThought[]) => {
    const targetCache = resolveConvCache(convId)
    // 优先基于完整历史变更：分页视图下不能把最近一页当成全量回写
    const prev = fullMessagesCache.get(convId) || targetCache.get(convId) || []
    const next = updater(prev)
    if (next === prev) return
    targetCache.set(convId, next)
    rememberFullMessages(convId, next)
    if (convId === activeConversationIdRef.current) {
      setMessages(next)
    }
    window.electronAPI.conversation.update({
      id: convId,
      messages_json: JSON.stringify(next),
    }).catch(() => {})
  }

  /** 拉取会话完整消息（行存储分页 API），供发送/编辑/分支等需要完整历史的操作使用 */
  const ensureFullMessages = async (convId: string): Promise<MessageWithThought[]> => {
    const cached = fullMessagesCache.get(convId)
    if (cached) return cached
    if (isConversationComplete(convId)) {
      const uiMsgs = resolveConvCache(convId).get(convId) || []
      rememberFullMessages(convId, uiMsgs)
      return uiMsgs
    }
    try {
      const res = await window.electronAPI.conversation.getMessages(convId)
      const raw = Array.isArray(res?.messages) ? res.messages : []
      const msgs = raw.map((m: MessageWithThought) => patchMissingCompletedAt(ensureSegments(m)))
      rememberFullMessages(convId, msgs)
      return msgs
    } catch {
      return resolveConvCache(convId).get(convId) || []
    }
  }

  // IPC 发起失败：后端没有 sessionId/不会再推送 onDone/onError，占位消息必须就地收尾
  const finalizeFailedStreamStart = (convId: string, messageId: string, err: unknown) => {
    const errorText = t('workbench.errorMsg', { error: err instanceof Error ? err.message : String(err) })
    updateConvMessages(convId, (prev) => prev.map((m) => {
      if (m.id !== messageId) return m
      return {
        ...m,
        timestamp: Date.now(),
        isStreaming: false,
        isError: true,
        segments: [...(m.segments || []), {
          id: `${m.id}_start_err_${Date.now()}`,
          type: 'answer' as const,
          content: errorText,
          isStreaming: false,
          isErrorNotice: true,
          timestamp: Date.now(),
          completedAt: Date.now(),
        }],
      }
    }))
    // 占位消息的失败态也要落库（分页视图下不能再整段回写）
    const failed = resolveConvCache(convId).get(convId)?.find(m => m.id === messageId)
    if (failed) {
      window.electronAPI.conversation.upsertMessage({ id: convId, message: failed }).catch(() => {})
      invalidateFullMessages(convId)
    }
  }

  // 正在重建的会话：initEmployee 与 selectConversation 可能并发触发恢复，
  // 不做互斥会为同一个 session 建出两个占位消息
  const reconcilingSessionsRef = useRef<Set<string>>(new Set())

  /** 接入会话并回放主进程已产生的事件（补齐接入前/响应返回前错过的输出过程） */
  async function attachAndReplaySession(sessionId: string): Promise<void> {
    try {
      const res = await window.electronAPI.llm.attachSession(sessionId)
      const events = Array.isArray(res?.events) ? res.events : []
      if (events.length > 0) replaySessionEventsRef.current(events)
    } catch { /* 回放失败不阻断后续实时事件 */ }
  }

  /**
   * 后端运行中会话重建：renderer 重载/异常导致前端丢失运行跟踪后，
   * 查询后端仍未结束的流式会话，为其重建 streamState 与会话内占位 assistant 消息，
   * 恢复 isStreaming，避免"前端显示完成但后端仍运行 → 重发 already running"的陈旧状态。
   * 不传 employeeId 时恢复所有员工的活跃会话（后台任务的输出同样不能丢）。
   * 传 conversationId 时只恢复指定会话（任务页打开其他窗口发起的运行中任务）。
   */
  async function reconcileRunningStreams(employeeId?: string, conversationId?: string) {
    let sessions: Array<{ sessionId: string; employeeId?: string; conversationId?: string }> = []
    try {
      sessions = await window.electronAPI.llm.listActiveSessions(employeeId)
    } catch {
      return
    }
    if (!Array.isArray(sessions) || sessions.length === 0) return
    for (const s of sessions) {
      if (!s.conversationId) continue
      if (conversationId && s.conversationId !== conversationId) continue
      // 已跟踪的活跃流跳过（正常运行时由 sendMessage 建立，无需重建）；
      // 仍接入并回放一次，补齐注册流状态前可能错过的增量（序号去重保证幂等）
      const already = Array.from(streamStatesRef.current.values())
        .some(ss => ss.conversationId === s.conversationId && ss.isStreaming)
      if (already) {
        await attachAndReplaySession(s.sessionId)
        continue
      }
      if (reconcilingSessionsRef.current.has(s.sessionId)) continue
      reconcilingSessionsRef.current.add(s.sessionId)

      try {
        const ownerId = s.employeeId || employeeId
        rememberConversationOwner(s.conversationId, ownerId)

        // 运行中会话的历史以 DB 为准：其他窗口（小秘书）可能在会话开始前写入了新的用户追问，
        // 本窗口缓存未必有这条消息。DB 条数不少于缓存时覆盖缓存，否则保留缓存（含尚未落库的本地消息）。
        // 占位消息只写缓存不落库：流式过程中的内容不持久化，若把 isStreaming 占位写进 DB，
        // 事件再丢失（见下方监听注册）就会留下一条永远"生成中"的空消息
        const cache = ownerId ? getOrCreateEmployeeMessagesCache(ownerId) : resolveConvCache(s.conversationId)
        let base = cache.get(s.conversationId)
        try {
          const fullConv = await window.electronAPI.conversation.get(s.conversationId)
          const fromDb = ((JSON.parse(fullConv?.messages_json || '[]') as MessageWithThought[]) || []).map(m => ensureSegments(m))
          if (fromDb.length > 0 && fromDb.length >= (base?.length || 0)) base = fromDb
          // 顺带恢复模型绑定：其他窗口（小秘书）发起的任务不在本窗口对话列表里，
          // 打开任务时据此还原它实际使用的模型
          if (!_persistentDefaultModels.has(s.conversationId)) {
            const dbModel = parseConvDefaultModel(fullConv)
            if (dbModel) _persistentDefaultModels.set(s.conversationId, dbModel)
          }
        } catch {
          if (base === undefined) base = []
        }
        if (!base) base = []
        // 已有流式占位时复用；否则若最后一条就是助手消息，也沿用它（小秘书后台运行会持续把过程
        // 落库，打开任务时要接着这条消息继续写，而不是新建一条空占位）。
        // 最后一条是用户消息时不复用，避免把输出写到上一轮已完成的回复上。
        const lastMsg = base[base.length - 1]
        const existingPlaceholder = base.find(m => m.role === 'assistant' && m.isStreaming)
          || (lastMsg?.role === 'assistant' && !lastMsg.isError ? lastMsg : undefined)
        const assistantMessageId = existingPlaceholder?.id || `msg_${generateId()}`
        // 新建占位时带上会话绑定的模型，任务结束后消息底部的模型标签才有值
        const boundModel = _persistentDefaultModels.get(s.conversationId)
        const placeholder: MessageWithThought = {
          id: assistantMessageId,
          role: 'assistant',
          content: '',
          timestamp: Date.now(),
          isStreaming: true,
          segments: [],
          ...(boundModel ? { comparisonProviderId: boundModel.providerId, comparisonModelId: boundModel.modelId } : {}),
        }
        if (!existingPlaceholder) {
          setConvMessages(s.conversationId, [...base, placeholder])
        } else {
          // 复用后台已落库的助手消息：标记为流式，后续增量继续写进同一条消息
          setConvMessages(s.conversationId, base.map(m => (
            m.id === assistantMessageId ? { ...m, isStreaming: true } : m
          )))
        }

        streamStatesRef.current.set(s.sessionId, {
          isStreaming: true,
          conversationId: s.conversationId,
          assistantMessageId,
          // 复用的消息可能已有段，计数器从已有数量起算，避免新段 id 与历史段冲突
          segCounter: existingPlaceholder?.segments?.length || 0,
          toolCallCounter: existingPlaceholder?.segments?.filter(x => x.type === 'tool_call').length || 0,
          runCounter: existingPlaceholder?.segments?.filter(x => x.type === 'delegation').length || 0,
          groupSeq: 0,
        })
        if (s.conversationId === activeConversationIdRef.current) {
          setIsStreaming(true)
          isStreamingRef.current = true
        }

        // 注册流状态后再接入并回放历史事件：补齐接入前已产生的思考、工具调用与正文
        await attachAndReplaySession(s.sessionId)

        // 恢复子会话运行卡片：历史事件未覆盖到的既有 run 从后端事件日志补齐（合并而非覆盖已有段），
        // 重载后该 run 的后续事件流仍会实时注入（useStreamListeners.onRunEvent）
        if (streamStatesRef.current.has(s.sessionId)) {
          try {
            const runs = await window.electronAPI.llm.listActiveRuns({ parentConversationId: s.conversationId }) as any[]
            if (Array.isArray(runs) && runs.length > 0) {
              const convCache = resolveConvCache(s.conversationId)
              const cached = convCache.get(s.conversationId)
              const target = cached?.find(m => m.id === assistantMessageId)
              if (cached && target) {
                const existingSegs = target.segments || []
                const missingRuns = runs.filter((run: any) =>
                  run?.runId &&
                  (!run.parentSessionId || run.parentSessionId === s.sessionId) &&
                  !findRunSegment(existingSegs, run.runId)
                )
                if (missingRuns.length > 0) {
                  const segs: MessageSegment[] = missingRuns.map((run: any, i: number) => {
                    const log: Array<{ eventType: string; data: any }> = run.eventLog || []
                    const startEv = log.find(e => e.eventType === 'start')
                    const isActiveRun = run.status === 'running' || run.status === 'queued'
                    // 记录里带错误的 completed 视为失败：子任务中途出错时不能显示为已完成
                    const settledStatus = run.status === 'completed' && run.error ? 'failed' : run.status
                    return {
                      type: 'delegation',
                      id: `${assistantMessageId}_run_rec_${i}_${run.runId}`,
                      runId: run.runId,
                      delegationId: run.runId,
                      targetEmployeeId: startEv?.data?.targetEmployeeId || run.employeeId,
                      targetEmployeeName: startEv?.data?.targetEmployeeName || run.employeeName || t('workbench.delegationUnknown'),
                      targetAvatarType: startEv?.data?.targetAvatarType || run.employeeAvatarType,
                      instruction: startEv?.data?.instruction || run.instruction,
                      delegationStatus: isActiveRun ? 'streaming' as const : ((settledStatus || 'streaming') as MessageSegment['delegationStatus']),
                      subSegments: recoverSubSegmentsFromLog(log, run.runId),
                      isToolComplete: false,
                      // 恢复的委托段默认折叠，用户可手动展开
                      collapsed: true,
                      timestamp: Date.now(),
                    }
                  })
                  const updated = cached.map(m => (
                    m.id === assistantMessageId ? { ...m, segments: [...(m.segments || []), ...segs] } : m
                  ))
                  setConvMessages(s.conversationId, updated)
                }
              }
            }
          } catch { /* 子会话恢复失败不阻断主管会话恢复 */ }
        }
      } finally {
        reconcilingSessionsRef.current.delete(s.sessionId)
      }
    }
  }

  /**
   * 断线重连后原地恢复，替代整页刷新：
   * 1) 对本地仍在跟踪的流式会话逐个接入并回放历史事件，补齐断线期间错过的增量与结束事件；
   * 2) 恢复本地未跟踪但后端仍在运行的会话（其他窗口发起）；
   * 3) 后端已结束且历史已淘汰的残留会话，以 DB 落库结果为准收尾。
   */
  resyncAfterReconnectRef.current = async () => {
    if (resyncInFlightRef.current) return
    resyncInFlightRef.current = true
    try {
      const trackedSessions = Array.from(streamStatesRef.current.keys())
      for (const sessionId of trackedSessions) {
        await attachAndReplaySession(sessionId)
      }
      await reconcileRunningStreams()
      // 断线期间其他端可能新建/更新了任务，同步刷新当前员工会话列表
      if (id) {
        try { await refreshConversationList() } catch { /* ignore */ }
      }
      const stale = Array.from(streamStatesRef.current.entries())
      if (stale.length > 0) {
        let activeIds = new Set<string>()
        try {
          const active = await window.electronAPI.llm.listActiveSessions()
          activeIds = new Set(
            (Array.isArray(active) ? active : [])
              .map((s: any) => String(s?.sessionId || ''))
              .filter(Boolean),
          )
        } catch {
          return
        }
        for (const [sessionId, state] of stale) {
          if (activeIds.has(sessionId)) continue
          streamStatesRef.current.delete(sessionId)
          const convStillStreaming = Array.from(streamStatesRef.current.values())
            .some(s => s.conversationId === state.conversationId && s.isStreaming)
          if (convStillStreaming) continue
          try {
            const fullConv = await window.electronAPI.conversation.get(state.conversationId)
            const raw = JSON.parse(fullConv?.messages_json || '[]')
            const msgs = (Array.isArray(raw) ? raw : []).map((m: MessageWithThought) => ensureSegments(m))
            if (msgs.length > 0) {
              const paging = { hasOlder: false, oldestSeq: 0, total: msgs.length }
              pagingRef.current = paging
              _persistentPaging.set(state.conversationId, paging)
              rememberFullMessages(state.conversationId, msgs)
              setConvMessages(state.conversationId, clearStaleStreamingState(msgs))
            }
          } catch { /* 拉取失败保留现有缓存 */ }
        }
        const activeConvId = activeConversationIdRef.current
        const streaming = !!activeConvId && Array.from(streamStatesRef.current.values())
          .some(s => s.conversationId === activeConvId && s.isStreaming)
        setIsStreaming(streaming)
        isStreamingRef.current = streaming
      }
    } finally {
      resyncInFlightRef.current = false
    }
  }

  useEffect(() => {
    if (id) {
      _visibleEmployeeId = id
      // 切换 conversationMessagesRef 指向当前员工的消息缓存
      // 旧员工的缓存保留在 _persistentMessagesByEmployee 中，切回时直接命中
      conversationMessagesRef.current = getOrCreateEmployeeMessagesCache(id)

      if (getPersistentEmployeeId() && getPersistentEmployeeId() !== id) {
        // 切换员工：重置可见状态，避免上一个员工的对话界面残留
        setEmployee(null)
        setMessages([])
        setActiveConversationId(null)
        activeConversationIdRef.current = null
        setIsStreaming(false)
        isStreamingRef.current = false
        setAllConversations([])
        setLoadingConversationId(null)
        inputDraftRef.current = ''
        inputModelsRef.current = []
        inputDefaultModelRef.current = null
        setInputDefaultModelState(null)
        // 重置 pendingMessage 与延迟发送，避免跨员工串扰
        setPendingMessage(null)
        setPendingHighPermission(false)
        pendingSendMicrotaskRef.current = false
        // 重置 initializedRef，让新员工走完整的 selectConversation/startNewConversation 流程
        initializedRef.current = false

        // 不中断仍在运行的任务：后端应持续自动运行（全局监听按 sessionId 路由到所属员工缓存）。
        // 因此不再 abort 流式会话、不再清理监听器/清空 _persistentStreamStates，
        // 切回该员工时根据流式状态恢复 UI，避免运行中的任务被主动中断。
      }
      setPersistentEmployeeId(id)
      initVersionRef.current++
      initEmployee()
    }
    return () => {
      // 保存当前活动对话 ID 到缓存，供下次 initEmployee 直接恢复
      if (activeConversationIdRef.current) {
        _persistentActiveConvId.set(id!, activeConversationIdRef.current)
        if (activeConvIdStorageKey) {
          localStorage.setItem(activeConvIdStorageKey, activeConversationIdRef.current)
        }
      }
      if (_visibleEmployeeId === id) _visibleEmployeeId = null
    }
  }, [id])

  /**
   * 其他窗口（小秘书）在同一个任务上发起会话时：
   * 本窗口若正打开该任务，先从 DB 同步已落库的消息（小秘书会先写用户追问），
   * 再接入运行中会话，后续增量由统一流监听写入同一个助手消息。
   * 发起窗口不会收到该广播，避免自己刷新自己。
   */
  const syncExternalSessionRef = useRef<(conversationId: string) => void>(() => {})
  syncExternalSessionRef.current = (conversationId: string) => {
    if (conversationId !== activeConversationIdRef.current) return
    const tracked = Array.from(streamStatesRef.current.values())
      .some(s => s.conversationId === conversationId && s.isStreaming)
    if (tracked) return
    void (async () => {
      try {
        const fullConv = await window.electronAPI.conversation.get(conversationId)
        if (fullConv && conversationId === activeConversationIdRef.current) {
          const msgs = (JSON.parse(fullConv.messages_json || '[]') as MessageWithThought[]).map(m => ensureSegments(m))
          // 外部窗口会话同步拿到的是全量历史：同时更新分页状态
          const paging = { hasOlder: false, oldestSeq: 0, total: msgs.length }
          pagingRef.current = paging
          _persistentPaging.set(conversationId, paging)
          setHasOlderMessages(false)
          setTotalMessageCount(msgs.length)
          rememberFullMessages(conversationId, msgs)
          setConvMessages(conversationId, msgs)
        }
      } catch { /* 拉取失败时仍接入流，至少保证后续输出可见 */ }
      await reconcileRunningStreams(undefined, conversationId)
    })()
  }

  useEffect(() => {
    const off = window.electronAPI.llm.onSessionStarted?.(({ conversationId }) => {
      if (conversationId) syncExternalSessionRef.current(conversationId)
    })
    return () => { off?.() }
  }, [])

  // 员工信息变更（如更换头像）：实时刷新当前员工元数据，避免需重启才生效
  useEffect(() => {
    if (!id) return
    const employeeId = id
    const off = window.electronAPI.employee.onChanged(async () => {
      try {
        const latest = await window.electronAPI.employee.get(employeeId)
        if (!latest || employeeId !== _visibleEmployeeId) return
        // 必须写入新对象：MessageList 按引用比较 memo，原地修改不会触发重渲染
        _persistentEmployeeData.set(employeeId, latest)
        setEmployee(latest)
      } catch { /* 刷新失败时保留旧数据 */ }
    })
    return () => { off?.() }
  }, [id])

  const initEmployee = async () => {
    const version = initVersionRef.current
    try {
      // === 增量式加载策略 ===
      // 核心原则：先让 UI 响应（显示框架），再填充数据（显示内容）
      // 避免同步恢复大量缓存数据导致 React 渲染阻塞、UI 冻结

      const cachedEmployee = _persistentEmployeeData.get(id!)
      const cachedConvList = _persistentConvList.get(id!)
      const cachedActiveConvId = _persistentActiveConvId.get(id!)

      // 阶段 1：立即恢复轻量状态（侧边栏可见、员工信息可见）
      if (cachedEmployee) setEmployee(cachedEmployee)
      if (cachedConvList) setAllConversations(cachedConvList)

      const hasFullCache = cachedEmployee && cachedConvList && cachedActiveConvId

      if (hasFullCache && !initializedRef.current) {
        // 从缓存 convList 恢复所有对话的 contextStats
        const restoredStatsFromCache: Record<string, any> = {}
        for (const conv of cachedConvList) {
          if ((conv as any).context_stats_json) {
            try {
              const stats = JSON.parse((conv as any).context_stats_json)
              if (stats && typeof stats === 'object') {
                restoredStatsFromCache[conv.id] = stats
              }
            } catch {
              // JSON 解析失败忽略
            }
          }
        }
        // 持久化内存缓存优先级最高（真空期 onDone 更新可能只写入了这里）
        for (const [cid, s] of _persistentContextStats) {
          if (s && typeof s === 'object') restoredStatsFromCache[cid] = s
        }
        if (Object.keys(restoredStatsFromCache).length > 0) {
          setContextStats(prev => ({ ...prev, ...restoredStatsFromCache }))
        }

        // 缓存完整：先设 loading（显示转圈圈），再异步恢复消息
        initializedRef.current = true
        if (skipAutoInit) {
          // 任务模式：不自动恢复上次对话，由外部页面控制
        } else {
        setActiveConversationId(cachedActiveConvId)
        activeConversationIdRef.current = cachedActiveConvId
        setLoadingConversationId(cachedActiveConvId)
        // 恢复该对话的草稿与模型选择
        inputDraftRef.current = _persistentDrafts.get(cachedActiveConvId) || ''
        inputModelsRef.current = _persistentModels.get(cachedActiveConvId) || []
        const convData = cachedConvList.find((c: Conversation) => c.id === cachedActiveConvId)
        inputDefaultModelRef.current = _persistentDefaultModels.get(cachedActiveConvId) || (convData ? parseConvDefaultModel(convData) : null) || null
        setInputDefaultModelState(inputDefaultModelRef.current)
        // 恢复该对话绑定的资料库合集（优先内存缓存，其次 DB 持久化），避免上一个任务的合集选择串扰
        const kbIds = _persistentCollectionIds.get(cachedActiveConvId) || (convData ? parseConvCollectionIds(convData) : [])
        setSelectedCollectionIds(kbIds)
        if (convData) {
          setMinimalMode(!!(convData as any).minimal_mode)
        }
        // 让 UI 先渲染（侧边栏 + 转圈圈），下一个微任务再填充消息
        await new Promise<void>(resolve => setTimeout(resolve, 0))
        if (version !== initVersionRef.current) {
          // 版本不匹配：新一次 initEmployee 已启动，清除本次 loading 避免永久转圈
          setLoadingConversationId(prev => prev === cachedActiveConvId ? null : prev)
          return
        }

        const msgsCache = conversationMessagesRef.current
        const cachedMsgs = msgsCache.get(cachedActiveConvId)
        if (cachedMsgs !== undefined) {
          // 缓存命中：从内存恢复，无需 IPC；大对话渲染放到 transition 中保持可交互
          const cachedPaging = _persistentPaging.get(cachedActiveConvId) || { hasOlder: false, oldestSeq: null, total: cachedMsgs.length }
          pagingRef.current = cachedPaging
          setHasOlderMessages(cachedPaging.hasOlder)
          startTransition(() => {
            setMessages(cachedMsgs)
            setLoadingConversationId(null)
          })
          const hasActiveStream = Array.from(streamStatesRef.current.values())
            .some(s => s.conversationId === cachedActiveConvId && s.isStreaming)
          setIsStreaming(hasActiveStream)
          isStreamingRef.current = hasActiveStream
        } else {
          // 消息未缓存：走 selectConversation 加载（已有 loading 状态）
          selectConversation(cachedActiveConvId)
        }
        } // end skipAutoInit else
      }

      // 阶段 2：后台静默刷新最新数据
      const [result, rawConvList] = await Promise.all([
        window.electronAPI.employee.get(id!),
        window.electronAPI.conversation.list({ employee_id: id! })
      ])
      if (version !== initVersionRef.current) {
        setLoadingConversationId(prev => prev === cachedActiveConvId ? null : prev)
        return
      }
      // IPC 失败时主进程返回 { error }，这里统一归一化为数组，避免下游迭代崩溃
      const convList = Array.isArray(rawConvList) ? rawConvList : []

      _persistentEmployeeData.set(id!, result)
      _persistentConvList.set(id!, convList)
      setEmployee(result)
      startTransition(() => setAllConversations(convList))
      // 记录会话归属员工：后台运行任务的流事件据此写回正确缓存
      for (const conv of convList) rememberConversationOwner(conv.id, id!)

      // 从 convList 恢复各对话绑定的默认模型（仅本会话未显式设置过的）
      for (const conv of convList) {
        if (_persistentDefaultModels.has(conv.id)) continue
        const dbModel = parseConvDefaultModel(conv)
        if (dbModel) _persistentDefaultModels.set(conv.id, dbModel)
      }
      // 当前激活对话若尚未恢复模型（selectConversation 早于 convList 加载），从缓存补齐
      if (activeConversationIdRef.current && !inputDefaultModelRef.current) {
        const dbModel = _persistentDefaultModels.get(activeConversationIdRef.current)
        if (dbModel) {
          inputDefaultModelRef.current = dbModel
          setInputDefaultModelState(dbModel)
        }
      }

      // 从 convList 恢复各对话绑定的资料库合集（仅本会话未显式设置过的）
      for (const conv of convList) {
        if (_persistentCollectionIds.has(conv.id)) continue
        const dbIds = parseConvCollectionIds(conv)
        if (dbIds.length > 0) _persistentCollectionIds.set(conv.id, dbIds)
      }
      // 当前激活对话若尚未恢复合集（selectConversation 早于 convList 加载），从缓存补齐
      if (activeConversationIdRef.current) {
        const cachedIds = _persistentCollectionIds.get(activeConversationIdRef.current)
        if (cachedIds) setSelectedCollectionIds(cachedIds)
      }

      // 从 convList 恢复所有对话的 contextStats
      const restoredStats: Record<string, any> = {}
      for (const conv of convList) {
        if ((conv as any).context_stats_json) {
          try {
            const stats = JSON.parse((conv as any).context_stats_json)
            if (stats && typeof stats === 'object') {
              restoredStats[conv.id] = stats
            }
          } catch {
            // JSON 解析失败忽略
          }
        }
      }
      // 持久化内存缓存优先级最高（真空期 onDone 更新可能先于 DB 查询到达）
      for (const [cid, s] of _persistentContextStats) {
        if (s && typeof s === 'object') restoredStats[cid] = s
      }
      if (Object.keys(restoredStats).length > 0) {
        setContextStats(prev => ({ ...prev, ...restoredStats }))
      }

      loadProviders()

      // 首次初始化（无缓存）：选择对话
      if (!hasFullCache && !initializedRef.current) {
        initializedRef.current = true
        if (skipAutoInit) {
          // 任务模式：由外部页面控制对话选择，不自动选择或新建
        } else {
          const savedConvId = activeConvIdStorageKey ? localStorage.getItem(activeConvIdStorageKey) : null
          if (convList.length > 0) {
            const targetConv = savedConvId ? convList.find((c: Conversation) => c.id === savedConvId) : null
            selectConversation(targetConv ? savedConvId! : convList[0].id)
          } else {
            await startNewConversation()
          }
        }
      }
    } catch {
      if (version !== initVersionRef.current) {
        // 版本不匹配时也要清除 loading
        setLoadingConversationId(null)
        return
      }
      setEmployee(null)
      setLoadingConversationId(null)
    }
    // 重建后端仍在运行、但前端已丢失跟踪的流式会话（renderer 重载/异常导致）。
    // 必须在 initEmployee 完成对话/消息恢复后再执行，避免与 selectConversation 的加载竞态。
    // 不传 employeeId：其他员工的后台任务同样需要恢复，否则它们的输出会被整体丢弃。
    if (version === initVersionRef.current) {
      reconcileRunningStreams().catch(() => {})
    }
  }

  useEffect(() => {
    return () => {
      // 清理未执行的延迟发送，避免卸载后触发 setState（B#7）
      pendingSendMicrotaskRef.current = false
      const entries: [string, MessageWithThought[]][] = []
      for (const entry of conversationMessagesRef.current.entries()) {
        entries.push(entry as [string, MessageWithThought[]])
      }
      for (const [convId, msgs] of entries) {
        // 分页视图只持有最近一页：整段回写会覆盖更早历史，必须跳过；
        // 完整会话（缓存即全量）仍按原逻辑兜底落库
        if (!isConversationComplete(convId)) continue
        if (!msgs || msgs.length === 0) continue
        if (msgs.some((m: MessageWithThought) => m.isStreaming)) continue
        const full = fullMessagesCache.get(convId) || msgs

        window.electronAPI.conversation.update({
          id: convId,
          messages_json: JSON.stringify(full),
        }).catch(() => {})
      }
    }
  }, [])

  const { setupGlobalListeners, replaySessionEvents } = useStreamListeners({
    streamStatesRef,
    conversationMessagesRef,
    activeConversationIdRef,
    activeConvIdStorageKey,
    updateConvMessages,
    setIsStreaming,
    isStreamingRef,
    updateConvLastMessageAt,
    onConversationSettled: (convId) => {
      // 当前激活会话由输入框自身在流式结束时续发；这里只处理已切走的会话，
      // 避免用户在回复结束后切到其他任务时排队消息一直不触发
      if (convId === activeConversationIdRef.current) return
      flushQueuedRef.current(convId)
    },
    onContextStats: (convId, stats) => {
      _persistentContextStats.set(convId, stats)
      setContextStats(prev => ({ ...prev, [convId]: stats }))
      window.electronAPI.conversation.update({
        id: convId,
        context_stats_json: JSON.stringify(stats),
      }).catch(() => {})
    },
  })

  const setupGlobalListenersRef = useRef(setupGlobalListeners)
  setupGlobalListenersRef.current = setupGlobalListeners
  replaySessionEventsRef.current = replaySessionEvents

  useEffect(() => {
    // 浏览器直连模式下断线重连不刷新页面：原地回放会话事件并恢复流式状态
    const onReconnected = () => { void resyncAfterReconnectRef.current() }
    window.addEventListener(REMOTE_RECONNECTED_EVENT, onReconnected)
    return () => { window.removeEventListener(REMOTE_RECONNECTED_EVENT, onReconnected) }
  }, [])

  useEffect(() => {
    // 无条件注册全局流监听：渲染进程重建后模块级流状态为空，
    // 若按 hasActiveStream/清理函数是否存在来判断会漏注册，
    // 导致 reconcile 恢复的后台任务事件全部被丢弃、LLM 输出不可见
    setupGlobalListenersRef.current()

    const savedConvId = activeConvIdStorageKey ? localStorage.getItem(activeConvIdStorageKey) : null
    if (!savedConvId) return

    const hasActiveStream = Array.from(streamStatesRef.current.values()).some(s => s.conversationId === savedConvId && s.isStreaming)

    // 仅更新 ref，不调用 setMessages/setActiveConversationId
    // initEmployee 是消息恢复的唯一入口，避免双轮渲染
    activeConversationIdRef.current = savedConvId

    if (hasActiveStream) {
      setIsStreaming(true)
    }
  }, [])

  const refreshConversationList = async () => {
    try {
      const result = await window.electronAPI.conversation.list({ employee_id: id! })
      const convList = Array.isArray(result) ? result : []
      if (id) _persistentConvList.set(id, convList)
      startTransition(() => setAllConversations(convList))
    } catch {
    }
  }

  const loadMoreConversations = () => {
    setDisplayedCount(prev => prev + CONVERSATION_PAGE_SIZE)
  }

  const handleConversationListScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const target = e.target as HTMLDivElement
    if (target.scrollHeight - target.scrollTop <= target.clientHeight + SCROLL_BOTTOM_THRESHOLD_PX) {
      if (conversations.length < allConversations.length) {
        loadMoreConversations()
      }
    }
  }

  const startNewConversation = async (opts?: {
    message?: string
    images?: string[]
    models?: Array<{ providerId: string; modelId: string }>
    highPermission?: boolean
    /** 用户指定的工作区目录（新建任务时选择），缺省使用自动创建的任务目录 */
    workspacePath?: string
  }): Promise<string | null> => {
    if (isCreatingConversation || !id) return null
    setIsCreatingConversation(true)
    try {
      const result = await window.electronAPI.conversation.create({
        employee_id: id!,
        title: defaultConversationTitle(),
        minimal_mode: minimalMode,
        ...(opts?.workspacePath
          ? { workspace_path: opts.workspacePath, workspace_mode: 'custom' as const }
          : {}),
      })
      const convId = (result as Conversation).id
      rememberConversationOwner(convId, id)
      setActiveConversationId(convId)
      activeConversationIdRef.current = convId
      setActiveWorkbenchConversation(convId)
      setMessages([])
      setConvMessages(convId, [])
      // 新会话没有历史：标记为完整并重置分页
      markConversationComplete(convId)
      rememberFullMessages(convId, [])
      pagingRef.current = { hasOlder: false, oldestSeq: null, total: 0 }
      _persistentPaging.set(convId, pagingRef.current)
      setHasOlderMessages(false)
      setTotalMessageCount(0)
      setIsStreaming(false)
      isStreamingRef.current = false
      inputDraftRef.current = ''
      inputModelsRef.current = []
      if (selectedLlmProviderId) {
        inputDefaultModelRef.current = { providerId: selectedLlmProviderId, modelId: selectedLlmModelId }
        _persistentDefaultModels.set(convId, inputDefaultModelRef.current)
        setInputDefaultModelState(inputDefaultModelRef.current)
        // 新对话绑定默认模型持久化到 DB，切换任务/重启后仍恢复各自模型
        window.electronAPI.conversation.update({
          id: convId,
          default_model_json: JSON.stringify(inputDefaultModelRef.current),
        }).catch(() => {})
      } else {
        inputDefaultModelRef.current = null
        setInputDefaultModelState(null)
      }
      // 新对话绑定资料库合集持久化到 DB（新任务模式选中的合集作为该任务的知识检索范围）
      if (selectedCollectionIds.length > 0) {
        _persistentCollectionIds.set(convId, selectedCollectionIds)
        window.electronAPI.conversation.update({
          id: convId,
          collection_ids_json: JSON.stringify(selectedCollectionIds),
        }).catch(() => {})
      }
      forceScrollToBottom()

      refreshConversationList()

      // 优先使用参数传递的消息（避免 React state 异步更新导致丢失），fallback 到 state（兼容其他场景）
      const msgContent = opts?.message ?? pendingMessage
      const msgImages = opts?.images
      const msgModels = opts?.models
      const msgHighPermission = opts?.highPermission ?? pendingHighPermission
      // 完全允许（任务级高权限）：新任务首条消息带该模式时登记到新会话，保证后续消息持续生效
      if (msgHighPermission) useTaskPermissionStore.getState().enable(convId)

      if (msgContent || (msgImages && msgImages.length > 0)) {
        setPendingMessage(null)
        setPendingHighPermission(false)
        pendingSendMicrotaskRef.current = true
        Promise.resolve().then(() => {
          if (!pendingSendMicrotaskRef.current) return
          pendingSendMicrotaskRef.current = false
          sendMessage(convId, msgContent || '', msgImages, msgModels, { highPermission: msgHighPermission })
        })
      }

      return convId
    } catch {
      setPendingMessage(null)
      setPendingHighPermission(false)
      return null
    } finally {
      setIsCreatingConversation(false)
    }
  }

  const [loadingConversationId, setLoadingConversationId] = useState<string | null>(null)
  // 历史分页：首屏只加载最近一页，滚动到顶部时继续向前补载
  const [hasOlderMessages, setHasOlderMessages] = useState(false)
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false)
  const [totalMessageCount, setTotalMessageCount] = useState(0)
  const pagingRef = useRef<{ hasOlder: boolean; oldestSeq: number | null; total: number }>({ hasOlder: false, oldestSeq: null, total: 0 })
  const loadingOlderRef = useRef(false)

  /** 向上补载一页更早的消息 */
  const loadOlderMessages = useCallback(async () => {
    const convId = activeConversationIdRef.current
    const paging = pagingRef.current
    if (!convId || loadingOlderRef.current || !paging.hasOlder || paging.oldestSeq === null) return
    loadingOlderRef.current = true
    setLoadingOlderMessages(true)
    try {
      const page = await window.electronAPI.conversation.loadOlder({
        id: convId,
        before_seq: paging.oldestSeq,
        limit: CONVERSATION_MESSAGE_PAGE_SIZE,
      })
      if (activeConversationIdRef.current !== convId) return
      const older = (page?.messages || []).map((m: MessageWithThought) => patchMissingCompletedAt(ensureSegments(m)))
      const existing = resolveConvCache(convId).get(convId) || []
      const existingIds = new Set(existing.map(m => m.id))
      const prepended = [...older.filter((m: MessageWithThought) => !existingIds.has(m.id)), ...existing]
      const nextPaging = {
        hasOlder: !!page?.hasOlder,
        oldestSeq: page?.oldestSeq ?? null,
        total: page?.total ?? prepended.length,
      }
      pagingRef.current = nextPaging
      _persistentPaging.set(convId, nextPaging)
      setHasOlderMessages(nextPaging.hasOlder)
      setTotalMessageCount(nextPaging.total)
      setConvMessages(convId, prepended)
    } finally {
      loadingOlderRef.current = false
      setLoadingOlderMessages(false)
    }
  }, [])

  const selectConversation = async (convId: string) => {
    selectConvVersionRef.current++
    const version = selectConvVersionRef.current
    rememberConversationOwner(convId, id)
    setActiveConversationId(convId)
    activeConversationIdRef.current = convId
    setActiveWorkbenchConversation(convId)

    setIsComparisonMode(false)
    setComparisonMessageIds([])

    const hasActiveStream = Array.from(streamStatesRef.current.values()).some(s => s.conversationId === convId && s.isStreaming)
    setIsStreaming(hasActiveStream)
    isStreamingRef.current = hasActiveStream

    // 切换对话时同步恢复该对话的草稿与模型选择，避免显示上一个对话的输入内容/模型
    inputDraftRef.current = _persistentDrafts.get(convId) || ''
    inputModelsRef.current = _persistentModels.get(convId) || []
    // 优先内存缓存（本会话最新选择），其次 DB 持久化的 default_model_json，保证跨任务/重启隔离
    const cachedDefaultModel = _persistentDefaultModels.get(convId)
    const defaultModelConvData = allConversations.find(c => c.id === convId)
    inputDefaultModelRef.current = cachedDefaultModel || parseConvDefaultModel(defaultModelConvData) || null
    setInputDefaultModelState(inputDefaultModelRef.current)
    // 切换对话时恢复该对话绑定的资料库合集（优先内存缓存，其次 DB 持久化），避免上一个任务的合集选择串扰
    const cachedKbIds = _persistentCollectionIds.get(convId)
    const collectionConvData = allConversations.find(c => c.id === convId)
    if (cachedKbIds) {
      setSelectedCollectionIds(cachedKbIds)
    } else {
      const dbIds = collectionConvData ? parseConvCollectionIds(collectionConvData) : []
      setSelectedCollectionIds(dbIds)
      if (dbIds.length > 0) _persistentCollectionIds.set(convId, dbIds)
    }

    const cachedMsgs = conversationMessagesRef.current.get(convId)
    if (cachedMsgs !== undefined) {
      // 缓存命中：先显示 loading（转圈圈），让 UI 先响应，
      // 再在下一个微任务填充消息，避免同步渲染大量消息导致 UI 冻结
      setLoadingConversationId(convId)
      setMessages([])
      const convData = allConversations.find(c => c.id === convId)
      if (convData) {
        setMinimalMode(!!(convData as any).minimal_mode)
        // 从 convList 恢复 contextStats，优先使用持久化内存缓存（真空期数据不丢失）
        const persistentStats = _persistentContextStats.get(convId)
        if (persistentStats && typeof persistentStats === 'object') {
          setContextStats(prev => ({ ...prev, [convId]: persistentStats }))
        } else {
          try {
            if ((convData as any).context_stats_json) {
              const savedStats = JSON.parse((convData as any).context_stats_json)
              if (savedStats && typeof savedStats === 'object') {
                setContextStats(prev => ({ ...prev, [convId]: savedStats }))
              }
            }
          } catch {
            // JSON 解析失败忽略
          }
        }
      }
      const cachedPaging = _persistentPaging.get(convId) || { hasOlder: false, oldestSeq: null, total: cachedMsgs.length }
      pagingRef.current = cachedPaging
      setHasOlderMessages(cachedPaging.hasOlder)
      setTotalMessageCount(cachedPaging.total)
      await new Promise<void>(resolve => setTimeout(resolve, 0))
      if (version !== selectConvVersionRef.current) return
      // 消息渲染是切换任务的主要耗时：放到 transition 中，渲染可被用户操作打断，
      // 避免一次性同步渲染大量消息导致输入/悬停无响应
      startTransition(() => {
        setMessages(cachedMsgs)
        setLoadingConversationId(null)
      })
      // 切换任务直接定位到底部，不做平滑滚动
      forceScrollToBottom('auto')
      // 该任务可能仍在其他窗口（小秘书 / 独立窗口）运行：接入会话后继续接收流式输出
      reconcileRunningStreams(undefined, convId).catch(() => {})
      return
    }

    const loadingStart = Date.now()
    setLoadingConversationId(convId)
    setMessages([])

    let view: any = null
    try {
      // 只取最近一页消息：切换成本与会话历史长度无关（更早历史滚动补载）
      view = await window.electronAPI.conversation.openView({ id: convId, limit: CONVERSATION_MESSAGE_PAGE_SIZE })
    } catch {
      if (version !== selectConvVersionRef.current) {
        setLoadingConversationId(prev => prev === convId ? null : prev)
        return
      }
      conversationMessagesRef.current.set(convId, [])
      pagingRef.current = { hasOlder: false, oldestSeq: null, total: 0 }
      _persistentPaging.set(convId, pagingRef.current)
      setHasOlderMessages(false)
      setTotalMessageCount(0)
      setLoadingConversationId(null)
      const convData = allConversations.find(c => c.id === convId)
      if (convData) {
        setMinimalMode(!!(convData as any).minimal_mode)
      }
      return
    }

    if (version !== selectConvVersionRef.current) {
      setLoadingConversationId(prev => prev === convId ? null : prev)
      return
    }

    const convMeta = view?.conversation || {}
    setMinimalMode(!!convMeta.minimal_mode)
    // 其他窗口（小秘书）创建的任务本窗口对话列表未必已刷新：模型绑定直接从会话记录恢复
    if (!cachedDefaultModel) {
      const dbModel = parseConvDefaultModel(convMeta)
      if (dbModel) {
        inputDefaultModelRef.current = dbModel
        setInputDefaultModelState(dbModel)
        _persistentDefaultModels.set(convId, dbModel)
      }
    }
    // 恢复 contextStats，优先使用持久化内存缓存（真空期数据不丢失）
    const persistentStats = _persistentContextStats.get(convId)
    if (persistentStats && typeof persistentStats === 'object') {
      setContextStats(prev => ({ ...prev, [convId]: persistentStats }))
    } else {
      try {
        if (convMeta.context_stats_json) {
          const savedStats = JSON.parse(convMeta.context_stats_json)
          if (savedStats && typeof savedStats === 'object') {
            setContextStats(prev => ({ ...prev, [convId]: savedStats }))
          }
        }
      } catch {
        // JSON 解析失败忽略
      }
    }

    const rawPage: MessageWithThought[] = Array.isArray(view?.messages) ? view.messages : []

    // 合并 ensureSegments + patchMissingCompletedAt 为单次遍历
    // 无活跃流时一并清理残留流式标记（重启/中断后 DB 里可能留下空的"生成中"消息）
    // 分片执行：超长会话时主动让出主线程，保证输入/悬停不被整段阻塞
    const normalized: MessageWithThought[] = []
    const completed = await forEachChunked(rawPage, (m) => {
      const patched = patchMissingCompletedAt(ensureSegments(m))
      normalized.push(hasActiveStream ? patched : clearStaleStreamingState([patched])[0])
    }, { aborted: () => version !== selectConvVersionRef.current })
    if (!completed) {
      setLoadingConversationId(prev => prev === convId ? null : prev)
      return
    }

    // 修复结果按单条消息回写：分页视图不能整段替换，否则会丢掉更早的历史
    rawPage.forEach((raw, index) => {
      const next = normalized[index]
      if (next && next !== raw) {
        window.electronAPI.conversation.upsertMessage({ id: convId, message: next }).catch(() => {})
      }
    })

    const paging = {
      hasOlder: !!view?.hasOlder,
      oldestSeq: view?.oldestSeq ?? null,
      total: view?.total ?? normalized.length,
    }
    pagingRef.current = paging
    _persistentPaging.set(convId, paging)
    setHasOlderMessages(paging.hasOlder)
    setTotalMessageCount(paging.total)
    if (!paging.hasOlder) markConversationComplete(convId)

    resolveConvCache(convId).set(convId, normalized)

    if (version !== selectConvVersionRef.current) {
      setLoadingConversationId(prev => prev === convId ? null : prev)
      return
    }

    const elapsed = Date.now() - loadingStart
    if (elapsed < MIN_LOADING_DISPLAY_MS) {
      await new Promise(resolve => setTimeout(resolve, MIN_LOADING_DISPLAY_MS - elapsed))
      if (version !== selectConvVersionRef.current) {
        setLoadingConversationId(prev => prev === convId ? null : prev)
        return
      }
    }
    startTransition(() => {
      setMessages(normalized)
      setLoadingConversationId(null)
    })
    // 切换任务直接定位到底部，不做平滑滚动
    forceScrollToBottom('auto')
    const convData = allConversations.find(c => c.id === convId)
    if (convData) {
      setMinimalMode(!!(convData as any).minimal_mode)
    }
    // 该任务可能仍在其他窗口（小秘书 / 独立窗口）运行：接入会话后继续接收流式输出
    reconcileRunningStreams(undefined, convId).catch(() => {})
  }

  /** 中止指定对话的所有活跃流式会话，确保后端 agent signal 被置为 aborted */
  const abortConvStreams = async (convId: string) => {
    const streamEntries = Array.from(streamStatesRef.current.entries()).filter(([, s]) => s.conversationId === convId)
    for (const [sessionId, ss] of streamEntries) {
      ss.isStreaming = false
      // 不删除 streamState，让后端 onDone 接管清理并写入 tokenUsage（与 handleStop 一致），
      // 避免消息停留在 isStreaming 状态导致按钮/用量不显示
      try { await window.electronAPI.llm.abortChat(sessionId) } catch { /* ignore */ }
    }
  }

  const deleteConversation = async (convId: string, e?: React.MouseEvent) => {
    e?.stopPropagation()
    try {
      await abortConvStreams(convId)
      deleteConvMessages(convId)
      _persistentDrafts.delete(convId)
      _persistentModels.delete(convId)
      _persistentDefaultModels.delete(convId)
      _persistentCollectionIds.delete(convId)
      _persistentContextStats.delete(convId)
      _persistentPaging.delete(convId)
      fullMessagesCache.delete(convId)
      completeConversations.delete(convId)
      clearChatQueue(convId)

      await window.electronAPI.conversation.delete(convId)
      setAllConversations((prev) => prev.filter((c) => c.id !== convId))
      if (activeConversationId === convId) {
        setActiveConversationId(null)
        activeConversationIdRef.current = null
        setMessages([])
        setIsStreaming(false)
        inputDraftRef.current = ''
        inputModelsRef.current = []
        inputDefaultModelRef.current = null
        setInputDefaultModelState(null)
      }
      message.success(t('workbench.deleteSuccess'))
    } catch {
      message.error(t('workbench.deleteFailed'))
    }
  }

  const deleteSelectedConversations = async (convIds: string[]) => {
    try {
      for (const convId of convIds) {
        await abortConvStreams(convId)
        deleteConvMessages(convId)
        _persistentDrafts.delete(convId)
        _persistentModels.delete(convId)
        _persistentDefaultModels.delete(convId)
      _persistentCollectionIds.delete(convId)
      _persistentContextStats.delete(convId)
        _persistentPaging.delete(convId)
        fullMessagesCache.delete(convId)
        completeConversations.delete(convId)
        clearChatQueue(convId)
        await window.electronAPI.conversation.delete(convId)
      }
      setAllConversations((prev) => prev.filter((c) => !convIds.includes(c.id)))
      if (convIds.includes(activeConversationId || '')) {
        setActiveConversationId(null)
        setMessages([])
        setIsStreaming(false)
        inputDraftRef.current = ''
        inputModelsRef.current = []
        inputDefaultModelRef.current = null
        setInputDefaultModelState(null)
      }
      message.success(t('workbench.deleteSuccess'))
    } catch {
      message.error(t('workbench.deleteFailed'))
    }
  }

  const deleteAllConversations = async () => {
    if (!id) return
    try {
      // 仅中止并清理属于当前员工对话的流式会话：
      // streamStatesRef 是模块级共享（按 sessionId 索引），无差别 abort/clear
      // 会误伤其他员工后台自动续跑的会话（其占位消息将永久卡在 isStreaming）
      const currentConvIds = new Set(allConversations.map(c => c.id))
      for (const [sessionId, ss] of streamStatesRef.current) {
        if (currentConvIds.has(ss.conversationId) && ss.isStreaming) {
          ss.isStreaming = false
          try { await window.electronAPI.llm.abortChat(sessionId) } catch { /* ignore */ }
        }
      }
      for (const [sessionId, ss] of streamStatesRef.current) {
        if (currentConvIds.has(ss.conversationId)) {
          streamStatesRef.current.delete(sessionId)
        }
      }
      conversationMessagesRef.current.clear()
      // 清理当前员工所有对话的草稿
      for (const conv of allConversations) {
        _persistentDrafts.delete(conv.id)
        _persistentModels.delete(conv.id)
        _persistentDefaultModels.delete(conv.id)
        _persistentCollectionIds.delete(conv.id)
        _persistentContextStats.delete(conv.id)
        clearChatQueue(conv.id)
      }

      await window.electronAPI.conversation.deleteAll(id)
      setAllConversations([])
      setActiveConversationId(null)
      activeConversationIdRef.current = null
      setMessages([])
      setIsStreaming(false)
      inputDraftRef.current = ''
      inputModelsRef.current = []
      inputDefaultModelRef.current = null
      setInputDefaultModelState(null)
      message.success(t('workbench.clearAllSuccess'))
    } catch {
      message.error(t('workbench.clearAllFailed'))
    }
  }

  /**
   * 将对话移动到其他数字员工名下。
   * - 调用后端 updateConversation 更新 employee_id（FTS 索引同步）
   * - 从当前员工对话列表移除
   * - 若是当前激活对话，清空消息区
   */
  const moveConversation = async (convId: string, targetEmployeeId: string): Promise<boolean> => {
    if (!convId || !targetEmployeeId) return false
    try {
      await abortConvStreams(convId)
      deleteConvMessages(convId)
      _persistentDrafts.delete(convId)
      _persistentModels.delete(convId)
      _persistentDefaultModels.delete(convId)
      _persistentCollectionIds.delete(convId)

      await window.electronAPI.conversation.update({ id: convId, employee_id: targetEmployeeId })
      setAllConversations((prev) => prev.filter((c) => c.id !== convId))
      if (activeConversationId === convId) {
        setActiveConversationId(null)
        activeConversationIdRef.current = null
        setMessages([])
        setIsStreaming(false)
        inputDraftRef.current = ''
        inputModelsRef.current = []
        inputDefaultModelRef.current = null
        setInputDefaultModelState(null)
      }
      message.success(t('workbench.moveConversationSuccess'))
      return true
    } catch {
      message.error(t('workbench.moveConversationFailed'))
      return false
    }
  }

  const startEditTitle = (conv: Conversation, e: React.MouseEvent) => {
    e.stopPropagation()
    setEditingConversationId(conv.id)
    setEditingTitle(conv.title || t('workbench.defaultConvTitle', { date: dayjs(conv.created_at * 1000).format('MM/DD HH:mm') }))
  }

  const saveEditTitle = async () => {
    if (!editingConversationId || !editingTitle.trim()) {
      setEditingConversationId(null)
      return
    }
    try {
      await window.electronAPI.conversation.update({
        id: editingConversationId,
        title: editingTitle.trim()
      })
      setAllConversations((prev) =>
        prev.map((c) =>
          c.id === editingConversationId
            ? { ...c, title: editingTitle.trim() }
            : c
        )
      )
      message.success(t('workbench.renameSuccess'))
    } catch {
      message.error(t('workbench.renameFailed'))
    } finally {
      setEditingConversationId(null)
    }
  }

  const cancelEditTitle = () => {
    setEditingConversationId(null)
  }

  const handleEditKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      saveEditTitle()
    } else if (e.key === 'Escape') {
      cancelEditTitle()
    }
  }

  const generateConversationTitle = async (conversationId: string, userContent: string) => {
    const title = await requestConversationTitle(conversationId, userContent)
    if (!title) return
    setAllConversations((prev) =>
      prev.map((c) => (c.id === conversationId ? { ...c, title } : c))
    )
    // 通知外部页面（任务列表）刷新，让新标题立即可见
    window.dispatchEvent(new CustomEvent('conversation-title-updated', {
      detail: { conversationId, title },
    }))
  }

  const handleSend = async (content: string, images?: string[], models?: Array<{ providerId: string; modelId: string }>, options?: { highPermission?: boolean; workspacePath?: string }) => {
    const trimmedContent = content.trim()
    if (!trimmedContent && (!images || images.length === 0)) return

    const currentConvId = activeConversationId
    if (!currentConvId) {
      if (isCreatingConversation) return
      // 直接传参数给 startNewConversation，避免 React state 异步更新导致消息丢失
      await startNewConversation({
        message: trimmedContent,
        images,
        models,
        highPermission: !!options?.highPermission,
        workspacePath: options?.workspacePath,
      })
      return
    }

    // 防重发：既查流式状态，也查 isStreamingRef——IPC 返回 sessionId 前的窗口期
    // streamState 尚未注册，仅查 streamStatesRef 时 Enter 可重复触发并发两条流。
    // 置位后由 sendMessage 内部（成功流结束/失败 catch）复位
    const hasActiveStream = Array.from(streamStatesRef.current.values()).some(s => s.conversationId === currentConvId && s.isStreaming)
    if (hasActiveStream || isStreamingRef.current) return

    isStreamingRef.current = true
    // 发送新消息时强制回到底部：即使用户正在上滚浏览历史，也要展示新消息与后续回复
    // 用 'auto' 立即定位，避免平滑动画被流式新增内容打断而停在半途
    forceScrollToBottom('auto')
    await sendMessage(currentConvId, trimmedContent, images, models, { highPermission: !!options?.highPermission })
    // sendMessage 发起失败（未进入流）的路径在其 catch 中复位；此处同步兜底
    // （按当前对话过滤：其他员工后台续跑流不应阻止本对话复位）
    const stillStreaming = Array.from(streamStatesRef.current.values())
      .some(s => s.conversationId === currentConvId && s.isStreaming)
    if (!stillStreaming) {
      isStreamingRef.current = false
    }
  }

  // 实际执行模型：优先当前对话绑定的默认模型（输入框模型按钮），其次员工级默认/第一个 provider
  // 保证发送/重发/编辑重发/压缩使用与输入框显示一致的模型
  const resolveExecModel = () => {
    const bound = inputDefaultModelRef.current
    const providerId = bound?.providerId || selectedLlmProviderId || providers[0]?.id
    const modelId = bound?.modelId || selectedLlmModelId || undefined
    return { providerId: providerId || '', modelId }
  }

  /** 仅按当前激活会话的流式状态刷新 UI 标记：后台会话失败/结束不能误关当前会话的发送状态 */
  const syncActiveStreamingFlag = () => {
    const activeId = activeConversationIdRef.current
    const active = !!activeId && Array.from(streamStatesRef.current.values())
      .some(s => s.conversationId === activeId && s.isStreaming)
    setIsStreaming(active)
    if (!active) isStreamingRef.current = false
  }

  const sendMessage = async (
    convId: string,
    content: string,
    images?: string[],
    models?: Array<{ providerId: string; modelId: string }>,
    options?: {
      highPermission?: boolean
      /** 后台续发队列时按目标会话的配置发送，避免串用当前激活会话的资料库/执行模式/模型 */
      collectionIds?: string[]
      minimalMode?: boolean
      execModel?: { providerId: string; modelId?: string }
    },
  ) => {
    const targetConvId = convId || activeConversationIdRef.current
    if (!targetConvId) return

    if (!content.trim() && (!images || images.length === 0)) return

    const highPermission = !!options?.highPermission

    const hasActiveStream = Array.from(streamStatesRef.current.values()).some(s => s.conversationId === targetConvId && s.isStreaming)
    if (hasActiveStream) return

    rememberConversationOwner(targetConvId, id)
    setupGlobalListeners()

    // 发送需要完整历史（构建 LLM 上下文）：多页会话在此一次性补齐
    const currentMsgs = await ensureFullMessages(targetConvId)

    if (currentMsgs.length === 0) {
      generateConversationTitle(targetConvId, content).catch(() => {})
    }

    const userMessage: MessageWithThought = {
      id: `msg_${generateId()}`,
      role: 'user',
      content,
      images,
      timestamp: Date.now(),
    }

    const updatedMessagesRef = [...currentMsgs, userMessage]
    setConvMessages(targetConvId, updatedMessagesRef)
    rememberFullMessages(targetConvId, updatedMessagesRef)
    pagingRef.current = { hasOlder: false, oldestSeq: 0, total: updatedMessagesRef.length }
    _persistentPaging.set(targetConvId, pagingRef.current)
    if (targetConvId === activeConversationIdRef.current) {
      setHasOlderMessages(false)
      setTotalMessageCount(updatedMessagesRef.length)
    }

    const lastMsgTime = Math.floor(Date.now() / 1000)
    // 只追加这一条用户消息，避免整段会话重新序列化与传输
    window.electronAPI.conversation.appendMessage({
      id: targetConvId,
      message: userMessage,
      last_message_at: lastMsgTime,
    }).catch(() => {})
    updateConvLastMessageAt(targetConvId, lastMsgTime)

    const targetModels = models && models.length > 0 ? models : null

    if (targetModels) {
      const assistantIds: string[] = []
      for (const sel of targetModels) {
        const assistantMessageId = `msg_${generateId()}`
        assistantIds.push(assistantMessageId)
        const assistantMessage: MessageWithThought = {
          id: assistantMessageId,
          role: 'assistant',
          content: '',
          timestamp: Date.now(),
          isStreaming: true,
          segments: [],
          comparisonProviderId: sel.providerId,
          comparisonModelId: sel.modelId,
        }
        updateConvMessages(targetConvId, (prev) => [...prev, assistantMessage])
        window.electronAPI.conversation.appendMessage({ id: targetConvId, message: assistantMessage }).catch(() => {})
        const cachedFull = fullMessagesCache.get(targetConvId) || updatedMessagesRef
        rememberFullMessages(targetConvId, [...cachedFull, assistantMessage])
      }

      if (targetConvId === activeConversationIdRef.current) {
        setIsStreaming(true)
        isStreamingRef.current = true
      }

      // 单个模型的发起（IPC 返回 sessionId 后注册 streamState，
      // 发起窗口期由 handleSend 的 isStreamingRef 守卫兜底防重发）
      const startOne = async (sel: { providerId: string; modelId: string }, assistantMessageId: string) => {
        const streamState: ConversationStreamState = {
          isStreaming: true,
          conversationId: targetConvId,
          assistantMessageId,
          segCounter: 0,
          toolCallCounter: 0,
          runCounter: 0,
          groupSeq: 0,
        }
        try {
          const messageHistory = buildEnrichedHistory(
            updatedMessagesRef
          )

          const result = await window.electronAPI.llm.employeeChatStream({
            employee_id: id!,
            provider_id: sel.providerId,
            model_id: sel.modelId,
            messages: messageHistory,
            use_skills: true,
            collection_ids: options?.collectionIds ?? selectedCollectionIds,
            enable_thinking: enableThinking,
            conversation_id: targetConvId,
            minimal_mode: options?.minimalMode ?? minimalMode,
            high_permission: highPermission,
          })

          if (result?.sessionId) {
            streamStatesRef.current.set(result.sessionId, streamState)
            // 首包事件可能先于 IPC 响应到达而被丢弃：接入并回放已产生的事件
            void attachAndReplaySession(result.sessionId)
          }
        } catch (err) {
          streamState.isStreaming = false
          finalizeFailedStreamStart(targetConvId, assistantMessageId, err)
          const anyStreaming = Array.from(streamStatesRef.current.values()).some(s => s.conversationId === targetConvId && s.isStreaming)
          if (!anyStreaming) {
            syncActiveStreamingFlag()
          }
        }
      }

      // 多模型对比并行发起：原 for 内 await 串行启动 N 个模型，对比耗时 N 倍
      await Promise.all(targetModels.map((sel, idx) => startOne(sel, assistantIds[idx])))

      if (targetConvId === activeConversationIdRef.current && assistantIds.length > 0) {
        setIsComparisonMode(true)
        setComparisonMessageIds(assistantIds)
      }
    } else {
      const { providerId, modelId } = options?.execModel ?? resolveExecModel()
      if (!providerId) {
        message.warning(t('workbench.noLlmProvider'))
        return
      }

      const assistantMessageId = `msg_${generateId()}`
      const assistantMessage: MessageWithThought = {
        id: assistantMessageId,
        role: 'assistant',
        content: '',
        timestamp: Date.now(),
        isStreaming: true,
        segments: [],
        comparisonProviderId: providerId,
        comparisonModelId: modelId,
      }
      updateConvMessages(targetConvId, (prev) => [...prev, assistantMessage])
      window.electronAPI.conversation.appendMessage({ id: targetConvId, message: assistantMessage }).catch(() => {})
      rememberFullMessages(targetConvId, [...(fullMessagesCache.get(targetConvId) || updatedMessagesRef), assistantMessage])

      if (targetConvId === activeConversationIdRef.current) {
        setIsStreaming(true)
        isStreamingRef.current = true
      }

      const streamState: ConversationStreamState = {
        isStreaming: true,
        conversationId: targetConvId,
        assistantMessageId,
        segCounter: 0,
        toolCallCounter: 0,
        runCounter: 0,
        groupSeq: 0,
      }

      try {
        const messageHistory = buildEnrichedHistory(updatedMessagesRef)

        const result = await window.electronAPI.llm.employeeChatStream({
          employee_id: id!,
          provider_id: providerId,
          model_id: modelId,
          messages: messageHistory,
          use_skills: true,
          collection_ids: options?.collectionIds ?? selectedCollectionIds,
          enable_thinking: enableThinking,
          conversation_id: targetConvId,
          minimal_mode: options?.minimalMode ?? minimalMode,
          high_permission: highPermission,
        })

        if (result?.sessionId) {
          streamStatesRef.current.set(result.sessionId, streamState)
          // 首包事件可能先于 IPC 响应到达而被丢弃：接入并回放已产生的事件
          void attachAndReplaySession(result.sessionId)
        }
      } catch (err) {
        streamState.isStreaming = false
        finalizeFailedStreamStart(targetConvId, assistantMessageId, err)
        syncActiveStreamingFlag()
      }
    }
  }

  /**
   * 续发某会话的待发送队列：该会话回复结束时即使用户已切到其他任务也要自动发出，
   * 按目标会话自己的模型/资料库/执行模式发送，避免串用当前激活会话的配置。
   */
  const flushQueuedForConversation = (convId: string) => {
    // 归属其他员工的会话由其对应的员工上下文续发，这里不越权发送
    if (_conversationOwner.get(convId) !== id) return
    const hasActiveStream = Array.from(streamStatesRef.current.values())
      .some(s => s.conversationId === convId && s.isStreaming)
    if (hasActiveStream) return
    const next = getChatQueue(convId)[0]
    if (!next) return

    const convData = allConversations.find(c => c.id === convId)
    const bound = _persistentDefaultModels.get(convId) || parseConvDefaultModel(convData)
    const execModel = {
      providerId: bound?.providerId || selectedLlmProviderId || providers[0]?.id || '',
      modelId: bound?.modelId || selectedLlmModelId || undefined,
    }
    // 无法确定模型时保留队列，等用户回到该会话时由输入框续发
    if (next.models.length === 0 && !execModel.providerId) return

    const item = takeChatMessage(convId)
    if (!item) return
    void sendMessage(convId, item.content, item.images, item.models, {
      highPermission: !!item.options?.highPermission,
      collectionIds: _persistentCollectionIds.get(convId) ?? (convData ? parseConvCollectionIds(convData) : undefined),
      minimalMode: convData ? !!(convData as any).minimal_mode : undefined,
      execModel,
    })
  }
  flushQueuedRef.current = flushQueuedForConversation

  const handleCopy = async (content: string) => {
    try {
      await navigator.clipboard.writeText(content)
      message.success(t('common.copied'))
    } catch { message.error(t('common.copyFailed')) }
  }

  const handleDeleteMessage = async (msgId: string) => {
    const convId = activeConversationIdRef.current
    if (!convId) return
    const hasActiveStream = Array.from(streamStatesRef.current.values()).some(s => s.conversationId === convId && s.isStreaming)
    if (hasActiveStream) return
    try {
      const currentMsgs = await ensureFullMessages(convId)
      const msgIndex = currentMsgs.findIndex((m) => m.id === msgId)
      const newMessages = currentMsgs.filter((m) => m.id !== msgId)
      if (msgIndex !== -1 && currentMsgs[msgIndex].role === 'user') {
        const followingAssistant = currentMsgs[msgIndex + 1]
        if (followingAssistant && followingAssistant.role === 'assistant') {
          newMessages.splice(newMessages.indexOf(followingAssistant), 1)
        }
      }
      rememberFullMessages(convId, newMessages)
      setConvMessages(convId, newMessages)
      await window.electronAPI.conversation.update({
        id: convId,
        messages_json: JSON.stringify(newMessages),
        message_count: newMessages.length,
      })
      message.success(t('common.deleted'))
    } catch {
      message.error(t('common.deleteFailed'))
    }
  }

  /**
   * 提交消息变更并启动流式生成（M8 提取的共享流程）。
   * 三个重新生成场景（重新生成 / 切换模型重新生成 / 编辑后重发）共享：
   * 持久化消息 → 注册全局监听 → 标记流式状态 → 启动 employeeChatStream → 异常清理。
   * 调用方负责构建 newMessages、解析 providerId/modelId、计算上下文消息切片。
   */
  const commitAndStartStream = async (
    convId: string,
    newMessages: MessageWithThought[],
    contextMessages: MessageWithThought[],
    assistantMessageId: string,
    providerId: string,
    modelId: string | undefined,
    initialCounters?: Partial<Pick<ConversationStreamState, 'segCounter' | 'toolCallCounter' | 'runCounter' | 'groupSeq'>>,
  ) => {
    setConvMessages(convId, newMessages)
    rememberFullMessages(convId, newMessages)
    await window.electronAPI.conversation.update({
      id: convId,
      messages_json: JSON.stringify(newMessages),
      last_message_at: Math.floor(Date.now() / 1000),
    })

    setupGlobalListeners()
    setIsStreaming(true)
    isStreamingRef.current = true

    const streamState: ConversationStreamState = {
      isStreaming: true,
      conversationId: convId,
      assistantMessageId,
      segCounter: initialCounters?.segCounter ?? 0,
      toolCallCounter: initialCounters?.toolCallCounter ?? 0,
      runCounter: initialCounters?.runCounter ?? 0,
      groupSeq: initialCounters?.groupSeq ?? 0,
    }

    try {
      const messageHistory = buildEnrichedHistory(contextMessages)
      const result = await window.electronAPI.llm.employeeChatStream({
        employee_id: id!,
        provider_id: providerId,
        model_id: modelId || undefined,
        messages: messageHistory,
        use_skills: true,
        collection_ids: selectedCollectionIds,
        enable_thinking: enableThinking,
        conversation_id: convId,
        minimal_mode: minimalMode,
      })

      if (result?.sessionId) {
        streamStatesRef.current.set(result.sessionId, streamState)
        // 首包事件可能先于 IPC 响应到达而被丢弃：接入并回放已产生的事件
        void attachAndReplaySession(result.sessionId)
      }
    } catch (err) {
      streamState.isStreaming = false
      for (const [sid, ss] of streamStatesRef.current) {
        if (ss === streamState) {
          streamStatesRef.current.delete(sid)
          break
        }
      }
      // 发起即失败：占位消息就地收尾为错误态，避免永远停在"生成中"
      finalizeFailedStreamStart(convId, assistantMessageId, err)
      setIsStreaming(false)
      isStreamingRef.current = false
    }
  }

  const handleRegenerate = async (msgId: string) => {
    const convId = activeConversationIdRef.current
    if (!convId) return
    const hasActiveStream = Array.from(streamStatesRef.current.values()).some(s => s.conversationId === convId && s.isStreaming)
    if (hasActiveStream) return
    const currentMsgs = await ensureFullMessages(convId)
    const msgIndex = currentMsgs.findIndex((m) => m.id === msgId)
    if (msgIndex === -1) return

    const targetMsg = currentMsgs[msgIndex]
    if (targetMsg.role !== 'assistant') return

    const { providerId, modelId } = resolveExecModel()
    if (!providerId) {
      message.warning(t('workbench.noLlmProvider'))
      return
    }

    const existingBranches = targetMsg.branches || []
    const currentBranch: MessageBranch = {
      content: targetMsg.content,
      segments: targetMsg.segments,
      thought: targetMsg.thought,
      tokenUsage: targetMsg.tokenUsage,
      isError: targetMsg.isError,
      comparisonProviderId: targetMsg.comparisonProviderId,
      comparisonModelId: targetMsg.comparisonModelId,
    }
    const allBranches = [...existingBranches, currentBranch]
    const newBranchIndex = allBranches.length

    const newMessages = [...currentMsgs]
    newMessages[msgIndex] = {
      ...targetMsg,
      branches: allBranches,
      activeBranchIndex: newBranchIndex,
      content: '',
      thought: '',
      segments: [],
      isStreaming: true,
      isError: false,
      tokenUsage: undefined,
      comparisonProviderId: providerId,
      comparisonModelId: modelId,
    }

    await commitAndStartStream(
      convId,
      newMessages,
      newMessages.slice(0, msgIndex),
      msgId,
      providerId,
      modelId,
    )
  }

  /**
   * 出错重试：重新发起失败的那一次 LLM 请求（原地续跑）。
   * agent 循环上下文仍保留在主进程内存中，这里只回滚该次请求的残缺输出并重新挂上
   * 原会话的事件流；续跑后的事件继续落到同一条助手消息，流程与未出错时完全一致。
   */
  const handleRetryMessage = async (msgId: string) => {
    const convId = activeConversationIdRef.current
    if (!convId) return false
    const hasActiveStream = Array.from(streamStatesRef.current.values()).some(s => s.conversationId === convId && s.isStreaming)
    if (hasActiveStream) return false

    const currentMsgs = await ensureFullMessages(convId)
    const msgIndex = currentMsgs.findIndex((m) => m.id === msgId)
    // 只有末尾消息能原地续跑（后面已有新内容时上下文已不匹配）
    if (msgIndex < 0 || msgIndex !== currentMsgs.length - 1) return false
    const targetMsg = currentMsgs[msgIndex]
    if (targetMsg.role !== 'assistant' || !targetMsg.isError) return false

    const sessionId = targetMsg.failedSessionId
    if (!sessionId) {
      message.warning(t('workbench.retryUnavailable'))
      return false
    }

    // 回滚失败请求的残缺输出：续跑等价于该请求没有发生过
    const rollback = rollbackFailedAttempt(targetMsg.segments, targetMsg.failedRequestSegStart)
    const retriedMsg: MessageWithThought = {
      ...targetMsg,
      content: rollback.content,
      segments: rollback.segments,
      isStreaming: true,
      isError: false,
      isAborted: false,
      failedSessionId: undefined,
      failedRequestSegStart: undefined,
    }

    const newMessages = [...currentMsgs]
    newMessages[msgIndex] = retriedMsg

    const persist = (msgs: MessageWithThought[]) => {
      const ts = Math.floor(Date.now() / 1000)
      window.electronAPI.conversation.update({
        id: convId,
        messages_json: JSON.stringify(msgs),
        message_count: msgs.length,
        last_message_at: ts,
      }).catch(() => {})
      updateConvLastMessageAt(convId, ts)
    }

    setConvMessages(convId, newMessages)
    persist(newMessages)
    clearLlmRequestSegStart(msgId)

    setupGlobalListeners()
    streamStatesRef.current.set(sessionId, {
      isStreaming: true,
      conversationId: convId,
      assistantMessageId: msgId,
      ...nextStreamCounters(msgId, rollback.segments),
    })
    setIsStreaming(true)
    isStreamingRef.current = true

    const restoreFailedState = () => {
      streamStatesRef.current.delete(sessionId)
      const restored = [...newMessages]
      restored[msgIndex] = targetMsg
      setConvMessages(convId, restored)
      persist(restored)
      setIsStreaming(false)
      isStreamingRef.current = false
    }

    try {
      const res = await window.electronAPI.llm.resumeEmployeeChatStream(convId)
      if (!res?.success) {
        // 可续跑状态已失效（应用重启/被新对话取代）：恢复错误态，不产生额外动作
        restoreFailedState()
        message.warning(t('workbench.retryUnavailable'))
        return false
      }
      void attachAndReplaySession(sessionId)
      return true
    } catch (err) {
      restoreFailedState()
      console.error('Failed to resume chat:', err)
      message.warning(t('workbench.retryUnavailable'))
      return false
    }
  }

  const handleSwitchModelRegenerate = async (msgId: string, providerId: string, modelId: string) => {
    const convId = activeConversationIdRef.current
    if (!convId) return
    const hasActiveStream = Array.from(streamStatesRef.current.values()).some(s => s.conversationId === convId && s.isStreaming)
    if (hasActiveStream) return
    if (!providerId || !modelId) return

    const currentMsgs = await ensureFullMessages(convId)
    const msgIndex = currentMsgs.findIndex((m) => m.id === msgId)
    if (msgIndex === -1) return

    const targetMsg = currentMsgs[msgIndex]
    if (targetMsg.role !== 'assistant') return

    const existingBranches = targetMsg.branches || []
    const currentBranch: MessageBranch = {
      content: targetMsg.content,
      segments: targetMsg.segments,
      thought: targetMsg.thought,
      tokenUsage: targetMsg.tokenUsage,
      isError: targetMsg.isError,
      comparisonProviderId: targetMsg.comparisonProviderId,
      comparisonModelId: targetMsg.comparisonModelId,
    }
    const allBranches = [...existingBranches, currentBranch]
    const newBranchIndex = allBranches.length

    const newMessages = [...currentMsgs]
    newMessages[msgIndex] = {
      ...targetMsg,
      branches: allBranches,
      activeBranchIndex: newBranchIndex,
      content: '',
      thought: '',
      segments: [],
      isStreaming: true,
      isError: false,
      tokenUsage: undefined,
      comparisonProviderId: providerId,
      comparisonModelId: modelId,
    }

    await commitAndStartStream(
      convId,
      newMessages,
      newMessages.slice(0, msgIndex),
      msgId,
      providerId,
      modelId,
    )
  }

  const handleEditAndResubmit = async (msgId: string, newContent: string) => {
    const convId = activeConversationIdRef.current
    if (!convId) return
    const hasActiveStream = Array.from(streamStatesRef.current.values()).some(s => s.conversationId === convId && s.isStreaming)
    if (hasActiveStream) return
    if (!newContent.trim()) return

    const currentMsgs = await ensureFullMessages(convId)
    const msgIndex = currentMsgs.findIndex((m) => m.id === msgId)
    if (msgIndex === -1) return

    const targetMsg = currentMsgs[msgIndex]

    const { providerId, modelId } = resolveExecModel()
    if (!providerId) {
      message.warning(t('workbench.noLlmProvider'))
      return
    }

    const editedUserMsg: MessageWithThought = {
      ...targetMsg,
      content: newContent.trim(),
      timestamp: Date.now(),
    }

    const assistantMsgIndex = msgIndex + 1
    const existingAssistantMsg = currentMsgs[assistantMsgIndex]
    let assistantMessageId: string

    const newMessages = [...currentMsgs]
    newMessages[msgIndex] = editedUserMsg

    if (existingAssistantMsg && existingAssistantMsg.role === 'assistant') {
      const existingBranches = existingAssistantMsg.branches || []
      const currentBranch: MessageBranch = {
        content: existingAssistantMsg.content,
        segments: existingAssistantMsg.segments,
        thought: existingAssistantMsg.thought,
        tokenUsage: existingAssistantMsg.tokenUsage,
        isError: existingAssistantMsg.isError,
        comparisonProviderId: existingAssistantMsg.comparisonProviderId,
        comparisonModelId: existingAssistantMsg.comparisonModelId,
      }
      const allBranches = [...existingBranches, currentBranch]
      const newBranchIndex = allBranches.length

      assistantMessageId = existingAssistantMsg.id
      newMessages[assistantMsgIndex] = {
        ...existingAssistantMsg,
        branches: allBranches,
        activeBranchIndex: newBranchIndex,
        content: '',
        thought: '',
        segments: [],
        isStreaming: true,
        isError: false,
        tokenUsage: undefined,
        comparisonProviderId: providerId,
        comparisonModelId: modelId,
      }
    } else {
      assistantMessageId = `msg_${generateId()}`
      const assistantMessage: MessageWithThought = {
        id: assistantMessageId,
        role: 'assistant',
        content: '',
        timestamp: Date.now(),
        isStreaming: true,
        segments: [],
        comparisonProviderId: providerId,
        comparisonModelId: modelId,
      }
      newMessages.splice(assistantMsgIndex, 0, assistantMessage)
    }

    await commitAndStartStream(
      convId,
      newMessages,
      newMessages.slice(0, assistantMsgIndex),
      assistantMessageId,
      providerId,
      modelId,
    )
  }

  // 草稿更新：同步到当前对话的持久化缓存，切回时能恢复
  // 仅更新 ref，不触发顶层 setState，避免输入时整个页面重渲染
  const setInputDraft = useCallback((value: string) => {
    inputDraftRef.current = value
    const convId = activeConversationIdRef.current
    if (convId) {
      _persistentDrafts.set(convId, value)
    }
  }, [])

  const getInputDraft = useCallback(() => inputDraftRef.current, [])

  // 模型选择更新：同步到当前对话的持久化缓存，切换对话时能恢复各自模型选择
  const setInputModels = useCallback((models: ModelSelection[]) => {
    inputModelsRef.current = models
    const convId = activeConversationIdRef.current
    if (convId) {
      _persistentModels.set(convId, models)
    }
  }, [])

  const getInputModels = useCallback(() => inputModelsRef.current, [])

  // 默认模型更新：绑定到当前对话，各任务独立存储，切换对话时恢复各自默认模型
  const setInputDefaultModel = useCallback((providerId: string, modelId: string) => {
    const value = { providerId, modelId }
    inputDefaultModelRef.current = value
    const convId = activeConversationIdRef.current
    if (convId) {
      _persistentDefaultModels.set(convId, value)
      // 持久化到 DB，保证重启后仍按对话恢复各自的默认模型
      window.electronAPI.conversation.update({
        id: convId,
        default_model_json: JSON.stringify(value),
      }).catch(() => {})
    }
    setInputDefaultModelState(value)
  }, [])

  // 对话模式下资料库合集选择更新：绑定到当前对话，各任务独立存储，切换对话/重启后恢复各自选择
  const setPersistentCollectionIds = useCallback((ids: string[]) => {
    setSelectedCollectionIds(ids)
    const convId = activeConversationIdRef.current
    if (convId) {
      _persistentCollectionIds.set(convId, ids)
      // 持久化到 DB，保证重启/切换任务后仍按对话恢复各自的合集选择
      window.electronAPI.conversation.update({
        id: convId,
        collection_ids_json: JSON.stringify(ids),
      }).catch(() => {})
    }
  }, [setSelectedCollectionIds])

  // 清除当前激活对话（用于新建任务时重置状态，避免新消息发到旧对话）
  const clearActiveConversation = useCallback(() => {
    setActiveConversationId(null)
    activeConversationIdRef.current = null
    setMessages([])
    setIsStreaming(false)
    isStreamingRef.current = false
    inputDraftRef.current = ''
    inputModelsRef.current = []
    inputDefaultModelRef.current = null
    setInputDefaultModelState(null)
    setIsComparisonMode(false)
    setComparisonMessageIds([])
  }, [])

  const handleToggleMinimalMode = useCallback((enabled: boolean) => {
    const convId = activeConversationIdRef.current
    if (!convId) {
      // 新任务模式（无 activeConversationId）：允许切换，值会在创建新对话时使用
      setMinimalMode(enabled)
      return
    }
    // 会话已有消息后不允许再切换执行模式（用总条数判断，避免为判断而拉全量历史）
    if (pagingRef.current.total > 0) return
    setMinimalMode(enabled)
    window.electronAPI.conversation.update({
      id: convId,
      minimal_mode: enabled,
    }).catch(() => {})
  }, [])

  const handleSwitchBranch = async (msgId: string, branchIndex: number) => {
    const convId = activeConversationIdRef.current
    if (!convId) return
    await ensureFullMessages(convId)
    commitMessages(convId, (prev) => prev.map(m => {
      if (m.id !== msgId) return m
      const branches = m.branches || []
      const maxIndex = branches.length
      if (branchIndex < 0 || branchIndex > maxIndex) return m
      return { ...m, activeBranchIndex: branchIndex }
    }))
  }

  // 从消息处创建分支任务：复制到该条（含本条）的所有上下文，复用原任务工作区目录（保持 KV cache 前缀一致）
  const handleBranchMessage = async (msgId: string) => {
    const convId = activeConversationIdRef.current
    if (!convId || !id) return
    // 流式生成中禁止分支，避免复制到未完成占位消息
    const hasActiveStream = Array.from(streamStatesRef.current.values()).some(s => s.conversationId === convId && s.isStreaming)
    if (hasActiveStream) return
    if (isBranchingRef.current) return
    isBranchingRef.current = true

    try {
      const currentMsgs = await ensureFullMessages(convId)
      const branchIndex = currentMsgs.findIndex(m => m.id === msgId)
      if (branchIndex < 0) return
      const prefix = currentMsgs.slice(0, branchIndex + 1).map(stripMessageRuntimeFields)

      let origConv: any = null
      try {
        origConv = await window.electronAPI.conversation.get(convId)
      } catch {}
      if (!origConv) return

      const result = (await window.electronAPI.conversation.create({
        employee_id: id,
        title: t('workbench.branchTitle', { title: origConv.title || '' }),
        minimal_mode: !!origConv.minimal_mode,
        workspace_path: origConv.workspace_path || undefined,
      })) as Conversation
      const newConvId = result.id

      // 继承原任务的默认模型绑定（default_model_json），保证上下文模型一致
      const defaultModelJson = origConv.default_model_json
        || (inputDefaultModelRef.current ? JSON.stringify(inputDefaultModelRef.current) : undefined)
      if (defaultModelJson) {
        _persistentDefaultModels.set(newConvId, JSON.parse(defaultModelJson))
      }
      // 继承原任务的资料库合集绑定（collection_ids_json），保证分支任务检索范围一致
      const collectionIdsJson = origConv.collection_ids_json
        || (selectedCollectionIds.length > 0 ? JSON.stringify(selectedCollectionIds) : undefined)
      if (collectionIdsJson) {
        _persistentCollectionIds.set(newConvId, JSON.parse(collectionIdsJson))
      }
      await window.electronAPI.conversation.update({
        id: newConvId,
        messages_json: JSON.stringify(prefix),
        message_count: prefix.length,
        default_model_json: defaultModelJson,
        collection_ids_json: collectionIdsJson,
        minimal_mode: !!origConv.minimal_mode,
      }).catch(() => {})

      refreshConversationList()
      await selectConversation(newConvId)
      message.success(t('workbench.branchSuccess'))
    } finally {
      isBranchingRef.current = false
    }
  }

  const aggregateComparisonMessages = async (convId: string, msgIds: string[]) => {
    const currentMsgs = await ensureFullMessages(convId)
    const comparisonMsgs = msgIds
      .map(id => currentMsgs.find(m => m.id === id))
      .filter((m): m is MessageWithThought => !!m)

    if (comparisonMsgs.length === 0) return

    const targetMsg = comparisonMsgs[0]
    const branches: MessageBranch[] = comparisonMsgs.slice(1).map(m => ({
      content: m.content,
      segments: m.segments,
      thought: m.thought,
      tokenUsage: m.tokenUsage,
      isError: m.isError,
      comparisonProviderId: m.comparisonProviderId,
      comparisonModelId: m.comparisonModelId,
    }))

    const aggregatedMsg: MessageWithThought = {
      ...targetMsg,
      branches,
      activeBranchIndex: branches.length,
      comparisonProviderId: targetMsg.comparisonProviderId,
      comparisonModelId: targetMsg.comparisonModelId,
    }

    const otherIds = new Set(msgIds.slice(1))
    const newMessages = currentMsgs
      .filter(m => !otherIds.has(m.id))
      .map(m => m.id === targetMsg.id ? aggregatedMsg : m)

    rememberFullMessages(convId, newMessages)
    setConvMessages(convId, newMessages)
    window.electronAPI.conversation.update({
      id: convId,
      messages_json: JSON.stringify(newMessages),
    }).catch(() => {})
  }

  const handleCloseComparison = async () => {
    const convId = activeConversationIdRef.current
    if (!convId) return
    const currentMsgs = await ensureFullMessages(convId)

    const firstId = comparisonMessageIds[0]
    const firstMsg = currentMsgs.find(m => m.id === firstId)

    if (firstMsg?._comparisonBranchMsgs) {
      updateConvMessages(convId, (prev) =>
        prev.map(m => {
          if (m.id !== firstId) return m
          const { _comparisonBranchMsgs, ...rest } = m
          return rest as MessageWithThought
        })
      )
      setIsComparisonMode(false)
      setComparisonMessageIds([])
      return
    }

    const hasStreaming = comparisonMessageIds.some(id => {
      const msg = currentMsgs.find(m => m.id === id)
      return msg?.isStreaming
    })

    if (hasStreaming) {
      setIsComparisonMode(false)
      setComparisonMessageIds([])
      setPendingComparisonAggregation(comparisonMessageIds)
      return
    }

    await aggregateComparisonMessages(convId, comparisonMessageIds)

    setIsComparisonMode(false)
    setComparisonMessageIds([])
  }

  const handleDeleteComparisonMessage = async (msgId: string) => {
    const convId = activeConversationIdRef.current
    if (!convId) return
    const currentMsgs = await ensureFullMessages(convId)

    // 场景1：临时对比（多个独立消息 id）
    if (comparisonMessageIds.length > 1) {
      if (!comparisonMessageIds.includes(msgId) || comparisonMessageIds.length <= 1) return
      const newIds = comparisonMessageIds.filter(id => id !== msgId)
      commitMessages(convId, (prev) => prev.filter(m => m.id !== msgId))
      if (newIds.length <= 1) {
        setIsComparisonMode(false)
        setComparisonMessageIds([])
      } else {
        setComparisonMessageIds(newIds)
      }
      return
    }

    // 场景2：已聚合对比（单 id + _comparisonBranchMsgs）
    const targetMsgId = comparisonMessageIds[0]
    if (!targetMsgId) return
    const targetMsg = currentMsgs.find(m => m.id === targetMsgId)
    if (!targetMsg?._comparisonBranchMsgs) return

    const branchMsgs = targetMsg._comparisonBranchMsgs
    if (branchMsgs.length <= 1) return

    const deleteIndex = branchMsgs.findIndex(m => m.id === msgId)
    if (deleteIndex < 0) return

    const branches = targetMsg.branches || []
    let newBranches: MessageBranch[]
    const { _comparisonBranchMsgs: _omit, ...baseMsg } = targetMsg

    if (deleteIndex < branches.length) {
      newBranches = branches.filter((_, idx) => idx !== deleteIndex)
      let newActiveIndex = baseMsg.activeBranchIndex ?? branches.length
      if (newActiveIndex === deleteIndex) {
        newActiveIndex = newBranches.length
      } else if (newActiveIndex > deleteIndex) {
        newActiveIndex -= 1
      }
      baseMsg.branches = newBranches
      baseMsg.activeBranchIndex = newActiveIndex
    } else {
      // 删除本体，用最后一个 branch 提升为本体
      if (branches.length === 0) return
      const lastBranch = branches[branches.length - 1]
      newBranches = branches.slice(0, -1)
      baseMsg.content = lastBranch.content
      baseMsg.segments = lastBranch.segments
      baseMsg.thought = lastBranch.thought
      baseMsg.tokenUsage = lastBranch.tokenUsage
      baseMsg.isError = lastBranch.isError
      baseMsg.comparisonProviderId = lastBranch.comparisonProviderId
      baseMsg.comparisonModelId = lastBranch.comparisonModelId
      baseMsg.branches = newBranches.length > 0 ? newBranches : undefined
      baseMsg.activeBranchIndex = newBranches.length
    }

    // 只剩一个回复（无 branch）→ 关闭对比，保留为本体
    if (newBranches.length === 0) {
      const finalMsg: MessageWithThought = { ...baseMsg, branches: undefined, activeBranchIndex: undefined }
      commitMessages(convId, (prev) => prev.map(m => m.id === targetMsgId ? finalMsg : m))
      setIsComparisonMode(false)
      setComparisonMessageIds([])
      return
    }

    // 重新生成 _comparisonBranchMsgs
    const newBranchMsgs: MessageWithThought[] = newBranches.map((branch, i) => ({
      ...baseMsg,
      id: `${baseMsg.id}_branch_${i}`,
      content: branch.content,
      segments: branch.segments,
      thought: branch.thought,
      tokenUsage: branch.tokenUsage,
      isError: branch.isError,
      comparisonProviderId: branch.comparisonProviderId,
      comparisonModelId: branch.comparisonModelId,
      branches: undefined,
      activeBranchIndex: undefined,
      isStreaming: false,
      _comparisonBranchMsgs: undefined,
    }))
    newBranchMsgs.push({
      ...baseMsg,
      id: `${baseMsg.id}_branch_${newBranches.length}`,
      branches: undefined,
      activeBranchIndex: undefined,
      _comparisonBranchMsgs: undefined,
    })

    const newTargetMsg: MessageWithThought = { ...baseMsg, _comparisonBranchMsgs: newBranchMsgs }
    commitMessages(convId, (prev) => prev.map(m => m.id === targetMsgId ? newTargetMsg : m))
  }

  useEffect(() => {
    if (!pendingComparisonAggregation || isStreaming) return
    const ids = pendingComparisonAggregation
    setPendingComparisonAggregation(null)
    const convId = activeConversationIdRef.current
    if (!convId) return
    aggregateComparisonMessages(convId, ids)
  }, [isStreaming, pendingComparisonAggregation])

  const handleOpenComparison = (msgId: string) => {
    const convId = activeConversationIdRef.current
    if (!convId) return
    const currentMsgs = conversationMessagesRef.current.get(convId) || []
    const targetMsg = currentMsgs.find(m => m.id === msgId)
    if (!targetMsg || !targetMsg.branches || targetMsg.branches.length === 0) return

    const hasComparisonBranches = targetMsg.branches.some(
      b => b.comparisonProviderId || b.comparisonModelId
    ) || (targetMsg.comparisonProviderId || targetMsg.comparisonModelId)

    if (!hasComparisonBranches) return

    const allBranchMsgs: MessageWithThought[] = []
    for (let i = 0; i < targetMsg.branches.length; i++) {
      const branch = targetMsg.branches[i]
      allBranchMsgs.push({
        ...targetMsg,
        id: `${targetMsg.id}_branch_${i}`,
        content: branch.content,
        segments: branch.segments,
        thought: branch.thought,
        tokenUsage: branch.tokenUsage,
        isError: branch.isError,
        comparisonProviderId: branch.comparisonProviderId,
        comparisonModelId: branch.comparisonModelId,
        branches: undefined,
        activeBranchIndex: undefined,
        isStreaming: false,
      })
    }

    allBranchMsgs.push({
      ...targetMsg,
      id: `${targetMsg.id}_branch_${targetMsg.branches.length}`,
      branches: undefined,
      activeBranchIndex: undefined,
    })

    setIsComparisonMode(true)
    setComparisonMessageIds([msgId])

    updateConvMessages(convId, (prev) =>
      prev.map(m => m.id === msgId ? { ...m, _comparisonBranchMsgs: allBranchMsgs } : m)
    )
  }

  const getComparisonMessages = useCallback((): MessageWithThought[] => {
    const convId = activeConversationIdRef.current
    if (!convId || comparisonMessageIds.length === 0) return []
    const currentMsgs = conversationMessagesRef.current.get(convId) || []

    const firstId = comparisonMessageIds[0]
    const firstMsg = currentMsgs.find(m => m.id === firstId)
    if (firstMsg?._comparisonBranchMsgs) {
      return firstMsg._comparisonBranchMsgs as MessageWithThought[]
    }

    return comparisonMessageIds
      .map(id => currentMsgs.find(m => m.id === id))
      .filter((m): m is MessageWithThought => !!m)
  }, [comparisonMessageIds])

  const handleExportConversation = async (convId?: string) => {
    const targetConvId = convId || activeConversationIdRef.current
    if (!targetConvId) return
    const currentMsgs = await ensureFullMessages(targetConvId)
    if (currentMsgs.length === 0) return

    const lines: string[] = []
    for (const msg of currentMsgs) {
      const role = msg.role === 'user' ? '👤 User' : '🤖 Assistant'
      lines.push(`### ${role}\n`)
      lines.push(msg.content)
      lines.push('')
    }

    const content = lines.join('\n')
    const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `conversation-${targetConvId}.md`
    a.click()
    URL.revokeObjectURL(url)
  }

  const handleStop = async () => {
    const convId = activeConversationIdRef.current
    if (!convId) return
    const activeStreamEntries = Array.from(streamStatesRef.current.entries()).filter(
      ([_, s]) => s.conversationId === convId && s.isStreaming
    )
    for (const [sessionId, streamState] of activeStreamEntries) {
      // 仅标记 isStreaming=false，不删除 streamState，让后端 onDone 接管清理并写入 tokenUsage
      streamState.isStreaming = false
      try {
        await window.electronAPI.llm.abortChat(sessionId)
      } catch (e) { console.error('Failed to abort chat:', e) }
    }
    setIsStreaming(false)
    isStreamingRef.current = false
    if (activeConvIdStorageKey && localStorage.getItem(activeConvIdStorageKey) === convId) {
      localStorage.removeItem(activeConvIdStorageKey)
    }
    updateConvMessages(convId, (prev) =>
      prev.map((m) =>
        m.isStreaming
          ? {
              ...m,
              isStreaming: false,
              segments: (m.segments || []).map(s => {
                if (s.type === 'tool_call' && !s.isToolComplete) {
                  // 用户停止生成时，工具调用可能处于两种中间态：
                  // 1) isToolArgsStreaming=true：LLM 仍在生成参数 JSON
                  // 2) isToolArgsStreaming=false, isToolComplete=false：工具正在执行
                  // 两种情况都需要立即标记为已取消，让 UI 即时停止；
                  // 后端 onDone 到达时 doneCleanup 会写入 tokenUsage（已取消标记不会被覆盖）
                  let parsedArgs = s.toolArgs
                  if (s.isToolArgsStreaming && !parsedArgs && s.toolArgsRaw) {
                    try { parsedArgs = JSON.parse(s.toolArgsRaw) } catch { /* JSON 不完整，保留 raw */ }
                  }
                  return {
                    ...s,
                    isStreaming: false,
                    isToolArgsStreaming: false,
                    isToolComplete: true,
                    toolArgs: parsedArgs,
                    toolError: t('workbench.toolCancelled'),
                    completedAt: s.completedAt || Date.now(),
                    collapsed: true,
                  }
                }
                return { ...s, isStreaming: false }
              }),
            }
          : m
      )
    )
    // 停止后的最终状态由后端 onDone 按单条消息落库（分页视图下不能整段回写）
  }

  // 工具文案与数字员工设置一致（后端工具目录 title），见 utils/tool-display

  const handleToggleSegment = useCallback((msgId: string, segId: string) => {
    const convId = activeConversationIdRef.current
    if (!convId) return

    const branchMatch = msgId.match(/^(.+)_branch_(\d+)$/)
    if (branchMatch) {
      const originalMsgId = branchMatch[1]
      const branchIndex = parseInt(branchMatch[2], 10)
      updateConvMessages(convId, (prev) => prev.map(m => {
        if (m.id !== originalMsgId || !m._comparisonBranchMsgs) return m
        const newBranchMsgs = m._comparisonBranchMsgs.map((bm, idx) => {
          if (idx !== branchIndex || !bm.segments) return bm
          return {
            ...bm,
            segments: bm.segments.map(s =>
              s.id === segId ? { ...s, collapsed: !s.collapsed } : s
            ),
          }
        })
        return { ...m, _comparisonBranchMsgs: newBranchMsgs }
      }))
      return
    }

    updateConvMessages(convId, (prev) => prev.map(m => {
      if (m.id !== msgId) return m

      const activeIdx = m.activeBranchIndex
      const brs = m.branches
      if (brs && brs.length > 0 && activeIdx !== undefined && activeIdx < brs.length) {
        return {
          ...m,
          branches: brs.map((b, i) => {
            if (i !== activeIdx || !b.segments) return b
            return {
              ...b,
              segments: toggleSegmentInTree(b.segments, segId) || b.segments,
            }
          }),
        }
      }

      if (!m.segments) return m

      // delegation 子段折叠：segId 格式为 `${delSegId}__sub__${subSegId}`（可多层嵌套）；
      // 统一按目标段 id 在段树中递归查找，使嵌套子任务卡也能正常展开/收起
      const subMatch = segId.match(/^(.+?)__sub__(.+)$/)
      const targetSegId = subMatch ? subMatch[2] : segId
      const toggled = toggleSegmentInTree(m.segments, targetSegId)
      return toggled ? { ...m, segments: toggled } : m
    }))
  }, [])

  const isConversationStreaming = useCallback((convId: string) => {
    return Array.from(streamStatesRef.current.values()).some(s => s.conversationId === convId && s.isStreaming)
  }, [])

  const handleCompact = useCallback(async () => {
    const convId = activeConversationIdRef.current
    if (!convId || !id || isCompacting || isStreaming) return

    const { providerId, modelId } = resolveExecModel()
    if (!providerId) return

    setIsCompacting(true)
    try {
      // 压缩需要完整历史：多页会话在此补齐
      const currentMsgs = await ensureFullMessages(convId)
      // 先去掉旧的分隔符和旧的摘要 assistant 消息（它们本身是 UI 注入的，不应参与新一轮压缩）
      const compactSepIds = new Set<string>()
      const compactSummaryIds = new Set<string>()
      for (let i = 0; i < currentMsgs.length; i++) {
        const m = currentMsgs[i]
        if (m.isCompactSummary) {
          compactSepIds.add(m.id)
          if (i + 1 < currentMsgs.length && currentMsgs[i + 1].id.startsWith('msg_compact_summary_')) {
            compactSummaryIds.add(currentMsgs[i + 1].id)
          }
        }
      }
      const cleanMsgs = currentMsgs.filter(m => !compactSepIds.has(m.id) && !compactSummaryIds.has(m.id))
      const messageHistory = buildEnrichedHistory(cleanMsgs)

      const result = await window.electronAPI.llm.compactConversation({
        employee_id: id,
        provider_id: providerId,
        model_id: modelId,
        messages: messageHistory,
        conversation_id: convId,
        collection_ids: selectedCollectionIds,
        enable_thinking: enableThinking,
        minimal_mode: minimalMode,
      })

      const summaryContent = (result?.summary || '').trim()
      if (summaryContent) {
        const now = Date.now()
        // UI消息完全保留（cleanMsgs），在末尾追加：分隔符 + 摘要消息
        const compactedMsgs = [
          ...cleanMsgs,
          {
            id: `msg_compact_sep_${now}`,
            role: 'system' as const,
            content: '',
            timestamp: now,
            isCompactSummary: true,
          } as MessageWithThought,
          {
            id: `msg_compact_summary_${now}`,
            role: 'assistant' as const,
            content: summaryContent,
            timestamp: now,
            segments: [{ id: `seg_summary_${now}`, type: 'answer' as const, content: summaryContent }],
          } as MessageWithThought,
        ]

        updateConvMessages(convId, () => compactedMsgs)
        setMessages(compactedMsgs)
        // 完整历史缓存与分页状态必须同步：否则下一次发送取到压缩前的旧消息，
        // 分隔符/摘要被覆盖，LLM 又收到全量历史，压缩形同未生效
        rememberFullMessages(convId, compactedMsgs)
        pagingRef.current = { hasOlder: false, oldestSeq: 0, total: compactedMsgs.length }
        _persistentPaging.set(convId, pagingRef.current)
        setHasOlderMessages(false)
        setTotalMessageCount(compactedMsgs.length)

        await window.electronAPI.conversation.update({
          id: convId,
          messages_json: JSON.stringify(compactedMsgs),
          message_count: compactedMsgs.length,
          last_message_at: Math.floor(Date.now() / 1000),
        }).catch(() => {})
      }

      if (result?.stats) {
        _persistentContextStats.set(convId, result.stats)
        setContextStats(prev => ({ ...prev, [convId]: result.stats }))
      }
    } catch (err) {
      console.error('Compact failed:', err)
    } finally {
      setIsCompacting(false)
    }
  }, [id, isCompacting, isStreaming, selectedLlmProviderId, selectedLlmModelId, providers, selectedCollectionIds, enableThinking, minimalMode, updateConvMessages, conversationMessagesRef, activeConversationIdRef])

  return {
    employee,
    conversations,
    allConversations,
    activeConversationId,
    messages,
    isStreaming,
    isCreatingConversation,
    loadingConversationId,
    // 历史分页：更早消息按需补载
    hasOlderMessages,
    loadingOlderMessages,
    loadOlderMessages,
    totalMessageCount,
    getInputDraft,
    setInputDraft,
    getInputModels,
    setInputModels,
    inputDefaultModel,
    setInputDefaultModel,
    providers,
    selectedLlmProviderId,
    selectedLlmModelId,
    handleLlmChange,
    enableThinking,
    setEnableThinking,
    selectedCollectionIds,
    setSelectedCollectionIds,
    setPersistentCollectionIds,
    minimalMode,
    handleToggleMinimalMode,
    showSidePanel,
    setShowSidePanel,
    isComparisonMode,
    comparisonMessageIds,
    handleCloseComparison,
    handleDeleteComparisonMessage,
    handleOpenComparison,
    getComparisonMessages,
    editingConversationId,
    editingTitle,
    setEditingTitle,
    displayedCount,
    chatContainerRef,
    handleScroll,
    handleSend,
    handleStop,
    selectConversation,
    clearActiveConversation,
    deleteConversation,
    deleteSelectedConversations,
    deleteAllConversations,
    moveConversation,
    startEditTitle,
    saveEditTitle,
    cancelEditTitle,
    handleEditKeyDown,
    startNewConversation,
    refreshConversationList,
    loadMoreConversations,
    handleConversationListScroll,
    handleCopy,
    handleDeleteMessage,
    handleRegenerate,
    handleRetryMessage,
    handleSwitchModelRegenerate,
    handleEditAndResubmit,
    handleExportConversation,
    handleSwitchBranch,
    handleBranchMessage,
    handleToggleSegment,
    getToolDisplayName,
    isConversationStreaming,
    generateConversationTitle,
    contextStats: currentContextStats,
    isCompacting,
    handleCompact,
  }
}

export default useEmployeeChat
