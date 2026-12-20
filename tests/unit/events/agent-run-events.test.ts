import { describe, it, expect } from 'vitest'
import { IPC_CHANNELS } from '../../../electron/shared/ipc-channels'
import {
  registerSessionWebContents,
  unregisterSessionWebContents,
  sendToSessionWebContents,
  getSessionEventHistory,
  registerSessionObserver,
  unregisterSessionObserver,
} from '../../../electron/main/ipc/agent-run-events'

function makeWc() {
  const sent: Array<{ channel: string; payload: any }> = []
  const wc = {
    isDestroyed: () => false,
    send: (channel: string, payload: any) => { sent.push({ channel, payload }) },
    once: () => {},
  } as any
  return { wc, sent }
}

describe('agent-run-events 会话事件历史', () => {
  it('推送事件带递增序号并记录历史，可完整回放', () => {
    const { wc, sent } = makeWc()
    registerSessionWebContents('s-history', wc)
    sendToSessionWebContents('s-history', IPC_CHANNELS.LLM_THOUGHT, { sessionId: 's-history', thought: '思考' })
    sendToSessionWebContents('s-history', IPC_CHANNELS.AGENT_TOOL_CALL, { sessionId: 's-history', id: 't1', name: 'file_list', args: {} })
    sendToSessionWebContents('s-history', IPC_CHANNELS.LLM_CHAT_CHUNK, { sessionId: 's-history', chunks: ['正文'] })

    expect(sent).toHaveLength(3)
    expect(sent[0].payload.__seq).toBeLessThan(sent[1].payload.__seq)
    expect(sent[1].payload.__seq).toBeLessThan(sent[2].payload.__seq)
    expect(sent[0].payload.thought).toBe('思考')

    const history = getSessionEventHistory('s-history')
    expect(history.map(e => e.channel)).toEqual([
      IPC_CHANNELS.LLM_THOUGHT,
      IPC_CHANNELS.AGENT_TOOL_CALL,
      IPC_CHANNELS.LLM_CHAT_CHUNK,
    ])
    expect(history[0].payload).toEqual(sent[0].payload)
    unregisterSessionWebContents('s-history')
  })

  it('会话结束后保留历史供回放，且不再向原窗口推送', () => {
    const { wc, sent } = makeWc()
    registerSessionWebContents('s-recent', wc)
    sendToSessionWebContents('s-recent', IPC_CHANNELS.LLM_CHAT_DONE, { sessionId: 's-recent' })
    unregisterSessionWebContents('s-recent')

    expect(sent).toHaveLength(1)
    expect(getSessionEventHistory('s-recent')).toHaveLength(1)

    sendToSessionWebContents('s-recent', IPC_CHANNELS.LLM_CHAT_CHUNK, { sessionId: 's-recent', chunks: ['迟到'] })
    expect(sent).toHaveLength(1)
  })

  it('未注册的会话不记录历史，但观察者仍能收到事件', () => {
    const { wc: observer, sent: observed } = makeWc()
    registerSessionObserver(observer)
    try {
      sendToSessionWebContents('s-unknown', IPC_CHANNELS.LLM_CHAT_CHUNK, { sessionId: 's-unknown', chunks: ['x'] })
      expect(getSessionEventHistory('s-unknown')).toEqual([])
      expect(observed).toHaveLength(1)
    } finally {
      unregisterSessionObserver(observer)
    }
  })

  it('已结束会话历史数量有上限，最旧的被淘汰', () => {
    for (let i = 0; i < 10; i += 1) {
      const { wc } = makeWc()
      registerSessionWebContents(`s-cap-${i}`, wc)
      sendToSessionWebContents(`s-cap-${i}`, IPC_CHANNELS.LLM_CHAT_DONE, { sessionId: `s-cap-${i}` })
      unregisterSessionWebContents(`s-cap-${i}`)
    }
    expect(getSessionEventHistory('s-cap-0')).toEqual([])
    expect(getSessionEventHistory('s-cap-9')).toHaveLength(1)
  })
})
