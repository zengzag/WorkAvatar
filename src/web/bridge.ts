import { createElectronAPI, type IpcLike, type RemoteRuntimeMeta } from '../../electron/preload/api-factory'
import { getChannelPolicy, REMOTE_EVENT_ALLOWLIST, REMOTE_LOCAL_OVERRIDES, BROWSER_LOCAL_OVERRIDES } from '../../electron/shared/remote/channel-policy'
import type { RemoteConnectionState, RemoteWindowContext } from '../../electron/shared/channels/remote'
import { REMOTE_PROTOCOL_VERSION, REMOTE_RECONNECTED_EVENT, REMOTE_UPLOAD_PROGRESS_EVENT } from '../../electron/shared/remote/protocol'
import { IPC_CHANNELS } from '../../electron/shared/ipc-channels'
import { installResourceUrlRewrite } from './url-rewrite'

type EventListener = (event: any, ...args: any[]) => void
type StateListener = (ctx: RemoteWindowContext) => void

interface PendingInvoke {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: number
}

interface Waiter {
  resolve: () => void
  reject: (err: Error) => void
  timer: number
}

/** 重连退避：前几次快速重试，之后指数退避，最长 15 秒 */
const RECONNECT_DELAYS = [500, 1000, 2000, 4000, 8000, 15000]
/** 心跳轮询间隔、正常心跳间隔、等待 pong 的超时 */
const HEARTBEAT_TICK_MS = 5 * 1000
const HEARTBEAT_INTERVAL_MS = 20 * 1000
const HEARTBEAT_PONG_TIMEOUT_MS = 10 * 1000
/** 断线期间 IPC 请求等待重连的最长时间 */
const CONNECT_WAIT_TIMEOUT_MS = 10 * 1000
/** 上传网络异常时的自动重试次数（总尝试次数） */
const UPLOAD_MAX_ATTEMPTS = 2
const UPLOAD_TIMEOUT_MS = 10 * 60 * 1000

let uploadEventSeq = 0

function emitUploadProgress(detail: { id: number; loaded: number; total: number; name?: string; done?: boolean }): void {
  try {
    if (typeof window === 'undefined') return
    const event = typeof CustomEvent === 'function'
      ? new CustomEvent(REMOTE_UPLOAD_PROGRESS_EVENT, { detail })
      : new Event(REMOTE_UPLOAD_PROGRESS_EVENT)
    window.dispatchEvent(event)
  } catch { /* ignore */ }
}

interface XhrUploadResult {
  status: number
  text: string
}

