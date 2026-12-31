export interface HostFsTag {
  id: string
  name: string
  color: string
}

export interface HostFsBookmark {
  path: string
  name: string
}

export interface HostFsTaggedEntry {
  name: string
  isDirectory: boolean
  tagIds: string[]
}

export interface HostFsPrefs {
  bookmarks: HostFsBookmark[]
  tags: HostFsTag[]
  /** key 为规范化路径 */
  tagged: Record<string, HostFsTaggedEntry>
  lastPath: string
}

export interface HostFsTaggedItem {
  path: string
  name: string
  isDirectory: boolean
  tagIds: string[]
}

export type HostFsTagError = 'EMPTY' | 'DUPLICATE' | 'LIMIT'

export const HOST_FS_PREFS_KEY = 'wa.hostFs.prefs.v1'
export const HOST_FS_TAG_COLORS = ['#3b82f6', '#8b5cf6', '#ec4899', '#f59e0b', '#10b981', '#06b6d4', '#ef4444', '#64748b']
export const MAX_HOST_FS_TAGS = 50
export const MAX_HOST_FS_BOOKMARKS = 200
export const MAX_HOST_FS_TAGGED = 2000

export function normalizeHostFsPath(input: string): string {
  const trimmed = String(input || '').trim()
  if (!trimmed) return ''
  if (trimmed === '/' || trimmed === '\\') return trimmed
  if (/^[a-zA-Z]:[\\/]*$/.test(trimmed)) return `${trimmed.slice(0, 2)}${trimmed.includes('\\') ? '\\' : '/'}`
  const stripped = trimmed.replace(/[\\/]+$/, '')
  return stripped || trimmed
}

export function sameHostFsPath(a: string, b: string): boolean {
  if (!a || !b) return false
  return normalizeHostFsPath(a).toLowerCase() === normalizeHostFsPath(b).toLowerCase()
}

export function createEmptyHostFsPrefs(): HostFsPrefs {
  return { bookmarks: [], tags: [], tagged: {}, lastPath: '' }
}

export function sanitizeHostFsPrefs(input: unknown): HostFsPrefs {
  const prefs = createEmptyHostFsPrefs()
  if (!input || typeof input !== 'object') return prefs
  const raw = input as Record<string, unknown>
  if (Array.isArray(raw.bookmarks)) {
    for (const item of raw.bookmarks) {
      if (!item || typeof item !== 'object') continue
      const path = normalizeHostFsPath(String((item as any).path || ''))
      if (!path) continue
      if (prefs.bookmarks.some((b) => sameHostFsPath(b.path, path))) continue
      if (prefs.bookmarks.length >= MAX_HOST_FS_BOOKMARKS) break
      const name = String((item as any).name || '').trim() || path
      prefs.bookmarks.push({ path, name })
    }
  }
  if (Array.isArray(raw.tags)) {
    for (const item of raw.tags) {
      if (!item || typeof item !== 'object') continue
      const id = String((item as any).id || '').trim()
      const name = String((item as any).name || '').trim().slice(0, 24)
      if (!id || !name) continue
      if (prefs.tags.some((tag) => tag.id === id || tag.name.toLowerCase() === name.toLowerCase())) continue
      if (prefs.tags.length >= MAX_HOST_FS_TAGS) break
      const color = /^#[0-9a-f]{3,8}$/i.test(String((item as any).color || ''))
        ? String((item as any).color)
        : HOST_FS_TAG_COLORS[prefs.tags.length % HOST_FS_TAG_COLORS.length]
      prefs.tags.push({ id, name, color })
    }
  }
  if (raw.tagged && typeof raw.tagged === 'object') {
    const validTagIds = new Set(prefs.tags.map((tag) => tag.id))
    for (const [rawPath, value] of Object.entries(raw.tagged as Record<string, unknown>)) {
      const path = normalizeHostFsPath(rawPath)
      if (!path || !value || typeof value !== 'object') continue
      if (Object.keys(prefs.tagged).length >= MAX_HOST_FS_TAGGED) break
      const entry = value as Record<string, unknown>
      const tagIds = Array.isArray(entry.tagIds)
        ? Array.from(new Set(entry.tagIds.map((id) => String(id)).filter((id) => validTagIds.has(id))))
        : []
      if (tagIds.length === 0) continue
      prefs.tagged[path] = {
        name: String(entry.name || '').trim() || path,
        isDirectory: entry.isDirectory === true,
        tagIds,
      }
    }
  }
  prefs.lastPath = normalizeHostFsPath(String(raw.lastPath || ''))
  return prefs
}

export function loadHostFsPrefs(): HostFsPrefs {
  try {
    if (typeof localStorage === 'undefined') return createEmptyHostFsPrefs()
    const raw = localStorage.getItem(HOST_FS_PREFS_KEY)
    if (!raw) return createEmptyHostFsPrefs()
    return sanitizeHostFsPrefs(JSON.parse(raw))
  } catch {
    return createEmptyHostFsPrefs()
  }
}

export function saveHostFsPrefs(prefs: HostFsPrefs): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(HOST_FS_PREFS_KEY, JSON.stringify(prefs))
  } catch {
    /* 存储不可用时静默降级 */
  }
}

export function isHostFsBookmarked(prefs: HostFsPrefs, path: string): boolean {
  return prefs.bookmarks.some((bookmark) => sameHostFsPath(bookmark.path, path))
}

