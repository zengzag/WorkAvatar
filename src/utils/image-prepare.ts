import { isBrowserRuntime } from './runtime'

/**
 * 浏览器远程模式下的图片预处理：
 * - 手机拍摄的原图常见 4~12MB，直接以 base64 走 WebSocket 会触发 8MB 控制帧上限导致断线；
 * - 同时会让宿主机存储与后续远程预览流量暴涨。
 * 因此仅在浏览器模式对超大文件/超大分辨率图片做缩放与重编码，桌面端保持原图。
 */
const COMPRESS_FILE_THRESHOLD_BYTES = 1 * 1024 * 1024
const MAX_IMAGE_EDGE = 2048
const ENCODE_QUALITY = 0.85
const SKIP_TYPES = new Set(['image/gif', 'image/svg+xml'])

export interface PreparedImage {
  dataUrl: string
  name: string
  changed: boolean
}

/** 判断浏览器端图片是否需要缩放/重编码（纯函数，便于测试） */
export function shouldReencodeBrowserImage(input: {
  size: number
  width: number
  height: number
  type: string
}): boolean {
  if (!input.type || !input.type.startsWith('image/')) return false
  if (SKIP_TYPES.has(input.type.toLowerCase())) return false
  if (input.size > COMPRESS_FILE_THRESHOLD_BYTES) return true
  return Math.max(input.width, input.height) > MAX_IMAGE_EDGE
}

function replaceExtension(name: string, ext: string): string {
  const base = String(name || 'image').replace(/\.[^./\\]+$/, '') || 'image'
  return `${base}.${ext}`
}

/** 浏览器模式按需压缩图片，返回可直接上传的 data URL；任何失败都回退原图 */
export async function prepareBrowserImageFile(
  file: Blob,
  originalName: string,
  rawDataUrl: string,
): Promise<PreparedImage> {
  if (!isBrowserRuntime()) {
    return { dataUrl: rawDataUrl, name: originalName, changed: false }
  }
  let bitmap: ImageBitmap | null = null
  try {
    // imageOrientation: from-image 遵循手机照片的 EXIF 方向，避免压缩后图片旋转
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' } as ImageBitmapOptions)
  } catch {
    return { dataUrl: rawDataUrl, name: originalName, changed: false }
  }
  try {
    const type = file.type || rawDataUrl.slice(5, rawDataUrl.indexOf(';'))
    if (!shouldReencodeBrowserImage({ size: file.size, width: bitmap.width, height: bitmap.height, type })) {
      return { dataUrl: rawDataUrl, name: originalName, changed: false }
    }
    const maxEdge = Math.max(bitmap.width, bitmap.height)
    const scale = maxEdge > MAX_IMAGE_EDGE ? MAX_IMAGE_EDGE / maxEdge : 1
    const width = Math.max(1, Math.round(bitmap.width * scale))
    const height = Math.max(1, Math.round(bitmap.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) return { dataUrl: rawDataUrl, name: originalName, changed: false }
    ctx.drawImage(bitmap, 0, 0, width, height)

    const keepAlpha = type === 'image/png' || type === 'image/webp'
    let outType = keepAlpha ? 'image/webp' : 'image/jpeg'
    let dataUrl = canvas.toDataURL(outType, ENCODE_QUALITY)
    if (!dataUrl.startsWith(`data:${outType};base64,`)) {
      // 浏览器不支持该编码（如旧版 Safari 不支持 canvas WebP 编码）时回退
      outType = keepAlpha ? 'image/png' : 'image/jpeg'
      dataUrl = canvas.toDataURL(outType)
    }
    // 重编码后没有变小就保留原图，避免劣化画质
    if (dataUrl.length >= rawDataUrl.length) {
      return { dataUrl: rawDataUrl, name: originalName, changed: false }
    }
    const ext = outType === 'image/webp' ? 'webp' : outType === 'image/png' ? 'png' : 'jpg'
    return { dataUrl, name: replaceExtension(originalName, ext), changed: true }
  } catch {
    return { dataUrl: rawDataUrl, name: originalName, changed: false }
  } finally {
    try { bitmap.close() } catch { /* ignore */ }
  }
}
