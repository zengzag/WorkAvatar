export type HostFsSortKey = 'name' | 'size' | 'mtime'
export type HostFsSortDir = 'asc' | 'desc'

export interface HostFsSortableEntry {
  name: string
  isDirectory: boolean
  size: number
  mtime: number
}

export interface HostFsCrumb {
  label: string
  path: string
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '-'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`
}

export function formatMtime(ms: number): string {
  if (!ms) return '-'
  try {
    return new Date(ms).toLocaleString()
  } catch {
    return '-'
  }
}

export function basenameOf(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, '')
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return idx >= 0 ? trimmed.slice(idx + 1) || trimmed : trimmed
}

export function extOf(name: string): string {
  const base = basenameOf(name)
  const idx = base.lastIndexOf('.')
  if (idx <= 0 || idx === base.length - 1) return ''
  return base.slice(idx + 1).toLowerCase()
}

function compareName(a: HostFsSortableEntry, b: HostFsSortableEntry): number {
  return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
}

/** 目录始终优先；目录内按名称，文件按所选字段排序 */
export function sortHostEntries<T extends HostFsSortableEntry>(
  entries: T[],
  key: HostFsSortKey,
  dir: HostFsSortDir,
): T[] {
  const factor = dir === 'desc' ? -1 : 1
  return [...entries].sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
    if (a.isDirectory) return compareName(a, b)
    if (key === 'size') return (a.size - b.size) * factor || compareName(a, b)
    if (key === 'mtime') return (a.mtime - b.mtime) * factor || compareName(a, b)
    return compareName(a, b) * factor
  })
}

export function filterHostEntries<T extends { name: string }>(entries: T[], keyword: string): T[] {
  const needle = keyword.trim().toLowerCase()
  if (!needle) return entries
  return entries.filter((entry) => entry.name.toLowerCase().includes(needle))
}

/** 把绝对路径拆成可点击的面包屑片段 */
export function buildPathCrumbs(fullPath: string): HostFsCrumb[] {
  const raw = String(fullPath || '').trim()
  if (!raw) return []
  const isUnc = /^\\\\/.test(raw)
  const sep = raw.includes('\\') ? '\\' : '/'
  const parts = raw.split(/[\\/]+/).filter(Boolean)
  if (parts.length === 0) {
    return raw === '/' || raw === '\\' ? [{ label: '/', path: raw }] : []
  }
  const crumbs: HostFsCrumb[] = []
  if (!isUnc && sep === '\\' && /^[a-zA-Z]:$/.test(parts[0])) {
    let acc = `${parts[0]}\\`
    crumbs.push({ label: parts[0], path: acc })
    for (let i = 1; i < parts.length; i += 1) {
      acc = acc.endsWith('\\') ? `${acc}${parts[i]}` : `${acc}\\${parts[i]}`
      crumbs.push({ label: parts[i], path: acc })
    }
    return crumbs
  }
  if (!isUnc && sep === '/') {
    crumbs.push({ label: '/', path: '/' })
    let acc = ''
    for (const part of parts) {
      acc += `/${part}`
      crumbs.push({ label: part, path: acc })
    }
    return crumbs
  }
  let acc = ''
  for (const part of parts) {
    acc = acc ? `${acc}${sep}${part}` : part
    crumbs.push({ label: part, path: acc })
  }
  return crumbs
}
