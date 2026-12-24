/** 是否为 macOS 本地桌面窗口（浏览器直连模式 platform 为 'web'，不走 macOS 窗口控件） */
export function isMacDesktop(): boolean {
  const api = (window as any).electronAPI
  if (typeof api?.platform === 'string') return api.platform === 'darwin'
  return typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || '')
}
