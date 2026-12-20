import { useCallback, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { IPC_CHANNELS } from '../../electron/shared/ipc-channels'
import type { MessageWithThought } from '../components/workbench'
import type { MessageSegment } from '../components/workbench/types'
import type { GeneratedFileInfo } from '../types'
import type { LRUCache } from '../utils/lru-cache'
import {
  type ConversationStreamState,
  calcTotalOutputChars,
  findRunSegment,
  patchRunSegment,
  appendNestedDelegation,
  mapSegmentsTree,
  markLlmRequestStart,
  peekLlmRequestSegStart,
  clearLlmRequestSegStart,
  invalidateFullMessages,
} from './chat-helpers'

export interface StreamListenerDeps {
  streamStatesRef: React.MutableRefObject<Map<string, ConversationStreamState>>
  conversationMessagesRef: React.MutableRefObject<LRUCache<string, MessageWithThought[]>>
  activeConversationIdRef: React.MutableRefObject<string | null>
  activeConvIdStorageKey: string | null
  updateConvMessages: (convId: string, updater: (prev: MessageWithThought[]) => MessageWithThought[]) => void
  setIsStreaming: (v: boolean) => void
  isStreamingRef: React.MutableRefObject<boolean>
  updateConvLastMessageAt: (convId: string, timestamp: number) => void
  /** 某会话的所有流式回复均已结束（完成或出错），用于续发该会话的待发送队列 */
  onConversationSettled?: (convId: string) => void
  onContextStats?: (convId: string, stats: any) => void
}

let _persistentListenersCleanup: (() => void) | null = null
let _persistentEmployeeId: string | null = null

export const getPersistentEmployeeId = () => _persistentEmployeeId
export const setPersistentEmployeeId = (id: string | null) => { _persistentEmployeeId = id }

export interface SessionEventRecord {
  channel: string
  payload: any
}

/** 当前已注册监听器的事件分发入口：供会话接入/发起后回放历史事件 */
let _sessionEventDispatcher: ((events: SessionEventRecord[]) => void) | null = null
/** 每个会话已应用的最大事件序号：实时事件与历史回放叠加时按序号去重 */
const _lastAppliedEventSeq: Map<string, number> = new Map()

const acceptSessionEvent = (sessionId: string | undefined, data: any): boolean => {
  if (!sessionId || !data || typeof data !== 'object') return true
  const seq = typeof data.__seq === 'number' ? data.__seq : undefined
  if (seq === undefined) return true
  const last = _lastAppliedEventSeq.get(sessionId) || 0
  if (seq <= last) return false
  _lastAppliedEventSeq.set(sessionId, seq)
  return true
}

export const useStreamListeners = (deps: StreamListenerDeps) => {
  const { t } = useTranslation()
  const tRef = useRef(t)
  tRef.current = t
  const depsRef = useRef(deps)
  depsRef.current = deps

  const setupGlobalListeners = useCallback(() => {
    if (_persistentListenersCleanup) {
      _persistentListenersCleanup()
      _persistentListenersCleanup = null
    }

    const {
      streamStatesRef,
      activeConversationIdRef,
      activeConvIdStorageKey,
      updateConvMessages,
      setIsStreaming,
      isStreamingRef,
      updateConvLastMessageAt,
    } = depsRef.current

    const tt = tRef.current

    /**
     * 按当前激活会话重算流式状态：后台任务的流结束不能误关当前会话的发送/停止状态，
     * 否则当前会话的待发送队列会在其回复仍在进行时被提前触发。
     */
    const syncActiveStreaming = () => {
      const activeId = activeConversationIdRef.current
      const active = !!activeId && Array.from(streamStatesRef.current.values())
        .some(s => s.conversationId === activeId && s.isStreaming)
      setIsStreaming(active)
      if (!active) isStreamingRef.current = false
    }

    /**
     * 目标 assistant 消息可能因渲染进程重建、缓存被替换或会话重新加载而缺失。
     * 此时补建占位消息，保证后续流式内容仍然可见，而不是被静默丢弃
     * （表现为"LLM 输出突然不可见"，最后只剩一条空消息）。
     */
    const ensureAssistant = (
      prev: MessageWithThought[],
      streamState: ConversationStreamState
    ): MessageWithThought[] => {
      const id = streamState.assistantMessageId
      if (!id || prev.some(m => m.id === id)) return prev
      return [...prev, {
        id,
        role: 'assistant',
        content: '',
        timestamp: Date.now(),
        isStreaming: true,
        segments: [],
      }]
    }

    const handleChunk = (data: { sessionId: string; chunk?: string; chunks?: string[]; __seq?: number }) => {
      const { sessionId } = data
      const chunk = data.chunks && data.chunks.length > 0 ? data.chunks.join('') : (data.chunk || '')
      if (!chunk) return
      const streamState = streamStatesRef.current.get(sessionId)
      if (!streamState) return
      if (!acceptSessionEvent(sessionId, data)) return

      updateConvMessages(streamState.conversationId, (prev) =>
        ensureAssistant(prev, streamState).map((m) => {
          if (m.id !== streamState.assistantMessageId) return m
          const segs = [...(m.segments || [])]
          const lastSeg = segs[segs.length - 1]

          for (let i = 0; i < segs.length; i++) {
            if (segs[i].type === 'thinking' && segs[i].isStreaming) {
              segs[i] = { ...segs[i], isStreaming: false, completedAt: Date.now() }
            }
          }

          if (lastSeg && lastSeg.type === 'answer' && lastSeg.isStreaming) {
            segs[segs.length - 1] = { ...lastSeg, content: (lastSeg.content || '') + chunk }
          } else {
            segs.push({
              type: 'answer',
              id: `${streamState.assistantMessageId}_seg_${streamState.segCounter++}`,
              content: chunk,
              isStreaming: true,
              timestamp: Date.now(),
            })
          }
          return { ...m, segments: segs, content: (m.content || '') + chunk }
        })
      )
    }
    const chunkCleanup = window.electronAPI.llm.onChunk(handleChunk)

    const handleThought = (data: { sessionId: string; thought: string; __seq?: number }) => {
      const { sessionId, thought } = data
      const streamState = streamStatesRef.current.get(sessionId)
      if (!streamState) return
      if (!acceptSessionEvent(sessionId, data)) return

      updateConvMessages(streamState.conversationId, (prev) =>
        ensureAssistant(prev, streamState).map((m) => {
          if (m.id !== streamState.assistantMessageId) return m
          const segs = [...(m.segments || [])]
          const lastSeg = segs[segs.length - 1]

          for (let i = 0; i < segs.length; i++) {
            if (segs[i].isStreaming && segs[i].type !== 'thinking') {
              segs[i] = { ...segs[i], isStreaming: false, completedAt: Date.now() }
            }
          }

          if (lastSeg && lastSeg.type === 'thinking' && lastSeg.isStreaming) {
            segs[segs.length - 1] = { ...lastSeg, content: (lastSeg.content || '') + thought }
          } else {
            segs.push({
              type: 'thinking',
              id: `${streamState.assistantMessageId}_seg_${streamState.segCounter++}`,
              content: thought,
              isStreaming: true,
              collapsed: true,
              timestamp: Date.now(),
            })
          }
          return { ...m, segments: segs, thought: (m.thought || '') + thought }
        })
      )
    }
    const thoughtCleanup = window.electronAPI.llm.onThought(handleThought)

    const handleToolCallDelta = (data: { sessionId: string; deltas: Array<{ index: number; id?: string; name?: string; arguments: string }>; __seq?: number }) => {
      const { sessionId, deltas } = data
      const streamState = streamStatesRef.current.get(sessionId)
      if (!streamState) return
      if (!acceptSessionEvent(sessionId, data)) return

      updateConvMessages(streamState.conversationId, (prev) =>
        ensureAssistant(prev, streamState).map((m) => {
          if (m.id !== streamState.assistantMessageId) return m
          const segs = [...(m.segments || [])]

          for (const delta of deltas) {
            const { index, id, name, arguments: argsText } = delta

            let targetIndex = -1
            if (id) {
              targetIndex = segs.findIndex(s => s.type === 'tool_call' && s.toolCallId === id)
            }
            if (targetIndex === -1) {
              targetIndex = segs.findIndex(s => s.type === 'tool_call' && s.isToolArgsStreaming && s.toolCallId === `delta_${index}`)
            }
            if (targetIndex === -1 && name) {
              targetIndex = segs.findIndex(s => s.type === 'tool_call' && s.isToolArgsStreaming && s.toolName === name && !s.isToolComplete)
            }

            // 关闭正在流式输出的 answer/thinking 段
            const lastSeg = segs[segs.length - 1]
            if (lastSeg && lastSeg.type === 'answer' && lastSeg.isStreaming) {
              segs[segs.length - 1] = { ...lastSeg, isStreaming: false, completedAt: Date.now() }
            }
            if (lastSeg && lastSeg.type === 'thinking' && lastSeg.isStreaming) {
              segs[segs.length - 1] = { ...lastSeg, isStreaming: false, completedAt: Date.now() }
            }

            if (targetIndex !== -1) {
              segs[targetIndex] = {
                ...segs[targetIndex],
                toolName: name || segs[targetIndex].toolName,
                toolCallId: id || segs[targetIndex].toolCallId,
                // argsText 是 JSON 字符串的增量片段，需累加成完整 JSON 字符串
                toolArgsRaw: (segs[targetIndex].toolArgsRaw || '') + argsText,
              }
            } else {
              segs.push({
                type: 'tool_call',
                id: `${streamState.assistantMessageId}_tool_${streamState.toolCallCounter++}`,
                toolName: name || '',
                toolCallId: id || `delta_${index}`,
                isToolArgsStreaming: true,
                toolArgsRaw: argsText,
                isToolComplete: false,
                collapsed: true,
                timestamp: Date.now(),
              })
            }
          }
          return { ...m, segments: segs }
        })
      )
    }
    const toolCallDeltaCleanup = window.electronAPI.llm.onToolCallDelta(handleToolCallDelta)

    const handleToolCall = (data: { sessionId: string; id: string; name: string; args: any; iteration?: number; __seq?: number }) => {
      const { sessionId, id: toolCallId, name, args, iteration } = data
      const streamState = streamStatesRef.current.get(sessionId)
      if (!streamState) return
      if (!acceptSessionEvent(sessionId, data)) return

      updateConvMessages(streamState.conversationId, (prev) =>
        ensureAssistant(prev, streamState).map((m) => {
          if (m.id !== streamState.assistantMessageId) return m
          const segs = [...(m.segments || [])]

          // delegate_to_employee 特殊处理：创建 delegation segment 而非普通 tool_call
          if (name === 'delegate_to_employee') {
            // 移除 delta 阶段残留的 tool_call segment（通过 toolCallId 或 toolName 匹配）
            let filteredSegs = segs.filter(s => {
              if (s.type !== 'tool_call' || !s.isToolArgsStreaming) return true
              if (toolCallId && s.toolCallId === toolCallId) return false
              if (s.toolName === name) return false
              return true
            })

            // 防御：run start 事件可能先于 onToolCall 到达并已建卡（start 早到时已带 runId/名称）。
            // 若已存在同一委托的绑定卡，则复用并把工具参数补全上去，不再新建裸卡，避免出现
            // "正常委托卡 + 委托给未知员工卡"的重复卡。
            // 匹配优先级：toolCallId / targetEmployeeId / 尚未绑定工具调用的 start 裸卡（当前委托只此一张）。
            const existingIdx = filteredSegs.findIndex(s =>
              s.type === 'delegation' &&
              (s.runId || s.delegationId) &&
              (
                s.toolCallId === toolCallId ||
                (args?.target_employee_id && s.targetEmployeeId === args.target_employee_id) ||
                (!s.toolCallId && (s.delegationStatus === 'queued' || s.delegationStatus === 'streaming'))
              )
            )
            if (existingIdx !== -1) {
              filteredSegs[existingIdx] = {
                ...filteredSegs[existingIdx],
                toolCallId,
                toolName: name,
                toolArgs: args,
                iteration,
                instruction: args?.instruction ?? filteredSegs[existingIdx].instruction,
                targetEmployeeId: args?.target_employee_id ?? filteredSegs[existingIdx].targetEmployeeId,
              }
              return { ...m, segments: filteredSegs }
            }

            // 清理本 toolCall 残留的"未绑定 runId"裸 delegation 卡（start 先到又未被复用的脏数据），
            // 保证任意时序下同一次委托只存在一张卡。
            filteredSegs = filteredSegs.filter(s => !(s.type === 'delegation' && s.toolCallId === toolCallId))

            // 关闭正在流式输出的 answer/thinking 段
            const lastSeg = filteredSegs[filteredSegs.length - 1]
            if (lastSeg && lastSeg.type === 'answer' && lastSeg.isStreaming) {
              filteredSegs[filteredSegs.length - 1] = { ...lastSeg, isStreaming: false, completedAt: Date.now() }
            }
            if (lastSeg && lastSeg.type === 'thinking' && lastSeg.isStreaming) {
              filteredSegs[filteredSegs.length - 1] = { ...lastSeg, isStreaming: false, completedAt: Date.now() }
            }
            filteredSegs.push({
              type: 'delegation',
              id: `${streamState.assistantMessageId}_del_${streamState.toolCallCounter++}`,
              toolCallId,
              toolName: name,
              toolArgs: args,
              iteration,
              instruction: args?.instruction,
              targetEmployeeId: args?.target_employee_id,
              delegationStatus: 'streaming',
              subSegments: [],
              isToolComplete: false,
              // 委托段默认折叠，用户可手动展开查看子任务执行明细
              collapsed: true,
              timestamp: Date.now(),
            })
            return { ...m, segments: filteredSegs }
          }

          // 优先复用 delta 阶段已创建的 streaming segment
          let targetIndex = segs.findIndex(s =>
            s.type === 'tool_call' && s.isToolArgsStreaming &&
            (s.toolCallId === toolCallId || (s.toolName === name && !s.isToolComplete))
          )

          if (targetIndex !== -1) {
            segs[targetIndex] = {
              ...segs[targetIndex],
              toolName: name,
              toolArgs: args,
              toolArgsRaw: undefined,
              isToolArgsStreaming: false,
              toolCallId,
              iteration,
              isToolComplete: false,
            }
          } else {
            // 无 delta 预创建的 segment，走原有逻辑
            const lastSeg = segs[segs.length - 1]
            if (lastSeg && lastSeg.type === 'answer' && lastSeg.isStreaming) {
              segs[segs.length - 1] = { ...lastSeg, isStreaming: false, completedAt: Date.now() }
            }
            if (lastSeg && lastSeg.type === 'thinking' && lastSeg.isStreaming) {
              segs[segs.length - 1] = { ...lastSeg, isStreaming: false, completedAt: Date.now() }
            }
            segs.push({
              type: 'tool_call',
              id: `${streamState.assistantMessageId}_tool_${streamState.toolCallCounter++}`,
              toolName: name,
              toolArgs: args,
              toolCallId,
              iteration,
              isToolComplete: false,
              collapsed: true,
              timestamp: Date.now(),
            })
          }
          return { ...m, segments: segs }
        })
      )
    }
    const toolCallCleanup = window.electronAPI.llm.onToolCall(handleToolCall)

    const handleToolResult = (data: { sessionId: string; name: string; result: any; rawResult?: any; resultRaw?: string; generatedFiles?: any; images?: string[]; success?: boolean; isError?: boolean; __seq?: number }) => {
      const { sessionId, name, result, rawResult, resultRaw, generatedFiles, images, success, isError } = data
      const streamState = streamStatesRef.current.get(sessionId)
      if (!streamState) return
      if (!acceptSessionEvent(sessionId, data)) return

      updateConvMessages(streamState.conversationId, (prev) =>
        ensureAssistant(prev, streamState).map((m) => {
          if (m.id !== streamState.assistantMessageId) return m
          let segs = [...(m.segments || [])]

          // launch_agents 特殊处理：按 runIds 建立/更新并行组 delegation 段（同组纵向堆叠渲染）
          if (name === 'launch_agents') {
            const runIds: string[] = Array.isArray(rawResult?.runIds) ? rawResult.runIds : []
            // 收尾 launch_agents 自身的工具调用卡（并行派发立即返回，不代表子任务完成；
            // 各子任务状态由 run 事件独立驱动），避免该卡片永远停留在"执行中"；
            // 并行子任务总数记在派发卡上展示（不再挂到首个委托卡上，避免歧义）
            const wrapperIdx = segs.findIndex(s => s.type === 'tool_call' && s.toolName === 'launch_agents' && !s.isToolComplete)
            if (wrapperIdx !== -1) {
              segs[wrapperIdx] = {
                ...segs[wrapperIdx],
                toolResult: result,
                toolResultRaw: resultRaw,
                toolIsError: isError === true,
                isToolComplete: true,
                toolError: undefined,
                completedAt: Date.now(),
                parallelTotal: runIds.length,
              }
            }
            if (runIds.length > 0) {
              const groupRunId = `grp_${streamState.assistantMessageId}_${streamState.groupSeq++}`
              const parallelTotal = runIds.length
              for (let gi = 0; gi < runIds.length; gi++) {
                const rid = runIds[gi]
                // 段树查找（含嵌套层级）；命中则补并行组信息，未命中则新建顶层卡
                const existing = findRunSegment(segs, rid)
                if (existing) {
                  const next = patchRunSegment(segs, rid, s => ({ ...s, groupRunId, parallelTotal }))
                  if (next) segs = next
                } else {
                  const lastSeg = segs[segs.length - 1]
                  if (lastSeg && lastSeg.type === 'answer' && lastSeg.isStreaming) {
                    segs[segs.length - 1] = { ...lastSeg, isStreaming: false, completedAt: Date.now() }
                  }
                  if (lastSeg && lastSeg.type === 'thinking' && lastSeg.isStreaming) {
                    segs[segs.length - 1] = { ...lastSeg, isStreaming: false, completedAt: Date.now() }
                  }
                  segs.push({
                    type: 'delegation',
                    id: `${streamState.assistantMessageId}_run_${streamState.runCounter++}`,
                    runId: rid,
                    delegationId: rid,
                    parallelTotal,
                    groupRunId,
                    delegationStatus: 'queued',
                    subSegments: [],
                    isToolComplete: false,
                    // 委托段默认折叠
                    collapsed: true,
                    timestamp: Date.now(),
                  })
                }
              }
              return { ...m, segments: segs }
            }
          }

          // delegate_to_employee 特殊处理：从 rawResult 提取 delegationId/tokenUsage/targetEmployeeName
          if (name === 'delegate_to_employee') {
            const delId = rawResult?.delegationId
            let delIdx = delId
              ? segs.findIndex(s => s.type === 'delegation' && (s.delegationId === delId || s.runId === delId))
              : -1
            if (delIdx === -1) {
              // fallback：取最后一个尚未收尾的 delegation segment
              delIdx = segs.findIndex(s => s.type === 'delegation' && (s.delegationStatus === 'streaming' || s.delegationStatus === 'queued'))
            }
            if (delIdx === -1) return m
            // delegate 业务成功判断：优先从 rawResult.success（delegate.tool 返回的业务结果）
            // 顶层 success 是"工具调用是否成功"（基于 isError），不代表委派业务成功
            const isSuccess = rawResult?.success !== undefined ? !!rawResult.success : (success !== undefined ? success : true)
            // pending：同步等待窗口内子任务未结束（仍在后台执行），不是失败——保持运行态，
            // 终态由后续 run 事件（result/cancelled）确认
            // background：run_in_background 派发只代表「已受理」，子任务仍在执行，不能标记完成
            const isPending = rawResult?.pending === true || rawResult?.background === true
            const targetName = rawResult?.targetEmployeeName || segs[delIdx].targetEmployeeName
            segs[delIdx] = {
              ...segs[delIdx],
              delegationId: delId || segs[delIdx].delegationId,
              targetEmployeeName: targetName,
              delegationStatus: isPending ? 'streaming' : (isSuccess ? 'completed' : 'failed'),
              resultSummary: typeof result === 'string' ? result : (rawResult?.output || rawResult?.error),
              toolResult: result,
              toolResultRaw: resultRaw,
              toolIsError: isError === true,
              isToolComplete: true,
              toolError: isPending ? undefined : (isSuccess ? undefined : (rawResult?.error || (typeof result === 'string' ? result : undefined))),
              delegationTokenUsage: rawResult?.tokenUsage || segs[delIdx].delegationTokenUsage,
              completedAt: isPending ? undefined : Date.now(),
              collapsed: true,
            }
            return { ...m, segments: segs }
          }

          const lastIncompleteIndex = [...segs].reverse().findIndex(
            s => s.type === 'tool_call' && s.toolName === name && !s.isToolComplete
          )
          if (lastIncompleteIndex === -1) return m
          const actualIndex = segs.length - 1 - lastIncompleteIndex
          // 优先用顶层 success 字段判断工具执行结果，无则默认成功（保持兼容）
          const toolSuccess = success !== undefined ? success : true
          segs[actualIndex] = {
            ...segs[actualIndex],
            toolResult: result,
            toolResultRaw: resultRaw,
            toolIsError: isError === true,
            toolResultImages: images && images.length > 0 ? images : undefined,
            isToolComplete: true,
            toolError: toolSuccess ? undefined : (typeof result === 'string' ? result : (rawResult?.error || undefined)),
            completedAt: Date.now(),
            generatedFiles: generatedFiles && generatedFiles.length > 0 ? generatedFiles : undefined,
          }
          return { ...m, segments: segs }
        })
      )
    }
    const toolResultCleanup = window.electronAPI.llm.onToolResult(handleToolResult)

    const handleToolProgress = (data: { sessionId: string; toolCallId: string; name: string; progress: any; __seq?: number }) => {
      const { sessionId, toolCallId, name, progress } = data
      const streamState = streamStatesRef.current.get(sessionId)
      if (!streamState) return
      if (!acceptSessionEvent(sessionId, data)) return

      updateConvMessages(streamState.conversationId, (prev) =>
        ensureAssistant(prev, streamState).map((m) => {
          if (m.id !== streamState.assistantMessageId) return m
          const segs = [...(m.segments || [])]
          let targetIndex = -1
          if (toolCallId) {
            targetIndex = segs.findIndex(s => s.type === 'tool_call' && s.toolCallId === toolCallId && !s.isToolComplete)
          }
          if (targetIndex === -1) {
            const lastIncompleteIndex = [...segs].reverse().findIndex(
              s => s.type === 'tool_call' && s.toolName === name && !s.isToolComplete
            )
            if (lastIncompleteIndex !== -1) {
              targetIndex = segs.length - 1 - lastIncompleteIndex
            }
          }
          if (targetIndex === -1) return m
          const existingProgress = segs[targetIndex].toolProgress || []
          segs[targetIndex] = {
            ...segs[targetIndex],
            toolProgress: [...existingProgress, progress],
          }
          return { ...m, segments: segs }
        })
      )
    }
    const toolProgressCleanup = window.electronAPI.llm.onToolProgress(handleToolProgress)

    // 每次模型请求开始：记录段边界，请求失败后重试据此回滚本次请求的残缺输出
    const handleIterationStart = (data: { sessionId: string; __seq?: number }) => {
      const streamState = streamStatesRef.current.get(data.sessionId)
      const msgId = streamState?.assistantMessageId
      if (!streamState || !msgId) return
      if (!acceptSessionEvent(data.sessionId, data)) return
      // 只记录，不改消息：返回原数组避免无谓持久化/重渲染
      updateConvMessages(streamState.conversationId, (prev) => {
        const target = prev.find(m => m.id === msgId)
        if (target) markLlmRequestStart(msgId, (target.segments || []).length)
        return prev
      })
    }
    const iterationCleanup = window.electronAPI.llm.onIterationStart(handleIterationStart)

    // ---- 委托事件路由：将子员工 chatStream 事件写入对应 delegation segment 的 subSegments ----

    /** 将子员工事件应用到 delegation segment 的 subSegments 数组（复用主管事件处理逻辑，目标改为 subSegments） */
    const applyRunSubEvent = (
      subSegs: MessageSegment[],
      eventType: string,
      data: any,
      idPrefix: string
    ): MessageSegment[] => {
      const segs = [...subSegs]

      switch (eventType) {
        case 'start':
          return segs

        case 'thought': {
          const thought = typeof data === 'string' ? data : data?.thought
          if (!thought) return segs
          for (let i = 0; i < segs.length; i++) {
            if (segs[i].isStreaming && segs[i].type !== 'thinking') {
              segs[i] = { ...segs[i], isStreaming: false, completedAt: Date.now() }
            }
          }
          const last = segs[segs.length - 1]
          if (last && last.type === 'thinking' && last.isStreaming) {
            segs[segs.length - 1] = { ...last, content: (last.content || '') + thought }
          } else {
            segs.push({
              type: 'thinking',
              id: `${idPrefix}_th_${Date.now()}`,
              content: thought,
              isStreaming: true,
              collapsed: true,
              timestamp: Date.now(),
            })
          }
          return segs
        }

        case 'chunk': {
          const chunk = typeof data === 'string' ? data : data?.chunk
          if (!chunk) return segs
          for (let i = 0; i < segs.length; i++) {
            if (segs[i].isStreaming && segs[i].type === 'thinking') {
              segs[i] = { ...segs[i], isStreaming: false, completedAt: Date.now() }
            }
          }
          const last = segs[segs.length - 1]
          if (last && last.type === 'answer' && last.isStreaming) {
            segs[segs.length - 1] = { ...last, content: (last.content || '') + chunk }
          } else {
            segs.push({
              type: 'answer',
              id: `${idPrefix}_an_${Date.now()}`,
              content: chunk,
              isStreaming: true,
              timestamp: Date.now(),
            })
          }
          return segs
        }

        case 'tool_call_delta': {
          const deltas: Array<{ index: number; id?: string; name?: string; arguments: string }> =
            data?.deltas || (Array.isArray(data) ? data : [data])
          const last = segs[segs.length - 1]
          if (last && last.type === 'answer' && last.isStreaming) {
            segs[segs.length - 1] = { ...last, isStreaming: false, completedAt: Date.now() }
          }
          if (last && last.type === 'thinking' && last.isStreaming) {
            segs[segs.length - 1] = { ...last, isStreaming: false, completedAt: Date.now() }
          }
          for (const delta of deltas) {
            const { index, id, name, arguments: argsText } = delta
            let targetIndex = -1
            if (id) {
              targetIndex = segs.findIndex(s => s.type === 'tool_call' && s.toolCallId === id)
            }
            if (targetIndex === -1) {
              targetIndex = segs.findIndex(s => s.type === 'tool_call' && s.isToolArgsStreaming && s.toolCallId === `delta_${index}`)
            }
            if (targetIndex === -1 && name) {
              targetIndex = segs.findIndex(s => s.type === 'tool_call' && s.isToolArgsStreaming && s.toolName === name && !s.isToolComplete)
            }
            if (targetIndex !== -1) {
              segs[targetIndex] = {
                ...segs[targetIndex],
                toolName: name || segs[targetIndex].toolName,
                toolCallId: id || segs[targetIndex].toolCallId,
                // argsText 是 JSON 字符串的增量片段，需累加成完整 JSON 字符串
                toolArgsRaw: (segs[targetIndex].toolArgsRaw || '') + argsText,
              }
            } else {
              segs.push({
                type: 'tool_call',
                id: `${idPrefix}_tc_${Date.now()}_${index}`,
                toolName: name || '',
                toolCallId: id || `delta_${index}`,
                isToolArgsStreaming: true,
                toolArgsRaw: argsText,
                isToolComplete: false,
                collapsed: true,
                timestamp: Date.now(),
              })
            }
          }
          return segs
        }

        case 'tool_call': {
          const { id: toolCallId, name, args } = data
          let targetIndex = segs.findIndex(s =>
            s.type === 'tool_call' && s.isToolArgsStreaming &&
            (s.toolCallId === toolCallId || (s.toolName === name && !s.isToolComplete))
          )
          if (targetIndex !== -1) {
            segs[targetIndex] = {
              ...segs[targetIndex],
              toolName: name,
              toolArgs: args,
              toolArgsRaw: undefined,
              isToolArgsStreaming: false,
              toolCallId,
              isToolComplete: false,
            }
          } else {
            const last = segs[segs.length - 1]
            if (last && last.type === 'answer' && last.isStreaming) {
              segs[segs.length - 1] = { ...last, isStreaming: false, completedAt: Date.now() }
            }
            if (last && last.type === 'thinking' && last.isStreaming) {
              segs[segs.length - 1] = { ...last, isStreaming: false, completedAt: Date.now() }
            }
            segs.push({
              type: 'tool_call',
              id: `${idPrefix}_tc_${Date.now()}`,
              toolName: name,
              toolArgs: args,
              toolCallId,
              isToolComplete: false,
              collapsed: true,
              timestamp: Date.now(),
            })
          }
          return segs
        }

        case 'tool_result': {
          const { name, result } = data
          const lastIncompleteIndex = [...segs].reverse().findIndex(
            s => s.type === 'tool_call' && s.toolName === name && !s.isToolComplete
          )
          if (lastIncompleteIndex === -1) return segs
          const actualIndex = segs.length - 1 - lastIncompleteIndex
          segs[actualIndex] = {
            ...segs[actualIndex],
            toolResult: result,
            toolResultImages: data?.images && data.images.length > 0 ? data.images : undefined,
            isToolComplete: true,
            toolError: undefined,
            completedAt: Date.now(),
          }
          return segs
        }

        case 'tool_progress': {
          const { toolCallId, name, progress } = data
          let targetIndex = -1
          if (toolCallId) {
            targetIndex = segs.findIndex(s => s.type === 'tool_call' && s.toolCallId === toolCallId && !s.isToolComplete)
          }
          if (targetIndex === -1) {
            const lastIncompleteIndex = [...segs].reverse().findIndex(
              s => s.type === 'tool_call' && s.toolName === name && !s.isToolComplete
            )
            if (lastIncompleteIndex !== -1) {
              targetIndex = segs.length - 1 - lastIncompleteIndex
            }
          }
          if (targetIndex === -1) return segs
          const existingProgress = segs[targetIndex].toolProgress || []
          segs[targetIndex] = {
            ...segs[targetIndex],
            toolProgress: [...existingProgress, progress],
          }
          return segs
        }

        case 'done': {
          // 关闭子员工所有流式段
          for (let i = 0; i < segs.length; i++) {
            if (segs[i].isStreaming || segs[i].isToolArgsStreaming) {
              segs[i] = {
                ...segs[i],
                isStreaming: false,
                isToolArgsStreaming: false,
                isToolComplete: segs[i].isToolComplete ?? true,
                completedAt: segs[i].completedAt || Date.now(),
              }
            }
          }
          return segs
        }

        case 'error': {
          const error = typeof data === 'string' ? data : data?.error
          for (let i = 0; i < segs.length; i++) {
            if (segs[i].type === 'tool_call' && !segs[i].isToolComplete) {
              segs[i] = {
                ...segs[i],
                isStreaming: false,
                isToolArgsStreaming: false,
                isToolComplete: true,
                toolError: error || tt('workbench.toolFailed'),
                completedAt: segs[i].completedAt || Date.now(),
                collapsed: true,
              }
            } else if (segs[i].isStreaming) {
              segs[i] = { ...segs[i], isStreaming: false, completedAt: segs[i].completedAt || Date.now() }
            }
          }
          return segs
        }

        default:
          return segs
      }
    }

    const handleRunEvent = (event: {
      parentSessionId: string
      runId: string
      eventType: string
      data: any
      __seq?: number
    }) => {
      const { parentSessionId, runId, eventType, data: eventData } = event
      const streamState = streamStatesRef.current.get(parentSessionId)
      if (!streamState) return
      if (!acceptSessionEvent(parentSessionId, event)) return

      updateConvMessages(streamState.conversationId, (prev) =>
        ensureAssistant(prev, streamState).map((m) => {
          if (m.id !== streamState.assistantMessageId) return m
          let segs = [...(m.segments || [])]

          // 定位 run 段（递归含父委托卡 subSegments 内的嵌套子任务）；start 事件到达时兜底创建
          let cur = findRunSegment(segs, runId)
          if (!cur && eventType === 'start') {
            const created: MessageSegment = {
              type: 'delegation',
              id: `${streamState.assistantMessageId}_run_${streamState.runCounter++}`,
              runId,
              delegationId: runId,
              targetEmployeeId: eventData?.targetEmployeeId,
              targetEmployeeName: eventData?.targetEmployeeName || tt('workbench.delegationUnknown'),
              targetAvatarType: eventData?.targetAvatarType,
              instruction: eventData?.instruction,
              delegationStatus: 'queued',
              subSegments: [],
              isToolComplete: false,
              // 委托段默认折叠
              collapsed: true,
              timestamp: Date.now(),
            }
            // 嵌套子任务（父委托段再派发）：挂到发起方委托段的 subSegments 内，随父卡递归渲染
            const parentRunId = typeof eventData?.parentRunId === 'string' ? eventData.parentRunId : ''
            if (parentRunId) {
              const nested = appendNestedDelegation(segs, parentRunId, created)
              if (nested) return { ...m, segments: nested }
            }
            // 顶层：优先绑定 toolCall 阶段预创建的 delegation 段（无 runId 的 streaming/queued 段），
            // 避免 delegate_to_employee 出现"工具调用卡片 + run 事件卡片"重复卡片
            const pendingIdx = segs.findIndex(s =>
              s.type === 'delegation' && !s.runId && !s.delegationId &&
              (s.delegationStatus === 'streaming' || s.delegationStatus === 'queued')
            )
            if (pendingIdx !== -1) {
              segs[pendingIdx] = {
                ...segs[pendingIdx],
                runId,
                delegationId: runId,
                targetEmployeeId: eventData?.targetEmployeeId || segs[pendingIdx].targetEmployeeId,
                targetEmployeeName: eventData?.targetEmployeeName || segs[pendingIdx].targetEmployeeName,
                targetAvatarType: eventData?.targetAvatarType || segs[pendingIdx].targetAvatarType,
                instruction: eventData?.instruction || segs[pendingIdx].instruction,
              }
              cur = segs[pendingIdx]
            } else {
              const lastSeg = segs[segs.length - 1]
              if (lastSeg && lastSeg.type === 'answer' && lastSeg.isStreaming) {
                segs[segs.length - 1] = { ...lastSeg, isStreaming: false, completedAt: Date.now() }
              }
              if (lastSeg && lastSeg.type === 'thinking' && lastSeg.isStreaming) {
                segs[segs.length - 1] = { ...lastSeg, isStreaming: false, completedAt: Date.now() }
              }
              segs.push(created)
              cur = created
            }
          }
          if (!cur) return m

          // 所有状态变更走段树补丁，嵌套层级的段同样命中
          const patch = (fn: (s: MessageSegment) => MessageSegment): boolean => {
            const next = patchRunSegment(segs, runId, fn)
            if (!next) return false
            segs = next
            return true
          }

          // start：回填目标信息，叠加到现有段（并行组信息在 launch 工具 result 中补充）
          if (eventType === 'start') {
            patch(s => ({
              ...s,
              targetEmployeeId: eventData?.targetEmployeeId || s.targetEmployeeId,
              targetEmployeeName: eventData?.targetEmployeeName || s.targetEmployeeName,
              targetAvatarType: eventData?.targetAvatarType || s.targetAvatarType,
              instruction: eventData?.instruction || s.instruction,
            }))
            return { ...m, segments: segs }
          }

          // status：状态迁移（queued → running → ...）
          if (eventType === 'status') {
            patch(s => ({
              ...s,
              delegationStatus: eventData?.status === 'running' ? 'streaming' : s.delegationStatus,
            }))
            return { ...m, segments: segs }
          }

          // result：结构化结果收尾（独立于工具 result，双通道幂等）
          if (eventType === 'result') {
            const st = eventData?.status
            // 带错误的完成事件按失败展示：子任务中途出错时不把未完成误标为已完成
            const hasError = typeof eventData?.error === 'string' && eventData.error.trim().length > 0
            const finalStatus = st === 'completed'
              ? (hasError ? 'failed' as const : 'completed' as const)
              : st === 'cancelled' ? 'cancelled' as const : 'failed' as const
            const gen: GeneratedFileInfo[] = eventData?.generatedFiles || []
            const auto: GeneratedFileInfo[] = eventData?.autoDetectedFiles || []
            patch(s => ({
              ...s,
              delegationStatus: finalStatus,
              resultSummary: eventData?.summary || s.resultSummary,
              runResult: {
                summary: eventData?.summary,
                generatedFiles: gen,
                autoDetectedFiles: auto,
                references: eventData?.references,
              },
              generatedFiles: [...gen, ...auto],
              delegationTokenUsage: eventData?.tokenUsage || s.delegationTokenUsage,
              toolError: finalStatus === 'failed' ? (eventData?.error || s.toolError) : s.toolError,
              isToolComplete: true,
              completedAt: Date.now(),
            }))
            return { ...m, segments: segs }
          }

          // cancelled：显示已取消
          if (eventType === 'cancelled') {
            patch(s => ({
              ...s,
              delegationStatus: 'cancelled',
              toolError: eventData?.error || s.toolError,
              isToolComplete: true,
              completedAt: Date.now(),
            }))
            return { ...m, segments: segs }
          }

          // error：记录错误（最终状态由后续 result 确认；若进程中断则展示失败）
          if (eventType === 'error') {
            patch(s => ({
              ...s,
              toolError: eventData?.error || s.toolError,
              ...(s.delegationStatus !== 'completed' && s.delegationStatus !== 'cancelled' && !s.isToolComplete
                ? { delegationStatus: 'failed' as const }
                : {}),
            }))
          }

          // done：更新 tokenUsage
          if (eventType === 'done') {
            patch(s => ({ ...s, delegationTokenUsage: eventData?.tokenUsage || s.delegationTokenUsage }))
          }

          // 其余子会话内层事件 → subSegments
          patch(s => ({
            ...s,
            subSegments: applyRunSubEvent(s.subSegments || [], eventType, eventData, runId),
          }))
          return { ...m, segments: segs }
        })
      )
    }
    const runCleanup = window.electronAPI.llm.onRunEvent(handleRunEvent)

    const handleDone = (data: { sessionId: string; metadata?: any; __seq?: number }) => {
      const { sessionId, metadata } = data
      const streamState = streamStatesRef.current.get(sessionId)
      if (!streamState) return
      if (!acceptSessionEvent(sessionId, data)) return

      const doneLastMsgTime = Math.floor(Date.now() / 1000)

      updateConvMessages(streamState.conversationId, (prev) => {
        const assistantMsg = prev.find((m) => m.id === streamState.assistantMessageId)
        if (!assistantMsg) return prev
        const segs = mapSegmentsTree(assistantMsg.segments || [], (s) => {
          const completedAt = s.completedAt || Date.now()
          // 清理参数流式生成残留状态（LLM 中断或异常时 delta segment 可能未转为执行态）
          if (s.type === 'tool_call' && s.isToolArgsStreaming) {
            let parsedArgs = s.toolArgs
            if (!parsedArgs && s.toolArgsRaw) {
              try { parsedArgs = JSON.parse(s.toolArgsRaw) } catch { /* incomplete JSON, keep raw */ }
            }
            return {
              ...s,
              isStreaming: false,
              isToolArgsStreaming: false,
              isToolComplete: true,
              toolArgs: parsedArgs,
              toolError: tt('workbench.toolCancelled'),
              completedAt,
              collapsed: true,
            }
          }
          // delegation 段兜底：主管会话结束时若委托仍在进行中，标记为失败（排队中则标记取消）
          // 嵌套层级的委托段由 mapSegmentsTree 递归处理，这里对每层同样生效
          if (s.type === 'delegation' && (s.delegationStatus === 'streaming' || s.delegationStatus === 'queued')) {
            // 后台派发的子任务在主管结束后仍会继续执行，保留运行态；重开会话时按真实 run 状态恢复
            if (s.toolArgs?.run_in_background === true) return s
            const cancelled = s.delegationStatus === 'queued'
            return {
              ...s,
              delegationStatus: cancelled ? 'cancelled' as const : 'failed' as const,
              isToolComplete: true,
              toolError: s.toolError || tt(cancelled ? 'workbench.runCancelled' : 'workbench.toolCancelled'),
              completedAt,
            }
          }
          return {
            ...s,
            isStreaming: false,
            completedAt: s.isStreaming ? completedAt : s.completedAt,
          }
        })
        const apiTokenUsage = metadata?.tokenUsage || metadata?.usage
        const totalChars = calcTotalOutputChars(segs, assistantMsg.content)
        const tokenUsage = apiTokenUsage
          ? {
              promptTokens: apiTokenUsage.promptTokens ?? apiTokenUsage.prompt_tokens,
              completionTokens: apiTokenUsage.completionTokens ?? apiTokenUsage.completion_tokens,
              totalTokens: apiTokenUsage.totalTokens ?? apiTokenUsage.total_tokens,
              cachedTokens: apiTokenUsage.cachedTokens ?? apiTokenUsage.cached_tokens ?? apiTokenUsage.prompt_tokens_details?.cached_tokens ?? apiTokenUsage.prompt_cache_hit_tokens,
              generationMs: apiTokenUsage.generationMs ?? apiTokenUsage.generation_ms,
            }
          : (totalChars > 0 ? { totalChars } : undefined)
        const savedAssistantMsg: MessageWithThought = {
          ...assistantMsg,
          // 消息底部展示完成时间，而非触发时间
          timestamp: Date.now(),
          isStreaming: false,
          segments: segs,
          tokenUsage,
          // 中止（用户停止/切换/异常中断）时标记，UI 展示中断提醒
          isAborted: metadata?.aborted === true,
        }
        clearLlmRequestSegStart(assistantMsg.id)
        // 只更新这一条助手消息（行存储增量写入），避免整段会话重新序列化
        window.electronAPI.conversation.upsertMessage({
          id: streamState.conversationId,
          message: savedAssistantMsg,
          last_message_at: doneLastMsgTime,
        }).catch(() => {})
        invalidateFullMessages(streamState.conversationId)
        return prev.map((m) =>
          m.id === streamState.assistantMessageId ? savedAssistantMsg : m
        )
      })

      streamState.isStreaming = false
      streamStatesRef.current.delete(sessionId)

      const anyStreaming = Array.from(streamStatesRef.current.values()).some(s => s.conversationId === streamState.conversationId && s.isStreaming)
      if (!anyStreaming) {
        syncActiveStreaming()
        if (activeConvIdStorageKey && localStorage.getItem(activeConvIdStorageKey) === streamState.conversationId) {
          localStorage.removeItem(activeConvIdStorageKey)
        }
        updateConvLastMessageAt(streamState.conversationId, doneLastMsgTime)
        // 该会话回复已结束：续发其待发送队列（会话不在前台时同样需要自动发送）
        depsRef.current.onConversationSettled?.(streamState.conversationId)
      }

      if (metadata?.contextStats) {
        depsRef.current.onContextStats?.(streamState.conversationId, metadata.contextStats)
      }
      _lastAppliedEventSeq.delete(sessionId)
    }
    const doneCleanup = window.electronAPI.llm.onDone(handleDone)

    const handleError = (data: { sessionId: string; error: string; __seq?: number }) => {
      const { sessionId, error } = data
      const streamState = streamStatesRef.current.get(sessionId)
      if (!streamState) return
      if (!acceptSessionEvent(sessionId, data)) return

      const errorText = tt('workbench.errorMsg', { error })
      updateConvMessages(streamState.conversationId, (prev) => {
        const errorMsgs = prev.map((m) => {
          if (m.id !== streamState.assistantMessageId) return m
          // 错误提示必须以独立 segment 追加：气泡在 segments 非空时只渲染 segments，
          // 仅写 content 用户看不到（表现为流式输出静默中断无提示）
          const errorSegment: MessageSegment = {
            id: `${m.id}_err_${Date.now()}`,
            type: 'answer' as const,
            content: errorText,
            isStreaming: false,
            isErrorNotice: true,
            timestamp: Date.now(),
            completedAt: Date.now(),
          }
          return {
            ...m,
            timestamp: Date.now(),
            isStreaming: false,
            isError: true,
            // 原地重试所需：失败请求所在的 IPC 会话 + 该次请求开始时的段边界
            failedSessionId: sessionId,
            failedRequestSegStart: peekLlmRequestSegStart(m.id),
            segments: (m.segments || []).map((s): MessageSegment => {
              // 工具调用未完成时标记为失败，避免 UI 永远停留在"生成参数中"/"执行中"
              if (s.type === 'tool_call' && !s.isToolComplete) {
                let parsedArgs = s.toolArgs
                if (s.isToolArgsStreaming && !parsedArgs && s.toolArgsRaw) {
                  try { parsedArgs = JSON.parse(s.toolArgsRaw) } catch { /* JSON 不完整 */ }
                }
                return {
                  ...s,
                  isStreaming: false,
                  isToolArgsStreaming: false,
                  isToolComplete: true,
                  toolArgs: parsedArgs,
                  // 调用被中断即失败：续写重放历史时按失败结果回放，避免模型误认为工具已成功
                  toolIsError: true,
                  toolError: tt('workbench.toolFailed'),
                  completedAt: s.completedAt || Date.now(),
                  collapsed: true,
                }
              }
              // delegation 段兜底：主管出错时若委托仍在进行中，标记为失败（排队中则标记取消）
              if (s.type === 'delegation' && (s.delegationStatus === 'streaming' || s.delegationStatus === 'queued')) {
                const cancelled = s.delegationStatus === 'queued'
                return {
                  ...s,
                  delegationStatus: cancelled ? 'cancelled' as const : 'failed' as const,
                  isToolComplete: true,
                  toolError: s.toolError || tt(cancelled ? 'workbench.runCancelled' : 'workbench.toolFailed'),
                  completedAt: s.completedAt || Date.now(),
                  collapsed: true,
                  subSegments: (s.subSegments || []).map(ss => ({
                    ...ss,
                    isStreaming: false,
                    isToolArgsStreaming: false,
                    isToolComplete: ss.isToolComplete ?? true,
                    completedAt: ss.completedAt || Date.now(),
                  })),
                }
              }
              return { ...s, isStreaming: false, isToolArgsStreaming: false, completedAt: s.completedAt || Date.now() }
            }).concat(errorSegment),
          }
        })

        // 持久化错误态消息（中断提醒在重载后仍可见）：只更新这一条
        const failedMsg = errorMsgs.find(m => m.id === streamState.assistantMessageId)
        if (failedMsg) {
          window.electronAPI.conversation.upsertMessage({
            id: streamState.conversationId,
            message: failedMsg,
            last_message_at: Math.floor(Date.now() / 1000),
          }).catch(() => {})
          invalidateFullMessages(streamState.conversationId)
        }

        return errorMsgs
      })

      streamState.isStreaming = false
      streamStatesRef.current.delete(sessionId)

      const anyStreaming = Array.from(streamStatesRef.current.values()).some(s => s.conversationId === streamState.conversationId && s.isStreaming)
      if (!anyStreaming) {
        syncActiveStreaming()
        if (activeConvIdStorageKey && localStorage.getItem(activeConvIdStorageKey) === streamState.conversationId) {
          localStorage.removeItem(activeConvIdStorageKey)
        }
        updateConvLastMessageAt(streamState.conversationId, Math.floor(Date.now() / 1000))
        // 出错同样视为本轮结束：继续发送排队消息
        depsRef.current.onConversationSettled?.(streamState.conversationId)
      }
      _lastAppliedEventSeq.delete(sessionId)
    }
    const errorCleanup = window.electronAPI.llm.onError(handleError)

    const dispatchSessionEvent = (channel: string, payload: any) => {
      switch (channel) {
        case IPC_CHANNELS.LLM_CHAT_CHUNK: handleChunk(payload); break
        case IPC_CHANNELS.LLM_THOUGHT: handleThought(payload); break
        case IPC_CHANNELS.AGENT_TOOL_CALL_DELTA: handleToolCallDelta(payload); break
        case IPC_CHANNELS.AGENT_TOOL_CALL: handleToolCall(payload); break
        case IPC_CHANNELS.AGENT_TOOL_RESULT: handleToolResult(payload); break
        case IPC_CHANNELS.AGENT_TOOL_PROGRESS: handleToolProgress(payload); break
        case IPC_CHANNELS.AGENT_ITERATION_START: handleIterationStart(payload); break
        case IPC_CHANNELS.AGENT_RUN_EVENT: handleRunEvent(payload); break
        case IPC_CHANNELS.LLM_CHAT_DONE: handleDone(payload); break
        case IPC_CHANNELS.LLM_CHAT_ERROR: handleError(payload); break
      }
    }
    _sessionEventDispatcher = (events) => {
      for (const event of events) {
        if (!event?.channel) continue
        dispatchSessionEvent(event.channel, event.payload)
      }
    }

    const cleanup = () => {
      chunkCleanup()
      thoughtCleanup()
      toolCallDeltaCleanup()
      toolCallCleanup()
      toolResultCleanup()
      toolProgressCleanup()
      iterationCleanup()
      runCleanup()
      doneCleanup()
      errorCleanup()
      _sessionEventDispatcher = null
    }
    _persistentListenersCleanup = cleanup
  }, [])

  /** 回放主进程已产生的会话事件（接入运行中会话/发起响应返回后补齐遗漏的增量） */
  const replaySessionEvents = useCallback((events: SessionEventRecord[]) => {
    if (!events || events.length === 0) return
    _sessionEventDispatcher?.(events)
  }, [])

  return { setupGlobalListeners, replaySessionEvents }
}
