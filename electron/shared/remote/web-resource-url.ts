/**
 * 浏览器模式下把 Electron 自定义协议地址转换为宿主 HTTPS 端点：
 * - wa-attachment://local/<name>  → /api/blob/attachment/<name>
 * - app-file:///C:/... | app-file://local/C:/... → /api/blob/file?path=<绝对路径>
 * - plugin://<id>/<rel> → /api/plugin/<id>/<rel>
 */
export function toBrowserResourceUrl(raw: string): string {
  if (!raw || typeof raw !== 'string') return raw
  if (raw.startsWith('wa-attachment://')) {
    try {
      const url = new URL(raw)
      if (url.hostname !== 'local') return raw
      const name = decodeURIComponent(url.pathname).replace(/^\/+/, '')
      if (!name) return raw
      return `/api/blob/attachment/${encodeURIComponent(name)}`
    } catch {
      return raw
    }
  }
  if (raw.startsWith('app-file://')) {
    try {
      const url = new URL(raw)
      let filePath = decodeURIComponent(url.pathname)
      if (filePath.startsWith('/') && /^\/[a-zA-Z]:/.test(filePath)) {
        filePath = filePath.slice(1)
      }
      if (!filePath) return raw
      return `/api/blob/file?path=${encodeURIComponent(filePath)}`
    } catch {
      return raw
    }
  }
  if (raw.startsWith('plugin://')) {
    try {
      const url = new URL(raw)
      const id = url.hostname
      const rel = url.pathname.replace(/^\/+/, '')
      if (!id) return raw
      return `/api/plugin/${encodeURIComponent(id)}/${rel}${url.search || ''}`
    } catch {
      return raw
    }
  }
  return raw
}

export function isCustomResourceUrl(raw: string): boolean {
  return (
    typeof raw === 'string' &&
    (raw.startsWith('wa-attachment://') || raw.startsWith('app-file://') || raw.startsWith('plugin://'))
  )
}
