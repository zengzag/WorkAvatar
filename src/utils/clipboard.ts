import { isBrowserRuntime } from './runtime'
import { toBrowserResourceUrl } from '../../electron/shared/remote/web-resource-url'

async function convertBlobToPng(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') return blob
  const bitmap = await createImageBitmap(blob)
  try {
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('canvas unavailable')
    ctx.drawImage(bitmap, 0, 0)
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
    if (!png) throw new Error('encode png failed')
    return png
  } finally {
    try { bitmap.close() } catch { /* ignore */ }
  }
}

/**
 * 复制图片到剪贴板：
 * - 浏览器远程模式：写入当前浏览器（终端设备）的剪贴板，而不是宿主机；
 *   附件引用先转换为 /api/blob/attachment 同源地址获取图片，再转为 PNG（ClipboardItem 兼容性最好）
 * - Electron 桌面端：沿用主进程解析 data URL / wa-attachment:// 引用
 */
export const copyImageToClipboard = async (source: string): Promise<boolean> => {
  if (!source) return false
  if (isBrowserRuntime()) {
    try {
      const url = source.startsWith('data:') ? source : toBrowserResourceUrl(source)
      const res = await fetch(url, { credentials: 'same-origin' })
      if (!res.ok) return false
      const blob = await convertBlobToPng(await res.blob())
      if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) return false
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
      return true
    } catch {
      return false
    }
  }
  try {
    const result = await window.electronAPI?.attachment?.copyImage(source)
    return !!result?.success
  } catch {
    return false
  }
}