function xhrUpload(
  url: string,
  body: Blob,
  headers: Record<string, string>,
  onProgress?: (loaded: number, total: number) => void,
): Promise<XhrUploadResult> {
  return new Promise((resolve, reject) => {
    try {
      const xhr = new XMLHttpRequest()
      xhr.open('POST', url, true)
      xhr.withCredentials = true
      xhr.timeout = UPLOAD_TIMEOUT_MS
      for (const [key, value] of Object.entries(headers)) xhr.setRequestHeader(key, value)
      let lastEmit = 0
      let lastPct = -1
      xhr.upload.onprogress = (ev) => {
        if (!ev.lengthComputable || !onProgress) return
        const pct = ev.total > 0 ? Math.floor((ev.loaded / ev.total) * 100) : -1
        const now = Date.now()
        if (pct !== lastPct && (now - lastEmit >= 120 || pct >= 100)) {
          lastPct = pct
          lastEmit = now
          onProgress(ev.loaded, ev.total)
        }
      }
      xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText || '' })
      xhr.onerror = () => reject(new Error('NETWORK_ERROR'))
      xhr.ontimeout = () => reject(new Error('UPLOAD_TIMEOUT'))
      xhr.onabort = () => reject(new Error('UPLOAD_ABORTED'))
      xhr.send(body)
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

/** 移动网络偶发闪断时自动重试一次；HTTP 业务错误不重试 */
async function xhrUploadWithRetry(
  url: string,
  body: Blob,
  headers: Record<string, string>,
  onProgress?: (loaded: number, total: number) => void,
): Promise<XhrUploadResult> {
  let lastError: unknown
  for (let attempt = 0; attempt < UPLOAD_MAX_ATTEMPTS; attempt += 1) {
    try {
      return await xhrUpload(url, body, headers, onProgress)
    } catch (err) {
      lastError = err
      const code = err instanceof Error ? err.message : ''
      if (code !== 'NETWORK_ERROR' && code !== 'UPLOAD_TIMEOUT') break
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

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
  private connectWaiters: Waiter[] = []
  private connectionWaiters: Waiter[] = []
  private reconnectTimer: number | null = null
  private reconnectAttempts = 0
  private heartbeatTimer: number | null = null
  private awaitingPong = false
  private lastPingAt = 0
  private lifecycleBound = false
  private closedByPage = false
  private authRedirecting = false

  readonly ipc: IpcLike = {
    invoke: (channel: string, ...args: any[]): Promise<any> => {
      // 图片附件走 HTTP 二进制上传：避免 base64 经 WebSocket 触发 8MB 控制帧限制并支持上传进度
      if (channel === IPC_CHANNELS.ATTACHMENT_SAVE_DATA_URLS) {
        return this.saveAttachmentDataUrls(args[0])
      }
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
    this.bindLifecycle()
    await this.openSocket()
  }

  private bindLifecycle(): void {
    if (this.lifecycleBound) return
    if (typeof window === 'undefined' || typeof document === 'undefined') return
    this.lifecycleBound = true
    window.addEventListener('online', () => this.wake())
    window.addEventListener('pageshow', () => this.wake())
    window.addEventListener('beforeunload', () => this.handlePageUnload())
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.wake()
    })
  }

  private openSocket(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const waiter: Waiter = { resolve: () => {}, reject: () => {}, timer: 0 }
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
      this.connected = false
      this.stopHeartbeat()
      this.startHeartbeat(ws)
      ws.onmessage = (ev) => {
        if (this.ws !== ws) return
        // 任何回包都说明链路仍存活（pong / 事件 / 响应）
        this.awaitingPong = false
        let frame: any
        try {
          frame = JSON.parse(String(ev.data))
        } catch {
          return
        }
        this.handleFrame(frame)
      }
      ws.onclose = (ev) => {
        this.handleSocketClosed(ws, ev?.code)
      }
      ws.onerror = () => { /* close 事件统一处理 */ }
    })
  }

  private handleSocketClosed(ws: WebSocket, code?: number): void {
    if (this.ws !== ws) return
    this.ws = null
    this.connected = false
    this.stopHeartbeat()
    this.rejectAllConnectWaiters(new Error('REMOTE_DISCONNECTED'))
    this.rejectAllPending('REMOTE_DISCONNECTED')
    this.emitState()
    if (code === 4003) {
      this.redirectToLogin()
      return
    }
    if (!this.closedByPage) this.scheduleReconnect()
  }

  /** 主动舍弃已判定失效（半开/假在线）的连接并触发重连 */
  private dropSocket(ws: WebSocket): void {
    if (this.ws !== ws) return
    try {
      ws.onmessage = null
      ws.onclose = null
      ws.onerror = null
      ws.close()
    } catch { /* ignore */ }
    this.handleSocketClosed(ws)
  }

  private startHeartbeat(ws: WebSocket): void {
    this.stopHeartbeat()
    this.awaitingPong = false
    this.lastPingAt = Date.now()
    this.heartbeatTimer = window.setInterval(() => {
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return
      const now = Date.now()
      if (this.awaitingPong) {
        if (now - this.lastPingAt >= HEARTBEAT_PONG_TIMEOUT_MS) this.dropSocket(ws)
        return
      }
      if (now - this.lastPingAt >= HEARTBEAT_INTERVAL_MS) this.sendPing(ws)
    }, HEARTBEAT_TICK_MS)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    this.awaitingPong = false
  }

  private sendPing(ws: WebSocket): void {
    if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return
    this.awaitingPong = true
    this.lastPingAt = Date.now()
    try {
      ws.send(JSON.stringify({ t: 'ping' }))
    } catch {
      this.dropSocket(ws)
    }
  }

  private handleFrame(frame: any): void {
    if (!frame || typeof frame !== 'object') return
    if (frame.t === 'pong') return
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
        this.resolveConnectionWaiters()
        // 断线重连后不再整页刷新（避免重新下载/解析首屏资源），
        // 改为通知渲染端原地接入并回放会话事件恢复状态
        if (wasReconnect) this.notifyReconnected()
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

  private notifyReconnected(): void {
    try {
      if (typeof window === 'undefined') return
      const event = typeof CustomEvent === 'function'
        ? new CustomEvent(REMOTE_RECONNECTED_EVENT)
        : new Event(REMOTE_RECONNECTED_EVENT)
      window.dispatchEvent(event)
    } catch { /* ignore */ }
  }

  private scheduleReconnect(immediate = false): void {
    if (this.closedByPage || this.authRedirecting) return
    if (this.reconnectTimer !== null) return
    if (!immediate) this.reconnectAttempts += 1
    const delay = immediate ? 0 : RECONNECT_DELAYS[Math.min(this.reconnectAttempts, RECONNECT_DELAYS.length - 1)]
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null
      if (this.closedByPage || this.authRedirecting) return
      this.openSocket().catch(() => {
        void this.handleReconnectFailure()
      })
    }, delay)
  }

  /**
   * 网络恢复 / 回到前台时立即探测并唤醒重连：
   * 移动端后台会冻结定时器，仅靠退避计时可能迟迟不重连；页面切回前台主动探测更快恢复。
   */
  private wake(): void {
    if (this.closedByPage || this.authRedirecting) return
    const ws = this.ws
    if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      if (this.reconnectTimer !== null) {
        window.clearTimeout(this.reconnectTimer)
        this.reconnectTimer = null
      }
      this.reconnectAttempts = 0
      this.openSocket().catch(() => {
        void this.handleReconnectFailure()
      })
      return
    }
    if (ws.readyState === WebSocket.OPEN && this.connected) {
      const now = Date.now()
      if (this.awaitingPong && now - this.lastPingAt >= HEARTBEAT_PONG_TIMEOUT_MS) {
        this.dropSocket(ws)
        return
      }
      if (!this.awaitingPong) this.sendPing(ws)
    }
  }

  private handlePageUnload(): void {
    if (this.closedByPage) return
    this.closedByPage = true
    this.stopHeartbeat()
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    const ws = this.ws
    if (ws) {
      try { ws.close() } catch { /* ignore */ }
    }
  }

  private redirectToLogin(): void {
    if (this.authRedirecting) return
    this.authRedirecting = true
    this.closedByPage = true
    this.stopHeartbeat()
    this.rejectAllConnectWaiters(new Error('REMOTE_NEED_AUTH'))
    this.rejectConnectionWaiters(new Error('REMOTE_NEED_AUTH'))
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

  private async request(channel: string, args: unknown[]): Promise<unknown> {
    if (!this.connected || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      try {
        await this.waitForConnection(CONNECT_WAIT_TIMEOUT_MS)
      } catch {
        return Promise.reject(new Error('REMOTE_DISCONNECTED'))
      }
    }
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

  /** 断线期间的请求短暂等待重连，避免瞬时闪断让页面操作直接报错 */
  private waitForConnection(timeoutMs: number): Promise<void> {
    if (this.connected && this.ws?.readyState === WebSocket.OPEN) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        reject,
        timer: window.setTimeout(() => {
          const idx = this.connectionWaiters.indexOf(waiter)
          if (idx >= 0) this.connectionWaiters.splice(idx, 1)
          reject(new Error('REMOTE_DISCONNECTED'))
        }, timeoutMs),
      }
      this.connectionWaiters.push(waiter)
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

  private resolveConnectionWaiters(): void {
    for (const w of this.connectionWaiters.splice(0)) {
      window.clearTimeout(w.timer)
      w.resolve()
    }
  }

  private rejectConnectionWaiters(err: Error): void {
    for (const w of this.connectionWaiters.splice(0)) {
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

  /**
   * 浏览器端保存图片附件：data URL → Blob → HTTP 二进制 POST。
   * 契约与主进程 ATTACHMENT_SAVE_DATA_URLS 一致，失败项返回 null（调用方回退保留 data URL）。
   */
  private async saveAttachmentDataUrls(input: unknown): Promise<{ refs: Array<string | null> }> {
    const list = Array.isArray(input) ? input : []
    const refs = await Promise.all(list.map(async (item): Promise<string | null> => {
      if (typeof item !== 'string' || !item.startsWith('data:image/')) return null
      const id = ++uploadEventSeq
      let blob: Blob
      try {
        blob = await (await fetch(item)).blob()
      } catch {
        return null
      }
      emitUploadProgress({ id, loaded: 0, total: blob.size })
      try {
        const res = await xhrUploadWithRetry(
          '/api/blob/attachment',
          blob,
          { 'Content-Type': blob.type || 'application/octet-stream' },
          (loaded, total) => emitUploadProgress({ id, loaded, total }),
        )
        if (res.status === 401) {
          window.location.reload()
          return null
        }
        let data: any = {}
        try { data = JSON.parse(res.text) } catch { /* ignore */ }
        if (res.status >= 200 && res.status < 300 && data?.success && data?.ref) {
          return String(data.ref)
        }
        return null
      } catch {
        return null
      } finally {
        emitUploadProgress({ id, loaded: blob.size, total: blob.size, done: true })
      }
    }))
    return { refs }
  }
}

async function uploadBrowserFile(file: File): Promise<{ path: string; name: string }> {
  const name = file.name || 'upload.bin'
  const id = ++uploadEventSeq
  emitUploadProgress({ id, name, loaded: 0, total: file.size })
  try {
    const res = await xhrUploadWithRetry(
      '/api/blob/upload',
      file,
      {
        'Content-Type': 'application/octet-stream',
        'X-File-Name': encodeURIComponent(name),
      },
      (loaded, total) => emitUploadProgress({ id, name, loaded, total }),
    )
    if (res.status === 401) {
      window.location.reload()
      throw new Error('REMOTE_NEED_AUTH')
    }
    let data: any = {}
    try { data = JSON.parse(res.text) } catch { /* ignore */ }
    if (res.status < 200 || res.status >= 300 || !data?.success || !data?.path) {
      throw new Error(String(data?.error || `UPLOAD_FAILED_${res.status}`))
    }
    return { path: String(data.path), name: String(data.name || name) }
  } finally {
    emitUploadProgress({ id, name, loaded: file.size, total: file.size, done: true })
  }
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
