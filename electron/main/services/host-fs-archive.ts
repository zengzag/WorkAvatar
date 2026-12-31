import fs from 'fs'
import path from 'path'
import AdmZip from 'adm-zip'
import { isRestrictedHostPath } from './host-fs-guard'

export interface HostZipLimits {
  maxRequestedPaths: number
  maxFiles: number
  maxTotalBytes: number
  maxDepth: number
}

export const DEFAULT_HOST_ZIP_LIMITS: HostZipLimits = {
  maxRequestedPaths: 100,
  maxFiles: 1000,
  maxTotalBytes: 200 * 1024 * 1024,
  maxDepth: 12,
}

export type HostZipResult =
  | { ok: true; buffer: Buffer; fileName: string; fileCount: number }
  | { ok: false; error: string; status: number }

function uniqueRootName(used: Set<string>, name: string): string {
  const lower = name.toLowerCase()
  if (!used.has(lower)) {
    used.add(lower)
    return name
  }
  const ext = path.extname(name)
  const stem = ext ? name.slice(0, -ext.length) : name
  for (let i = 1; i < 1000; i += 1) {
    const candidate = `${stem}-${i}${ext}`
    const candidateLower = candidate.toLowerCase()
    if (!used.has(candidateLower)) {
      used.add(candidateLower)
      return candidate
    }
  }
  const fallback = `${name}-${Date.now()}`
  used.add(fallback.toLowerCase())
  return fallback
}

/**
 * 把宿主机若干文件/目录打包为 zip（供 Web 端下载）：
 * - 拒绝非绝对路径与敏感路径（应用数据/凭据文件）
 * - 目录递归打包，跳过符号链接与敏感子项，限制文件数/总大小/深度
 */
export function createHostFilesZip(
  rawPaths: string[],
  dataDir: string,
  limits: HostZipLimits = DEFAULT_HOST_ZIP_LIMITS,
): HostZipResult {
  const inputs = Array.isArray(rawPaths)
    ? rawPaths.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : []
  if (inputs.length === 0 || inputs.length > limits.maxRequestedPaths) {
    return { ok: false, error: 'INVALID_PATHS', status: 400 }
  }

  const zip = new AdmZip()
  const usedRoots = new Set<string>()
  const state: { failure: HostZipResult | null; fileCount: number; totalBytes: number; addedAny: boolean } = {
    failure: null,
    fileCount: 0,
    totalBytes: 0,
    addedAny: false,
  }
  let singleName = ''

  const addFile = (fullPath: string, zipDir: string, zipName: string): boolean => {
    let stat: fs.Stats
    try {
      stat = fs.statSync(fullPath)
    } catch {
      return true
    }
    if (!stat.isFile()) return true
    if (state.fileCount + 1 > limits.maxFiles) {
      state.failure = { ok: false, error: 'ZIP_TOO_MANY_FILES', status: 413 }
      return false
    }
    if (state.totalBytes + stat.size > limits.maxTotalBytes) {
      state.failure = { ok: false, error: 'ZIP_TOO_LARGE', status: 413 }
      return false
    }
    try {
      zip.addLocalFile(fullPath, zipDir, zipName)
    } catch {
      return true
    }
    state.fileCount += 1
    state.totalBytes += stat.size
    state.addedAny = true
    return true
  }

  const walkDir = (dirPath: string, zipDir: string, depth: number): boolean => {
    if (depth > limits.maxDepth) return true
    let dirents: fs.Dirent[]
    try {
      dirents = fs.readdirSync(dirPath, { withFileTypes: true })
    } catch {
      return true
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))
    let hadEntry = false
    for (const dirent of dirents) {
      if (dirent.isSymbolicLink()) continue
      const fullPath = path.join(dirPath, dirent.name)
      if (isRestrictedHostPath(fullPath, dataDir)) continue
      if (dirent.isDirectory()) {
        hadEntry = true
        if (!walkDir(fullPath, `${zipDir}/${dirent.name}`, depth + 1)) return false
      } else if (dirent.isFile()) {
        hadEntry = true
        if (!addFile(fullPath, zipDir, dirent.name)) return false
      }
    }
    if (!hadEntry) {
      try {
        zip.addFile(`${zipDir}/`, Buffer.alloc(0))
      } catch { /* ignore */ }
      state.addedAny = true
    }
    return true
  }

  for (const raw of inputs) {
    if (raw.includes('\0') || !path.isAbsolute(raw)) {
      return { ok: false, error: 'INVALID_PATHS', status: 400 }
    }
    let realPath = ''
    let stat: fs.Stats
    try {
      realPath = fs.realpathSync.native(raw)
      stat = fs.statSync(realPath)
    } catch {
      return { ok: false, error: 'NOT_FOUND', status: 404 }
    }
    if (isRestrictedHostPath(realPath, dataDir)) {
      return { ok: false, error: 'RESTRICTED', status: 403 }
    }
    if (inputs.length === 1) singleName = path.basename(realPath)
    if (stat.isDirectory()) {
      const rootName = uniqueRootName(usedRoots, path.basename(realPath) || 'folder')
      if (!walkDir(realPath, rootName, 0)) break
    } else if (stat.isFile()) {
      const rootName = uniqueRootName(usedRoots, path.basename(realPath) || 'file')
      if (!addFile(realPath, '', rootName)) break
    } else {
      return { ok: false, error: 'INVALID_PATHS', status: 400 }
    }
  }

  if (state.failure) return state.failure
  if (!state.addedAny) return { ok: false, error: 'ZIP_EMPTY', status: 404 }
  let buffer: Buffer
  try {
    buffer = zip.toBuffer()
  } catch {
    return { ok: false, error: 'ZIP_FAILED', status: 500 }
  }
  const fileName = inputs.length === 1 && singleName ? `${singleName}.zip` : `files-${Date.now()}.zip`
  return { ok: true, buffer, fileName, fileCount: state.fileCount }
}
