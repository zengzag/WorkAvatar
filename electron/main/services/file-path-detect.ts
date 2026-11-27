import fs from 'node:fs'
import path from 'node:path'
import type { DetectedFilePath } from '../../shared/channels/app'

/** 路径后出现这些字符时，说明已经进入正文/标点，可作为候选终点 */
const BOUNDARY_RE = /[\s,;:.!?()[\]{}'"`，。；：！？、（）【】《》“”‘’「」『』]/
/** 中日韩字符：路径后直接跟中文时，也需要在这里断开 */
const CJK_RE = /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF]/

/** 单条路径的最大探测长度，避免长正文逐字回退 */
const MAX_PATH_LENGTH = 260
/** 超长文本不做路径识别，避免大量 stat 阻塞主进程 */
const MAX_TEXT_LENGTH = 100_000

const isBoundary = (ch: string): boolean => BOUNDARY_RE.test(ch) || CJK_RE.test(ch)

/** 判断 i 处是否是绝对路径起点（Windows 盘符 / UNC / 非 Windows 平台的 /） */
const isPathStart = (text: string, i: number): boolean => {
  const prev = i > 0 ? text[i - 1] : ''
  const ch = text[i]
  if (/[A-Za-z]/.test(ch) && text[i + 1] === ':' && (text[i + 2] === '\\' || text[i + 2] === '/')) {
    return !/[A-Za-z0-9]/.test(prev)
  }
  if (ch === '\\' && text[i + 1] === '\\') {
    return !/[\\/]/.test(prev)
  }
  if (process.platform !== 'win32' && ch === '/' && !/[A-Za-z0-9:/\\]/.test(prev)) {
    return true
  }
  return false
}

const statPath = (candidate: string): { isDirectory: boolean } | null => {
  try {
    const stat = fs.statSync(candidate)
    return { isDirectory: stat.isDirectory() }
  } catch {
    return null
  }
}

/** 从 start 开始，找到最长的真实存在的路径片段 */
const matchExistingPath = (text: string, start: number): DetectedFilePath | null => {
  // 引号、尖括号、换行等不可能出现在路径里的字符作为硬边界
  let limit = text.length
  for (let i = start; i < text.length && i - start < MAX_PATH_LENGTH; i++) {
    const ch = text[i]
    if (ch === '\r' || ch === '\n' || ch === '"' || ch === '<' || ch === '>' || ch === '|' || ch === '*' || ch === '?') {
      limit = i
      break
    }
  }
  limit = Math.min(limit, start + MAX_PATH_LENGTH)
  if (limit - start < 3) return null

  // 候选终点：硬边界 + 正文/标点起始位置；从长到短尝试，保证取到完整路径
  const ends = [limit]
  for (let i = start + 1; i < limit; i++) {
    if (isBoundary(text[i])) ends.push(i)
  }
  ends.sort((a, b) => b - a)

  for (const end of ends) {
    if (end - start < 3) continue
    const candidate = text.slice(start, end)
    const info = statPath(candidate)
    if (!info) continue
    const name = path.basename(candidate.replace(/[\\/]+$/, '')) || candidate
    return { start, end, path: candidate, name, isDirectory: info.isDirectory }
  }
  return null
}

/** 在粘贴文本中识别真实存在的文件/文件夹路径 */
export function detectFilePaths(text: string): DetectedFilePath[] {
  if (!text || text.length > MAX_TEXT_LENGTH) return []
  const result: DetectedFilePath[] = []
  let i = 0
  while (i < text.length) {
    if (!isPathStart(text, i)) {
      i++
      continue
    }
    const matched = matchExistingPath(text, i)
    if (matched) {
      result.push(matched)
      i = matched.end
    } else {
      i++
    }
  }
  return result
}
