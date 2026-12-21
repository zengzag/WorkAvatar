import { ipcMain } from 'electron'
import { IPC_CHANNELS } from '../../shared/ipc-channels'
import type {
  BrowserActivityEvent,
  BrowserPreviewFrame,
  BrowserPreviewStartResult,
} from '../../shared/ipc-channels'
import BrowserService from '../services/browser.service'
import { broadcastToRenderers } from './_shared'

interface PreviewSender {
  send?: (channel: string, payload: unknown) => void
  once?: (event: string, listener: () => void) => void
  isDestroyed?: () => boolean
}

interface PreviewSubscription {
  sessionId: string
  sender: PreviewSender | undefined
  unsubscribe: () => void
}

/**
 * 浏览器预览与活动广播：
 * - 预览帧只推给订阅了对应会话的发起窗口（含远程会话），按需截帧不打扰其它窗口；
 * - 活动事件广播给所有渲染窗口，任务页据此自动在侧边栏打开浏览器预览。
 */
export function registerBrowserHandlers(): void {
  const service = BrowserService.getInstance()
  const subscriptions = new Map<number, PreviewSubscription>()
  let seq = 0

  service.setActivityListener((event: BrowserActivityEvent) => {
    try {
      broadcastToRenderers(IPC_CHANNELS.BROWSER_ACTIVITY, event)
    } catch { /* 窗口销毁等场景忽略 */ }
  })

  service.setPreviewFrameListener((sessionId: string, frame: BrowserPreviewFrame) => {
    for (const sub of subscriptions.values()) {
      if (sub.sessionId !== sessionId) continue
      try {
        if (sub.sender?.isDestroyed?.()) continue
        sub.sender?.send?.(IPC_CHANNELS.BROWSER_PREVIEW_EVENT, frame)
      } catch { /* 发送失败由下一帧重试 */ }
    }
  })

  ipcMain.handle(IPC_CHANNELS.BROWSER_PREVIEW_START, (event: any, params?: { sessionId?: string }): BrowserPreviewStartResult => {
    try {
      const sessionId = String(params?.sessionId || '').trim() || 'default'
      const id = ++seq
      const sender = event?.sender as PreviewSender | undefined
      const unsubscribe = service.subscribePreview(sessionId)
      subscriptions.set(id, { sessionId, sender, unsubscribe })
      try {
        sender?.once?.('destroyed', () => {
          const current = subscriptions.get(id)
          if (!current) return
          subscriptions.delete(id)
          current.unsubscribe()
        })
      } catch { /* ignore */ }
      return { ok: true, subscriptionId: id }
    } catch (error: any) {
      return { ok: false, error: String(error?.message || error) }
    }
  })

  ipcMain.handle(IPC_CHANNELS.BROWSER_PREVIEW_STOP, (_event: unknown, params?: { subscriptionId?: number }) => {
    const id = Number(params?.subscriptionId)
    const sub = subscriptions.get(id)
    if (sub) {
      subscriptions.delete(id)
      sub.unsubscribe()
    }
    return { ok: true }
  })
}
