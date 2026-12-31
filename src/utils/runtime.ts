/** 是否运行在浏览器直连模式（非 Electron 本地窗口） */
export function isBrowserRuntime(): boolean {
  if (typeof window === 'undefined') return false
  const api = (window as any).electronAPI
  return api?.remote?.isBrowser === true
}
