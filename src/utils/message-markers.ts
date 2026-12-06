/** 用户消息里的文件/图片标记，与发送时写入的格式保持一致 */
const MARKER_RE = /<path>([\s\S]*?)<\/path>|<image>([\s\S]*?)<\/image>/g

export type MessageMarkerPart =
  | { type: 'text'; value: string }
  | { type: 'path'; value: string }
  | { type: 'image'; value: string }

/** 还原发送时对路径做的 XML 转义（& 需最后处理，避免二次解码） */
const decodeXmlEntities = (s: string): string =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

/** 拆分文本中的 <path>/<image> 标记；没有标记时返回 null */
export function splitMessageMarkers(text: string): MessageMarkerPart[] | null {
  const parts: MessageMarkerPart[] = []
  let lastIndex = 0
  let matched = false
  MARKER_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = MARKER_RE.exec(text)) !== null) {
    matched = true
    if (match.index > lastIndex) parts.push({ type: 'text', value: text.slice(lastIndex, match.index) })
    if (match[1] !== undefined) {
      const filePath = decodeXmlEntities(match[1])
      if (filePath) parts.push({ type: 'path', value: filePath })
    } else if (match[2] !== undefined) {
      const src = decodeXmlEntities(match[2])
      if (src) parts.push({ type: 'image', value: src })
    }
    lastIndex = MARKER_RE.lastIndex
  }
  if (!matched) return null
  if (lastIndex < text.length) parts.push({ type: 'text', value: text.slice(lastIndex) })
  return parts
}

export const getBaseName = (filePath: string): string => {
  const segments = filePath.split(/[\\/]/).filter(Boolean)
  return segments[segments.length - 1] || filePath
}

/** 复制用户消息：保留 <path> 标记，并把图片追加为 <image> 标记，便于粘贴回输入框 */
export function buildUserMessageCopyText(content: string, images?: string[] | null): string {
  const imageTags = (images || []).map((src) => `<image>${src}</image>`).join('')
  return `${content}${imageTags}`
}
