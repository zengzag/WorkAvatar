// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'

/**
 * 流式结束回调：
 * 1. 某会话回复结束后通知续发其待发送队列（onConversationSettled）；
 * 2. 后台会话结束不能误关当前激活会话的流式状态，否则当前会话的排队消息会被提前触发。
 */

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

const { useStreamListeners } = await import('../../../src/hooks/useStreamListeners')

type DoneHandler = (data: { sessionId: string; metadata?: any }) => void

let doneHandler: DoneHandler | null = null

const noopListener = () => () => { /* noop */ }

;(globalThis as any).window.electronAPI = {
  llm: {
    onChunk: noopListener,
    onThought: noopListener,
    onToolCallDelta: noopListener,
    onToolCall: noopListener,
    onToolResult: noopListener,
    onToolProgress: noopListener,
    onIterationStart: noopListener,
    onRunEvent: noopListener,
    onDone: (cb: DoneHandler) => { doneHandler = cb; return () => { doneHandler = null } },
    onError: noopListener,
  },
  conversation: {
    upsertMessage: vi.fn(() => Promise.resolve()),
    update: vi.fn(() => Promise.resolve()),
  },
}

const makeStreamState = (conversationId: string) => ({
  isStreaming: true,
  conversationId,
  assistantMessageId: `${conversationId}_assistant`,
  segCounter: 0,
  toolCallCounter: 0,
  runCounter: 0,
  groupSeq: 0,
})

function renderProbe(deps: any) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  let setupGlobalListeners: (() => void) | null = null
  const Probe: React.FC = () => {
    const { setupGlobalListeners: setup } = useStreamListeners(deps)
    setupGlobalListeners = setup
    return null
  }
  act(() => { root.render(<Probe />) })
  return {
    setup: () => {
      expect(setupGlobalListeners).toBeTruthy()
      act(() => { setupGlobalListeners!() })
    },
    unmount: () => {
      act(() => { root.unmount() })
      container.remove()
    },
  }
}

function buildDeps(overrides: Record<string, any> = {}) {
  const streamStatesRef = { current: new Map<string, any>() }
  const activeConversationIdRef = { current: null as string | null }
  const isStreamingRef = { current: false }
  const setIsStreaming = vi.fn()
  const onConversationSettled = vi.fn()
  const deps = {
    streamStatesRef,
    conversationMessagesRef: { current: new Map() },
    activeConversationIdRef,
    activeConvIdStorageKey: null,
    updateConvMessages: vi.fn(),
    setIsStreaming,
    isStreamingRef,
    updateConvLastMessageAt: vi.fn(),
    onConversationSettled,
    ...overrides,
  }
  return { deps, streamStatesRef, activeConversationIdRef, setIsStreaming, onConversationSettled }
}

beforeAll(() => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  doneHandler = null
  vi.clearAllMocks()
})

describe('useStreamListeners 流式结束回调', () => {
  it('LLM 完成后助手消息时间更新为完成时间', () => {
    let result: any[] = []
    const updateConvMessages = vi.fn((_convId: string, updater: (prev: any[]) => any[]) => {
      result = updater([{
        id: 'conv-a_assistant',
        role: 'assistant',
        content: 'hi',
        timestamp: 1000,
        isStreaming: true,
        segments: [],
      }])
    })
    const { deps, streamStatesRef, activeConversationIdRef } = buildDeps({ updateConvMessages })
    activeConversationIdRef.current = 'conv-a'
    streamStatesRef.current.set('s1', makeStreamState('conv-a'))

    const probe = renderProbe(deps)
    probe.setup()

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(5000)
    try {
      act(() => { doneHandler!({ sessionId: 's1' }) })
    } finally {
      nowSpy.mockRestore()
    }

    expect(result[0].timestamp).toBe(5000)
    expect(result[0].isStreaming).toBe(false)
    probe.unmount()
  })

  it('会话回复结束后续发该会话的待发送队列', () => {
    const { deps, streamStatesRef, activeConversationIdRef, setIsStreaming, onConversationSettled } = buildDeps()
    activeConversationIdRef.current = 'conv-a'
    streamStatesRef.current.set('s1', makeStreamState('conv-a'))

    const probe = renderProbe(deps)
    probe.setup()
    expect(doneHandler).toBeTruthy()

    act(() => { doneHandler!({ sessionId: 's1' }) })

    expect(onConversationSettled).toHaveBeenCalledWith('conv-a')
    expect(setIsStreaming).toHaveBeenLastCalledWith(false)
    probe.unmount()
  })

  it('后台会话结束不会误关当前激活会话的流式状态', () => {
    const { deps, streamStatesRef, activeConversationIdRef, setIsStreaming, onConversationSettled } = buildDeps()
    // 激活会话 B 仍在流式中，后台会话 A 先结束
    activeConversationIdRef.current = 'conv-b'
    streamStatesRef.current.set('s1', makeStreamState('conv-a'))
    streamStatesRef.current.set('s2', makeStreamState('conv-b'))

    const probe = renderProbe(deps)
    probe.setup()

    act(() => { doneHandler!({ sessionId: 's1' }) })

    expect(onConversationSettled).toHaveBeenCalledWith('conv-a')
    // B 仍在回复：发送/停止状态必须保持为流式中
    expect(setIsStreaming).toHaveBeenLastCalledWith(true)
    probe.unmount()
  })
})
