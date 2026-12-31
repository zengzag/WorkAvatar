import { describe, it, expect, vi, afterEach } from 'vitest'
import { BrowserBridge } from '../../../src/web/bridge'
import { IPC_CHANNELS } from '../../../electron/shared/ipc-channels'
import { REMOTE_RECONNECTED_EVENT } from '../../../electron/shared/remote/protocol'

function stubBrowserGlobals() {
  const dispatchEvent = vi.fn()
  vi.stubGlobal('window', {
    dispatchEvent,
    setTimeout: (fn: (...args: any[]) => void, ms?: number) => setTimeout(fn, ms),
    clearTimeout: (id: any) => clearTimeout(id),
    setInterval: (fn: (...args: any[]) => void, ms?: number) => setInterval(fn, ms),
    clearInterval: (id: any) => clearInterval(id),
  })
  vi.stubGlobal('WebSocket', { OPEN: 1 })
  vi.stubGlobal('location', { host: '127.0.0.1:47820', protocol: 'https:' })
  return { dispatchEvent }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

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

  it('断线重连成功后派发原地恢复事件（不再整页刷新）', () => {
    const { dispatchEvent } = stubBrowserGlobals()
    const bridge = new BrowserBridge()

    // 首次连接：只建立连接，不触发重连恢复
    ;(bridge as any).handleFrame({ t: 'auth-ack', ok: true, hostName: 'host', hostVersion: '1' })
    expect(dispatchEvent).not.toHaveBeenCalled()

    // 再次握手成功视为断线重连：派发事件交由渲染端原地恢复，且不清空页面
    ;(bridge as any).handleFrame({ t: 'auth-ack', ok: true, hostName: 'host', hostVersion: '1' })
    expect(dispatchEvent).toHaveBeenCalledTimes(1)
    expect((dispatchEvent.mock.calls[0][0] as any).type).toBe(REMOTE_RECONNECTED_EVENT)
  })

  it('断线期间的 IPC 请求等待重连成功后继续发送', async () => {
    stubBrowserGlobals()
    const bridge = new BrowserBridge()
    const sent: any[] = []
    ;(bridge as any).ws = {
      readyState: 1,
      send: (raw: string) => { sent.push(JSON.parse(raw)) },
    }

    const pending = bridge.ipc.invoke(IPC_CHANNELS.LLM_LIST_ACTIVE_SESSIONS)
    await new Promise((resolve) => setTimeout(resolve, 0))
    // 未连接时先挂起，不立即失败也不发送
    expect(sent).toHaveLength(0)

    ;(bridge as any).handleFrame({ t: 'auth-ack', ok: true, hostName: 'host', hostVersion: '1' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ t: 'req', ch: IPC_CHANNELS.LLM_LIST_ACTIVE_SESSIONS })

    ;(bridge as any).handleFrame({ t: 'res', id: sent[0].id, ok: true, data: [{ sessionId: 's1' }] })
    await expect(pending).resolves.toEqual([{ sessionId: 's1' }])
  })
})
