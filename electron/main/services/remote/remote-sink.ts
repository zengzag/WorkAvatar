import { REMOTE_EVENT_ALLOWLIST } from '../../../shared/remote/channel-policy'

/**
 * 远程会话的发送目标：结构上兼容现有代码对 Electron.WebContents 的最小用法
 * （isDestroyed / send / once('destroyed')），可被直接放入 sessionWebContents、
 * unified-interaction 等以 WebContents 为键/目标的容器中。
 */
export class RemoteSessionSink {
  readonly kind = 'remote'
  readonly sessionId: string
  readonly deviceId: string
  deviceName: string
  readonly address: string
  readonly connectedAt = Date.now()
  appVersion?: string

  private destroyed = false
  private readonly destroyListeners: Array<() => void> = []
  private readonly sendFrame: (frame: unknown) => void

  constructor(init: {
    sessionId: string
    deviceId: string
    deviceName: string
    address: string
    appVersion?: string
    sendFrame: (frame: unknown) => void
  }) {
    this.sessionId = init.sessionId
    this.deviceId = init.deviceId
    this.deviceName = init.deviceName
    this.address = init.address
    this.appVersion = init.appVersion
    this.sendFrame = init.sendFrame
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  /** 仅推送白名单事件；会话级/广播级入口都会经过这里统一过滤 */
  send(channel: string, payload?: unknown): void {
    if (this.destroyed) return
    if (!REMOTE_EVENT_ALLOWLIST.has(channel)) return
    try {
      this.sendFrame({ t: 'event', ch: channel, payload })
    } catch {
      /* 发送失败由网关连接层处理 */
    }
  }

  /** 兼容 WebContents.once('destroyed', listener) */
  once(event: string, listener: () => void): void {
    if (event !== 'destroyed') return
    if (this.destroyed) {
      listener()
      return
    }
    this.destroyListeners.push(listener)
  }

  markDestroyed(): void {
    if (this.destroyed) return
    this.destroyed = true
    const listeners = this.destroyListeners.splice(0)
    for (const listener of listeners) {
      try {
        listener()
      } catch {
        /* 忽略销毁回调异常 */
      }
    }
  }
}

const remoteSinks = new Set<RemoteSessionSink>()

export function addRemoteSink(sink: RemoteSessionSink): void {
  remoteSinks.add(sink)
}

export function removeRemoteSink(sink: RemoteSessionSink): void {
  remoteSinks.delete(sink)
}

export function listRemoteSinks(): RemoteSessionSink[] {
  return Array.from(remoteSinks)
}

/** 向所有远程会话广播事件（白名单过滤在各 sink.send 内部完成） */
export function broadcastRemoteSessions(channel: string, payload?: unknown, exclude?: unknown): void {
  for (const sink of remoteSinks) {
    if (exclude && sink === exclude) continue
    sink.send(channel, payload)
  }
}
