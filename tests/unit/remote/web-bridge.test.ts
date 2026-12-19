import { describe, it, expect, vi } from 'vitest'
import { BrowserBridge } from '../../../src/web/bridge'
import { IPC_CHANNELS } from '../../../electron/shared/ipc-channels'

describe('BrowserBridge 事件订阅管理', () => {
  it('removeListener 与 on 返回的退订函数都能停止事件派发', () => {
    const bridge = new BrowserBridge()
    const viaRemove = vi.fn()
    const viaUnsub = vi.fn()
    const alive = vi.fn()

    bridge.ipc.on(IPC_CHANNELS.LLM_CHAT_CHUNK, viaRemove)
    bridge.ipc.removeListener(IPC_CHANNELS.LLM_CHAT_CHUNK, viaRemove)

    const unsub = bridge.ipc.on(IPC_CHANNELS.LLM_CHAT_CHUNK, viaUnsub)
    unsub()

    bridge.ipc.on(IPC_CHANNELS.LLM_CHAT_CHUNK, alive)
    ;(bridge as any).handleFrame({
      t: 'event',
      ch: IPC_CHANNELS.LLM_CHAT_CHUNK,
      payload: { chunks: ['hi'] },
    })

    expect(viaRemove).not.toHaveBeenCalled()
    expect(viaUnsub).not.toHaveBeenCalled()
    expect(alive).toHaveBeenCalledTimes(1)
    expect(alive).toHaveBeenCalledWith(undefined, { chunks: ['hi'] })
  })
})
