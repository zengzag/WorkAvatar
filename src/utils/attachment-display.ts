import { isBrowserRuntime } from './runtime'

const ATTACHMENT_REF_RE = /^wa-attachment:\/\/local\/([a-f0-9]{64}\.(?:png|jpe?g|gif|bmp|webp|tiff|svg))$/i

/**
 * 远程浏览器模式下图片附件拆成两套地址：
 * - thumb：优先使用宿主机已生成的 .llm.webp 压缩变体（长边 ≤1568px），用于聊天缩略图，显著降低移动流量
 * - full：原图地址，仅在用户点开大图预览时加载
 * 桌面端与非附件图片保持原地址不变。
 */
export function getAttachmentDisplayUrls(source: string): { thumb: string; full: string } {
  if (!source) return { thumb: source, full: source }
  if (isBrowserRuntime()) {
    const match = ATTACHMENT_REF_RE.exec(source)
    if (match) {
      const name = encodeURIComponent(match[1])
      const base = `/api/blob/attachment/${name}`
      return { thumb: `${base}?variant=llm`, full: base }
    }
  }
  return { thumb: source, full: source }
}