export function addHostFsBookmark(prefs: HostFsPrefs, path: string, name?: string): HostFsPrefs {
  const normalized = normalizeHostFsPath(path)
  if (!normalized) return prefs
  if (isHostFsBookmarked(prefs, normalized)) return prefs
  if (prefs.bookmarks.length >= MAX_HOST_FS_BOOKMARKS) return prefs
  return {
    ...prefs,
    bookmarks: [...prefs.bookmarks, { path: normalized, name: String(name || '').trim() || normalized }],
  }
}

export function removeHostFsBookmark(prefs: HostFsPrefs, path: string): HostFsPrefs {
  const next = prefs.bookmarks.filter((bookmark) => !sameHostFsPath(bookmark.path, path))
  return next.length === prefs.bookmarks.length ? prefs : { ...prefs, bookmarks: next }
}

export function toggleHostFsBookmark(prefs: HostFsPrefs, path: string, name?: string): HostFsPrefs {
  if (isHostFsBookmarked(prefs, path)) return removeHostFsBookmark(prefs, path)
  return addHostFsBookmark(prefs, path, name)
}

export function addHostFsTag(
  prefs: HostFsPrefs,
  rawName: string,
): { prefs: HostFsPrefs; tag: HostFsTag | null; error?: HostFsTagError } {
  const name = String(rawName || '').trim().slice(0, 24)
  if (!name) return { prefs, tag: null, error: 'EMPTY' }
  if (prefs.tags.some((tag) => tag.name.toLowerCase() === name.toLowerCase())) {
    return { prefs, tag: null, error: 'DUPLICATE' }
  }
  if (prefs.tags.length >= MAX_HOST_FS_TAGS) return { prefs, tag: null, error: 'LIMIT' }
  const tag: HostFsTag = {
    id: `tag-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    name,
    color: HOST_FS_TAG_COLORS[prefs.tags.length % HOST_FS_TAG_COLORS.length],
  }
  return { prefs: { ...prefs, tags: [...prefs.tags, tag] }, tag }
}

export function renameHostFsTag(prefs: HostFsPrefs, id: string, rawName: string): HostFsPrefs {
  const name = String(rawName || '').trim().slice(0, 24)
  if (!name) return prefs
  if (prefs.tags.some((tag) => tag.id !== id && tag.name.toLowerCase() === name.toLowerCase())) return prefs
  let changed = false
  const tags = prefs.tags.map((tag) => {
    if (tag.id !== id || tag.name === name) return tag
    changed = true
    return { ...tag, name }
  })
  return changed ? { ...prefs, tags } : prefs
}

export function deleteHostFsTag(prefs: HostFsPrefs, id: string): HostFsPrefs {
  if (!prefs.tags.some((tag) => tag.id === id)) return prefs
  const tagged: Record<string, HostFsTaggedEntry> = {}
  for (const [path, entry] of Object.entries(prefs.tagged)) {
    const tagIds = entry.tagIds.filter((tagId) => tagId !== id)
    if (tagIds.length > 0) tagged[path] = { ...entry, tagIds }
  }
  return {
    ...prefs,
    tags: prefs.tags.filter((tag) => tag.id !== id),
    tagged,
  }
}

function findTaggedKey(prefs: HostFsPrefs, path: string): string | null {
  const normalized = normalizeHostFsPath(path)
  if (!normalized) return null
  if (prefs.tagged[normalized]) return normalized
  for (const existing of Object.keys(prefs.tagged)) {
    if (sameHostFsPath(existing, normalized)) return existing
  }
  return null
}

export function getHostFsPathTagIds(prefs: HostFsPrefs, path: string): string[] {
  const key = findTaggedKey(prefs, path)
  return key ? prefs.tagged[key].tagIds : []
}

export function setHostFsPathTags(
  prefs: HostFsPrefs,
  item: { path: string; name: string; isDirectory: boolean },
  tagIds: string[],
): HostFsPrefs {
  const key = normalizeHostFsPath(item.path)
  if (!key) return prefs
  const validTagIds = Array.from(new Set(tagIds)).filter((id) => prefs.tags.some((tag) => tag.id === id))
  const existingKey = findTaggedKey(prefs, key)
  const tagged = { ...prefs.tagged }
  if (existingKey && existingKey !== key) delete tagged[existingKey]
  if (validTagIds.length === 0) {
    if (!(key in tagged)) return prefs
    delete tagged[key]
    return { ...prefs, tagged }
  }
  if (!(key in tagged) && Object.keys(tagged).length >= MAX_HOST_FS_TAGGED) return prefs
  tagged[key] = {
    name: String(item.name || '').trim() || key,
    isDirectory: item.isDirectory === true,
    tagIds: validTagIds,
  }
  return { ...prefs, tagged }
}

export function listHostFsTagged(prefs: HostFsPrefs, tagId: string): HostFsTaggedItem[] {
  return Object.entries(prefs.tagged)
    .filter(([, entry]) => entry.tagIds.includes(tagId))
    .map(([path, entry]) => ({ path, name: entry.name, isDirectory: entry.isDirectory, tagIds: entry.tagIds }))
    .sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
    })
}

export function setHostFsLastPath(prefs: HostFsPrefs, path: string): HostFsPrefs {
  const normalized = normalizeHostFsPath(path)
  if (!normalized || normalized === prefs.lastPath) return prefs
  return { ...prefs, lastPath: normalized }
}
