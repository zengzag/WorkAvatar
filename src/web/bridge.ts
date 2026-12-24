import { createElectronAPI, type IpcLike, type RemoteRuntimeMeta } from '../../electron/preload/api-factory'
import { getChannelPolicy, REMOTE_EVENT_ALLOWLIST, REMOTE_LOCAL_OVERRIDES, BROWSER_LOCAL_OVERRIDES } from '../../electron/shared/remote/channel-policy'
import type { RemoteConnectionState, RemoteWindowContext } from '../../electron/shared/channels/remote'
import { REMOTE_PROTOCOL_VERSION } from '../../electron/shared/remote/protocol'
import { installResourceUrlRewrite } from './url-rewrite'

type EventListener = (event: any, ...args: any[]) => void
type StateListener = (ctx: RemoteWindowContext) => void

interface PendingInvoke {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: number
}

const RECONNECT_DELAYS = [1000, 2000, 4000, 8000, 15000]

/**
 * 浏览器桥：在浏览器里提供与 Electron preload 同契约的 window.electronAPI。
 * - 远程通道（read/write/elevated）经同源 WebSocket（/api/ws）发送 req/fire/event 帧
 * - 浏览器专属行为（窗口控制、本机对话框、上传等）在桥内直接降级或走 HTTPS 端点
 */
export class BrowserBridge {
  private ws: WebSocket | null = null
  private connected = false
  private everConnected = false
  private hostName = ''
  private hostVersion = ''
  private nextId = 1
  private pending = new Map<number, PendingInvoke>()
  private eventListeners = new Map<string, Set<EventListener>>()
  private stateListeners = new Set<StateListener>()
  private connectWaiters: Array<{ resolve: () => void; reject: (err: Error) => void; timer: number }> = []
  private reconnectTimer: number | null = null
  private reconnectAttempts = 0
  private closedByPage = false
  private authRedirecting = false

