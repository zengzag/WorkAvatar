import { describe, it, expect, vi } from 'vitest'
import { IPC_CHANNELS } from '../../../electron/shared/ipc-channels'
import {
  RemoteSessionSink,
  addRemoteSink,
  removeRemoteSink,
  broadcastRemoteSessions,
} from '../../../electron/main/services/remote/remote-sink'

function makeSink(sessionId: string) {
  const frames: any[] = []
  const sink = new RemoteSessionSink({
    sessionId,
    deviceId: 'dev-1',
    deviceName: 'Test Device',
    address: '127.0.0.1',
    sendFrame: (frame) => frames.push(frame),
  })
  return { sink, frames }
}

describe('remote-sink', () => {
  it('仅推送事件白名单内的通道', () => {
    const { sink, frames } = makeSink('s1')
    sink.send(IPC_CHANNELS.LLM_CHAT_CHUNK, { sessionId: 'x', chunks: ['hi'] })
    sink.send(IPC_CHANNELS.WINDOW_ON_MAXIMIZED_CHANGE, true)
    sink.send(IPC_CHANNELS.APP_OPEN_EXTERNAL_FILE, '/tmp/a.md')
    expect(frames).toHaveLength(1)
    expect(frames[0]).toEqual({
      t: 'event',
      ch: IPC_CHANNELS.LLM_CHAT_CHUNK,
      payload: { sessionId: 'x', chunks: ['hi'] },
    })
  })

  it('销毁后不再发送并触发 destroyed 回调', () => {
    const { sink, frames } = makeSink('s2')
    const onDestroyed = vi.fn()
    sink.once('destroyed', onDestroyed)
    sink.markDestroyed()
    expect(sink.isDestroyed()).toBe(true)
    expect(onDestroyed).toHaveBeenCalledTimes(1)
    sink.send(IPC_CHANNELS.LLM_CHAT_CHUNK, { sessionId: 'x' })
    expect(frames).toHaveLength(0)
    // 销毁后注册的监听立即触发
    const late = vi.fn()
    sink.once('destroyed', late)
    expect(late).toHaveBeenCalledTimes(1)
  })

  it('广播覆盖所有远端会话并支持排除发起方', () => {
    const a = makeSink('sa')
    const b = makeSink('sb')
    addRemoteSink(a.sink)
    addRemoteSink(b.sink)
    try {
      broadcastRemoteSessions(IPC_CHANNELS.CONVERSATION_CHANGED, { id: 'c1', action: 'update' })
      expect(a.frames).toHaveLength(1)
      expect(b.frames).toHaveLength(1)

      broadcastRemoteSessions(IPC_CHANNELS.CONVERSATION_CHANGED, { id: 'c1', action: 'update' }, a.sink)
      expect(a.frames).toHaveLength(1)
      expect(b.frames).toHaveLength(2)
    } finally {
      removeRemoteSink(a.sink)
      removeRemoteSink(b.sink)
    }
  })
})
