import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { App } from 'antd'
import type {
  ButlerBootstrap,
  ButlerEvent,
  ButlerJob,
  ButlerMessage,
  ButlerQuote,
  ButlerTurn,
} from '../../electron/shared/channels/butler'

export interface ButlerThreadState {
  loading: boolean
  messages: ButlerMessage[]
  turns: Record<string, ButlerTurn>
  jobs: Record<string, ButlerJob>
  totalMessages: number
  hasOlderMessages: boolean
  oldestSeq: number | null
  sending: boolean
}

function sortMessages(list: ButlerMessage[]): ButlerMessage[] {
  return [...list].sort((a, b) => a.seq - b.seq)
}

function isTerminalTurn(state?: string): boolean {
  return state === 'settled' || state === 'cancelled' || state === 'failed'
}

/**
 * 管家线程状态：并行轮次 + 独立流式 + 任务单。
 * 发送永不等待上一条回复；事件按 turnId / messageId 路由。
 */
export function useButlerThread() {
  const { message: toast } = App.useApp()
  const [loading, setLoading] = useState(true)
  const [messages, setMessages] = useState<ButlerMessage[]>([])
  const [turns, setTurns] = useState<Record<string, ButlerTurn>>({})
  const [jobs, setJobs] = useState<Record<string, ButlerJob>>({})
  const [totalMessages, setTotalMessages] = useState(0)
  const [hasOlderMessages, setHasOlderMessages] = useState(false)
  const [oldestSeq, setOldestSeq] = useState<number | null>(null)
  const [sending, setSending] = useState(false)
  const tempIdRef = useRef<string | null>(null)
  const clientIdRef = useRef<string | null>(null)
  const tempContentRef = useRef<string>('')

  const mergeMessages = useCallback((incoming: ButlerMessage[]) => {
    setMessages(prev => {
      const map = new Map(prev.map(item => [item.id, item]))
      for (const item of incoming) map.set(item.id, item)
      return sortMessages(Array.from(map.values()))
    })
  }, [])

  const upsertMessage = useCallback((incoming: ButlerMessage) => {
    setMessages(prev => {
      const idx = prev.findIndex(item => item.id === incoming.id)
      if (idx === -1) return sortMessages([...prev, incoming])
      const next = [...prev]
      next[idx] = incoming
      return next
    })
  }, [])

  const applyBootstrap = useCallback((data: ButlerBootstrap) => {
    setMessages(sortMessages(data.messages))
    setTurns(Object.fromEntries(data.turns.map(turn => [turn.id, turn])))
    setJobs(Object.fromEntries(data.jobs.map(job => [job.id, job])))
    setTotalMessages(data.totalMessages)
    setHasOlderMessages(data.hasOlderMessages)
    setOldestSeq(data.oldestSeq)
  }, [])

  useEffect(() => {
    let alive = true
    window.electronAPI.butler.bootstrap()
      .then((data) => {
        if (alive && data && !('error' in (data as any))) applyBootstrap(data as ButlerBootstrap)
      })
      .catch((err: any) => toast.error(err?.message || String(err)))
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [applyBootstrap, toast])

  useEffect(() => {
    const off = window.electronAPI.butler.onEvent((event: ButlerEvent) => {
      switch (event.type) {
        case 'message':
          // 服务端已落库的正式消息到达：移除同 clientMessageId 的乐观占位
          if (event.message.role === 'user' && tempIdRef.current && event.message.content === tempContentRef.current) {
            setMessages(prev => prev.filter(item => item.id !== tempIdRef.current))
            tempIdRef.current = null
            tempContentRef.current = ''
          }
          upsertMessage(event.message)
          break
        case 'delta':
          setMessages(prev => prev.map(item => (
            item.id === event.messageId ? { ...item, content: item.content + event.delta } : item
          )))
          break
        case 'turn':
          setTurns(prev => ({ ...prev, [event.turn.id]: event.turn }))
          break
        case 'job':
          setJobs(prev => ({ ...prev, [event.job.id]: event.job }))
          break
        case 'deleted':
          setMessages(prev => prev.filter(item => !event.messageIds.includes(item.id)))
          if (event.turnId) {
            setTurns(prev => {
              const next = { ...prev }
              delete next[event.turnId!]
              return next
            })
          }
          setTotalMessages(prev => Math.max(0, prev - event.messageIds.length))
          break
        default:
          break
      }
    })
    return () => { off() }
  }, [upsertMessage])

  const refreshJobs = useCallback(async () => {
    try {
      const list = await window.electronAPI.butler.listJobs(40)
      if (!Array.isArray(list)) return
      setJobs(Object.fromEntries(list.map(job => [job.id, job])))
    } catch { /* ignore */ }
  }, [])

  // 兜底轮询：执行层进度不产生高频事件，任务卡每 3 秒对齐一次
  useEffect(() => {
    const timer = setInterval(() => { void refreshJobs() }, 3000)
    return () => clearInterval(timer)
  }, [refreshJobs])

  const send = useCallback(async (text: string, quote?: ButlerQuote) => {
    const content = text.trim()
    if (!content) return false
    const clientMessageId = `client_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    clientIdRef.current = clientMessageId
    tempContentRef.current = content
    const tempId = `local_${clientMessageId}`
    tempIdRef.current = tempId
    const tempTurnId = `local_turn_${clientMessageId}`
    // 乐观占位：立即出现在时间线，不等待服务端
    const optimistic: ButlerMessage = {
      id: tempId,
      threadId: 'butler:main',
      turnId: tempTurnId,
      seq: Number.MAX_SAFE_INTEGER - 1,
      role: 'user',
      kind: 'user',
      content,
      quote,
      createdAt: Date.now(),
    }
    setMessages(prev => sortMessages([...prev, optimistic]))
    setTurns(prev => ({
      ...prev,
      [tempTurnId]: {
        id: tempTurnId,
        threadId: 'butler:main',
        userMessageId: tempId,
        state: 'queued',
        quote,
        createdAt: Math.floor(Date.now() / 1000),
      },
    }))
    setSending(true)
    try {
      const result = await window.electronAPI.butler.send({
        text: content,
        quoteMessageId: quote?.messageId,
        clientMessageId,
      })
      if (result && 'error' in result) {
        throw new Error(result.error)
      }
      const data = result as { turn: ButlerTurn; message: ButlerMessage }
      // 服务端事件可能先于本次响应到达，按 id 去重避免同一条用户消息重复出现
      setMessages(prev => sortMessages([
        ...prev.filter(item => item.id !== tempId && item.id !== data.message.id),
        data.message,
      ]))
      setTurns(prev => {
        const next = { ...prev }
        delete next[tempTurnId]
        next[data.turn.id] = data.turn
        return next
      })
      // 并行发送时只能清理本次发送的占位，不能影响其它在途消息
      if (tempIdRef.current === tempId) {
        tempIdRef.current = null
        tempContentRef.current = ''
      }
      return true
    } catch (err: any) {
      setMessages(prev => prev.map(item => (
        item.id === tempId ? { ...item, kind: 'error', content: `${content}\n\n${err?.message || String(err)}` } : item
      )))
      setTurns(prev => {
        const next = { ...prev }
        delete next[tempTurnId]
        return next
      })
      if (tempIdRef.current === tempId) {
        tempIdRef.current = null
        tempContentRef.current = ''
      }
      toast.error(err?.message || String(err))
      return false
    } finally {
      setSending(false)
    }
  }, [toast])

  const loadOlder = useCallback(async () => {
    if (oldestSeq === null) return
    try {
      const page = await window.electronAPI.butler.history({ beforeSeq: oldestSeq, limit: 60 })
      if (!page) return
      mergeMessages(page.messages)
      setHasOlderMessages(page.hasOlder)
      setOldestSeq(page.oldestSeq)
      setTotalMessages(page.total)
    } catch { /* ignore */ }
  }, [oldestSeq, mergeMessages])

  const cancelTurn = useCallback(async (turnId: string) => {
    try {
      await window.electronAPI.butler.cancelTurn(turnId)
    } catch { /* ignore */ }
  }, [])

  const deleteMessage = useCallback(async (messageId: string): Promise<boolean> => {
    try {
      const result = await window.electronAPI.butler.deleteMessage(messageId)
      if (result && !result.success) throw new Error(result.error || '删除失败')
      const ids = result?.messageIds || []
      if (ids.length > 0) {
        setMessages(prev => prev.filter(item => !ids.includes(item.id)))
        setTotalMessages(prev => Math.max(0, prev - ids.length))
      }
      if (result?.turnId) {
        setTurns(prev => {
          const next = { ...prev }
          delete next[result.turnId!]
          return next
        })
      }
      return true
    } catch (err: any) {
      toast.error(err?.message || String(err))
      return false
    }
  }, [toast])

  const cancelJob = useCallback(async (jobId: string) => {
    try {
      const job = await window.electronAPI.butler.cancelJob(jobId)
      if (job) setJobs(prev => ({ ...prev, [job.id]: job }))
      toast.success('任务已停止，已保留当前结果')
    } catch (err: any) {
      toast.error(err?.message || String(err))
    }
  }, [toast])

  /** 停止看板中的单个任务（只影响该执行者） */
  const cancelTask = useCallback(async (jobId: string, runId: string) => {
    try {
      const job = await window.electronAPI.butler.cancelTask(jobId, runId)
      if (job) setJobs(prev => ({ ...prev, [job.id]: job }))
      toast.success('任务已停止，已保留当前结果')
    } catch (err: any) {
      toast.error(err?.message || String(err))
    }
  }, [toast])

  const openJob = useCallback(async (jobId: string) => {
    try {
      const job = await window.electronAPI.butler.getJob(jobId)
      if (job) setJobs(prev => ({ ...prev, [job.id]: job }))
      return job
    } catch {
      return null
    }
  }, [])

  const runningTurnCount = useMemo(
    () => Object.values(turns).filter(turn => !isTerminalTurn(turn.state)).length,
    [turns],
  )
  const runningJobCount = useMemo(
    () => Object.values(jobs).filter(job => job.status === 'running').length,
    [jobs],
  )

  return {
    loading,
    messages,
    turns,
    jobs,
    totalMessages,
    hasOlderMessages,
    oldestSeq,
    sending,
    runningTurnCount,
    runningJobCount,
    send,
    loadOlder,
    cancelTurn,
    deleteMessage,
    cancelJob,
    cancelTask,
    refreshJobs,
    openJob,
  }
}