  readonly ipc: IpcLike = {
    invoke: (channel: string, ...args: any[]): Promise<any> => {
      const override = BROWSER_LOCAL_OVERRIDES[channel] || REMOTE_LOCAL_OVERRIDES[channel]
      if (override) return Promise.resolve(override())
      const policy = getChannelPolicy(channel)
      if (policy === 'local' || policy === 'deny') {
        return Promise.resolve({ success: false, error: 'REMOTE_UNSUPPORTED', channel })
      }
      return this.request(channel, args)
    },
    send: (channel: string, ...args: any[]): void => {
      if (BROWSER_LOCAL_OVERRIDES[channel] || REMOTE_LOCAL_OVERRIDES[channel]) return
      const policy = getChannelPolicy(channel)
      if (policy === 'local' || policy === 'deny') return
      const ws = this.ws
      if (!ws || ws.readyState !== WebSocket.OPEN) return
      try {
        ws.send(JSON.stringify({ t: 'fire', ch: channel, args }))
      } catch { /* ignore */ }
    },
    on: (channel: string, listener: (event: any, ...args: any[]) => void): (() => void) => {
      if (!REMOTE_EVENT_ALLOWLIST.has(channel)) return () => {}
      let set = this.eventListeners.get(channel)
      if (!set) {
        set = new Set()
        this.eventListeners.set(channel, set)
      }
      set.add(listener)
      return () => {
        const current = this.eventListeners.get(channel)
        if (!current) return
        current.delete(listener)
        if (current.size === 0) this.eventListeners.delete(channel)
      }
    },
    removeListener: (channel: string, listener: (event: any, ...args: any[]) => void) => {
      const current = this.eventListeners.get(channel)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) this.eventListeners.delete(channel)
    },
  }

  private get state(): RemoteConnectionState {
    if (this.connected) return 'connected'
    if (this.everConnected) return 'reconnecting'
    return 'connecting'
  }

  getContext(): RemoteWindowContext {
    return {
      connectionId: 'browser',
      name: this.hostName || location.host,
      address: location.host,
      state: this.state,
      hostName: this.hostName || undefined,
      hostVersion: this.hostVersion || undefined,
    }
  }

  onState(cb: StateListener): () => void {
    this.stateListeners.add(cb)
    return () => { this.stateListeners.delete(cb) }
  }

  private emitState(): void {
    const ctx = this.getContext()
    for (const cb of this.stateListeners) {
      try { cb(ctx) } catch { /* ignore */ }
    }
  }

  async connect(): Promise<void> {
    await this.openSocket()
  }

  private openSocket(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const waiter = { resolve: () => {}, reject: (_e: Error) => {}, timer: 0 }
      const finish = (err?: Error) => {
        if (settled) return
        settled = true
        window.clearTimeout(waiter.timer)
        const idx = this.connectWaiters.indexOf(waiter)
        if (idx >= 0) this.connectWaiters.splice(idx, 1)
        if (err) reject(err)
        else resolve()
      }
      waiter.resolve = () => finish()
      waiter.reject = (e: Error) => finish(e)
      waiter.timer = window.setTimeout(() => finish(new Error('REMOTE_CONNECT_TIMEOUT')), 10000)
      this.connectWaiters.push(waiter)

      const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
      const ws = new WebSocket(`${protocol}//${location.host}/api/ws`)
      this.ws = ws
      ws.onmessage = (ev) => {
        if (this.ws !== ws) return
        let frame: any
        try {
          frame = JSON.parse(String(ev.data))
        } catch {
          return
        }
        this.handleFrame(frame)
      }
      ws.onclose = (ev) => {
        if (this.ws !== ws) return
        this.ws = null
        this.connected = false
        this.rejectAllConnectWaiters(new Error('REMOTE_DISCONNECTED'))
        this.rejectAllPending('REMOTE_DISCONNECTED')
        this.emitState()
        if (ev?.code === 4003) {
          this.redirectToLogin()
          return
        }
        if (!this.closedByPage) this.scheduleReconnect()
      }
      ws.onerror = () => { /* close 事件统一处理 */ }
      window.addEventListener('beforeunload', () => {
        this.closedByPage = true
        try { ws.close() } catch { /* ignore */ }
      }, { once: true })
    })
  }

  private handleFrame(frame: any): void {
    if (!frame || typeof frame !== 'object') return
    if (frame.t === 'auth-ack') {
      if (frame.ok) {
        this.hostName = String(frame.hostName || '')
        this.hostVersion = String(frame.hostVersion || '')
        this.connected = true
        this.reconnectAttempts = 0
        const wasReconnect = this.everConnected
        this.everConnected = true
        this.emitState()
        this.resolveConnectWaiters()
        // 断线重连后刷新页面，让渲染层按现有恢复链路重建流状态（listActiveSessions）
        if (wasReconnect) {
          window.location.reload()
        }
      } else {
        this.rejectAllConnectWaiters(new Error(String(frame.error || 'REMOTE_AUTH_FAILED')))
      }
      return
    }
    if (frame.t === 'res') {
      const pending = this.pending.get(frame.id)
      if (!pending) return
      window.clearTimeout(pending.timer)
      this.pending.delete(frame.id)
      if (frame.ok) pending.resolve(frame.data)
      else pending.reject(new Error(String(frame.error || 'REMOTE_ERROR')))
      return
    }
    if (frame.t === 'event') {
      const listeners = this.eventListeners.get(String(frame.ch || ''))
      if (!listeners) return
      for (const listener of Array.from(listeners)) {
        try { listener(undefined, frame.payload) } catch { /* ignore */ }
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) return
    const delay = RECONNECT_DELAYS[Math.min(this.reconnectAttempts, RECONNECT_DELAYS.length - 1)]
    this.reconnectAttempts += 1
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null
      if (this.closedByPage) return
      this.openSocket().catch(() => {
        void this.handleReconnectFailure()
      })
    }, delay)
  }

  private redirectToLogin(): void {
    if (this.authRedirecting) return
    this.authRedirecting = true
    this.closedByPage = true
    window.location.reload()
  }

  /** 重连失败时探测凭证是否仍有效：已吊销/过期则回到登录页，网络不可达则继续退避重连 */
  private async handleReconnectFailure(): Promise<void> {
    if (this.closedByPage) return
    try {
      const res = await fetch('/api/auth/status', { cache: 'no-store', credentials: 'same-origin' })
      if (res.status === 401) {
        this.redirectToLogin()
        return
      }
    } catch {
      /* 主机离线或网络不可达，继续重试 */
    }
    this.scheduleReconnect()
  }

  private request(channel: string, args: unknown[]): Promise<unknown> {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN || !this.connected) {
      return Promise.reject(new Error('REMOTE_DISCONNECTED'))
    }
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('REMOTE_TIMEOUT'))
      }, 60 * 60 * 1000)
      this.pending.set(id, { resolve, reject, timer })
      try {
        ws.send(JSON.stringify({ t: 'req', id, ch: channel, args }))
      } catch (err: any) {
        window.clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error(String(err?.message || err)))
      }
    })
  }

  private resolveConnectWaiters(): void {
    for (const w of this.connectWaiters.splice(0)) {
      window.clearTimeout(w.timer)
      w.resolve()
    }
  }

  private rejectAllConnectWaiters(err: Error): void {
    for (const w of this.connectWaiters.splice(0)) {
      window.clearTimeout(w.timer)
      w.reject(err)
    }
  }

  private rejectAllPending(message: string): void {
    for (const [, pending] of this.pending) {
      window.clearTimeout(pending.timer)
      pending.reject(new Error(message))
    }
    this.pending.clear()
  }
}

async function uploadBrowserFile(file: File): Promise<{ path: string; name: string }> {
  const res = await fetch('/api/blob/upload', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-File-Name': encodeURIComponent(file.name || 'upload.bin'),
    },
    body: file,
  })
  const data = await res.json().catch(() => ({}))
  if (res.status === 401) {
    window.location.reload()
    throw new Error('REMOTE_NEED_AUTH')
  }
  if (!res.ok || !data?.success || !data?.path) {
    throw new Error(String(data?.error || `UPLOAD_FAILED_${res.status}`))
  }
  return { path: String(data.path), name: String(data.name || file.name || 'upload.bin') }
}

/**
 * 浏览器入口调用：建立 WS 连接、安装 URL 重写，并把 electronAPI 挂到 window。
 * 必须在渲染端主入口（main.tsx）加载前完成。
 */
export async function installWebBridge(): Promise<void> {
  installResourceUrlRewrite()
  const bridge = new BrowserBridge()
  await bridge.connect()
  const meta: RemoteRuntimeMeta = {
    isBrowser: true,
    platform: 'web',
    getWindowContext: async () => bridge.getContext(),
    onConnectionState: (cb) => bridge.onState(cb),
    uploadFile: uploadBrowserFile,
  }
  const api = createElectronAPI(bridge.ipc, meta)
  ;(window as any).electronAPI = {
    ...api,
    getPathForFile: () => '',
  }
  // 便于调试与协议版本对齐
  ;(window as any).__WA_WEB_PROTOCOL__ = REMOTE_PROTOCOL_VERSION
}
