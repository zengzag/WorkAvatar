import fs from 'fs'
import os from 'os'
import path from 'path'
import type {
  HostFsEntry,
  HostFsListDirResult,
  HostFsRoot,
  HostFsRootKind,
  HostFsRootsResult,
} from '../../shared/channels/host-fs'
import { isRestrictedHostPath } from './host-fs-guard'

const MAX_DIR_ENTRIES = 1000

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function parentOf(dir: string): string | null {
  const parent = path.dirname(dir)
  return samePath(parent, dir) ? null : parent
}

/** 宿主机常用位置（主目录/桌面/文档/下载/磁盘），仅返回实际存在的目录 */
export function getHostFsRoots(): HostFsRootsResult {
  const home = os.homedir()
  const roots: HostFsRoot[] = []
  const seen = new Set<string>()
  const add = (candidate: string | undefined, kind: HostFsRootKind, name?: string) => {
    if (!candidate) return
    let resolved = ''
    try {
      resolved = fs.realpathSync.native(candidate)
      if (!fs.statSync(resolved).isDirectory()) return
    } catch {
      return
    }
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    if (seen.has(key)) return
    seen.add(key)
    roots.push(name ? { path: resolved, kind, name } : { path: resolved, kind })
  }
  add(home, 'home')
  add(path.join(home, 'Desktop'), 'desktop')
  add(path.join(home, 'Documents'), 'documents')
  add(path.join(home, 'Downloads'), 'downloads')
  if (process.platform === 'win32') {
    for (let code = 65; code <= 90; code += 1) add(`${String.fromCharCode(code)}:\\`, 'drive')
  } else {
    add('/', 'drive')
  }
  return { roots, defaultPath: home }
}

/** 列出宿主机目录的直接子项（目录优先，按名称自然排序）；敏感路径不列出、不可进入 */
export async function listHostDir(
  inputPath?: string,
  options?: { dataDir?: string },
): Promise<HostFsListDirResult> {
  const dataDir = options?.dataDir || ''
  const raw = String(inputPath || '').trim() || os.homedir()
  if (raw.includes('\0')) {
    return { success: false, path: '', parent: null, entries: [], error: 'INVALID_PATH' }
  }
  const target = path.resolve(raw)
  let stat: fs.Stats
  try {
    stat = await fs.promises.stat(target)
  } catch (err: any) {
    return { success: false, path: target, parent: parentOf(target), entries: [], error: err?.code || String(err?.message || err) }
  }
  if (!stat.isDirectory()) {
    return { success: false, path: target, parent: parentOf(target), entries: [], error: 'NOT_DIRECTORY' }
  }
  let resolved = target
  try {
    resolved = await fs.promises.realpath(target)
  } catch { /* 保留原解析路径 */ }
  if (isRestrictedHostPath(resolved, dataDir)) {
    return { success: false, path: resolved, parent: parentOf(resolved), entries: [], error: 'RESTRICTED' }
  }
  let dirents: fs.Dirent[]
  try {
    dirents = await fs.promises.readdir(resolved, { withFileTypes: true })
  } catch (err: any) {
    return { success: false, path: resolved, parent: parentOf(resolved), entries: [], error: err?.code || String(err?.message || err) }
  }
  const entries: HostFsEntry[] = []
  let truncated = false
  for (const dirent of dirents) {
    if (entries.length >= MAX_DIR_ENTRIES) {
      truncated = true
      break
    }
    const fullPath = path.join(resolved, dirent.name)
    let guardPath = fullPath
    if (dirent.isSymbolicLink()) {
      try {
        guardPath = await fs.promises.realpath(fullPath)
      } catch {
        continue
      }
    }
    if (isRestrictedHostPath(fullPath, dataDir) || isRestrictedHostPath(guardPath, dataDir)) continue
    let isDirectory = dirent.isDirectory()
    let size = 0
    let mtime = 0
    try {
      const st = await fs.promises.stat(fullPath)
      isDirectory = st.isDirectory()
      size = isDirectory ? 0 : st.size
      mtime = st.mtimeMs
    } catch {
      // 失效的符号链接或读取间隙被删除的条目直接跳过
      if (dirent.isSymbolicLink()) continue
    }
    entries.push({
      name: dirent.name,
      path: fullPath,
      isDirectory,
      ext: isDirectory ? '' : path.extname(dirent.name).slice(1).toLowerCase(),
      size,
      mtime,
    })
  }
  entries.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  })
  return { success: true, path: resolved, parent: parentOf(resolved), entries, truncated }
}
