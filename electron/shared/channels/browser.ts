export const BROWSER_CHANNELS = {
  /** 订阅指定会话的浏览器实时预览（主进程按 ~2fps 截帧推送） */
  BROWSER_PREVIEW_START: 'browser:preview-start',
  /** 取消实时预览订阅 */
  BROWSER_PREVIEW_STOP: 'browser:preview-stop',
  /** 主进程 → 渲染进程：浏览器预览帧（JPEG data URL + 页面状态） */
  BROWSER_PREVIEW_EVENT: 'browser:preview-event',
  /** 主进程 → 渲染进程：智能体开始操作某会话的浏览器（侧边栏自动打开预览） */
  BROWSER_ACTIVITY: 'browser:activity',
} as const

export interface BrowserPreviewTabInfo {
  tabId: string
  url: string
  title: string
  active: boolean
}

export interface BrowserPreviewFrame {
  sessionId: string
  tabId: string | null
  url: string
  title: string
  tabs: BrowserPreviewTabInfo[]
  /** JPEG data URL；无打开页面时为空字符串 */
  dataUrl: string
  updatedAt: number
}

export interface BrowserPreviewStartParams {
  sessionId: string
}

export interface BrowserPreviewStartResult {
  ok: boolean
  subscriptionId?: number
  error?: string
}

export interface BrowserPreviewStopParams {
  subscriptionId: number
}

export interface BrowserActivityEvent {
  sessionId: string
  action: string
  url?: string
  title?: string
}
