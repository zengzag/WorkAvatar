import { isBrowserRuntime } from './runtime'

/**
 * 将本地文件绝对路径转换为可访问的 URL：
 * - Electron：app-file:// 协议 URL
 * - 浏览器：宿主 HTTPS 端点 /api/blob/file?path=...
 * 逐段 encodeURIComponent：encodeURI 不转义 # 与 ?，含这些字符的路径会被截断为 fragment/query。
 * 使用固定 host `local`：Chromium 会把 `app-file:///Users/...` 规范化成 `app-file://users/...`，
 * 把首段路径当作 host 并小写，导致宿主协议解析出的路径丢失首段。
 */
export function pathToAppFileUrl(filePath: string): string {
  if (isBrowserRuntime()) {
    return `/api/blob/file?path=${encodeURIComponent(filePath)}`
  }
  const normalized = filePath.replace(/\\/g, '/')
  const encoded = normalized
    .split('/')
    .map((seg, i) => {
      const e = encodeURIComponent(seg)
      // 盘符冒号（C:）不编码，保证 app-file://local/C:/... 的 URL 形式
      return i === 0 ? e.replace(/%3A/i, ':') : e
    })
    .join('/')
  return `app-file://local${encoded.startsWith('/') ? encoded : `/${encoded}`}`
}
