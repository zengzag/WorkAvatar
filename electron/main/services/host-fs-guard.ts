import fs from 'fs'
import path from 'path'

const SENSITIVE_DIR_SEGMENTS = new Set([
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.git',
])

const SENSITIVE_BASENAME_RES: RegExp[] = [
  /^\.env($|\.)/i,
  /^(id_rsa|id_dsa|id_ecdsa|id_ed25519)(\.(pem|key|ppk))?$/i,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx)$/i,
  /^\.(npmrc|pypirc|netrc)$/i,
  /^(credentials|credentials\.json|secrets\.json)$/i,
  /^(login data|login data for account|cookies|web data|local state)$/i,
  /^(logins\.json|cert9\.db|key4\.db|key3\.db)$/i,
]

const DATA_DIR_PRIVATE_DIRS = new Set(['remote', '.log', 'plugin-data'])
const DATA_DIR_PRIVATE_DB_RE = /^workavatar.*\.(db|sqlite3?)(-wal|-shm)?$/i

function resolveRealPath(input: string): string {
  try {
    return fs.realpathSync.native(input)
  } catch {
    return path.resolve(input)
  }
}

function normalizeForCompare(input: string): string {
  const resolved = path.resolve(input)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/**
 * 远程 Web 端宿主机文件访问的敏感路径护栏：
 * - 应用自身数据目录中的私钥/数据库/日志/插件库禁止经 HTTP 暴露
 * - 常见凭据文件与凭据目录（.ssh/.aws/.env/id_rsa/*.pem 等）禁止经 HTTP 预览、列出或下载
 */
export function isRestrictedHostPath(targetPath: string, dataDir?: string): boolean {
  if (!targetPath) return false
  const resolved = path.resolve(targetPath)
  const segments = resolved.split(/[\\/]+/).filter(Boolean)
  for (const segment of segments) {
    if (SENSITIVE_DIR_SEGMENTS.has(segment.toLowerCase())) return true
  }
  if (/(^|[\\/])microsoft[\\/](credentials|protect)([\\/]|$)/.test(resolved.toLowerCase())) return true
  const base = path.basename(resolved)
  if (SENSITIVE_BASENAME_RES.some((re) => re.test(base))) return true
  if (!dataDir) return false
  const root = normalizeForCompare(resolveRealPath(dataDir))
  const target = normalizeForCompare(resolveRealPath(resolved))
  if (!isInside(root, target)) return false
  const relSegments = path.relative(root, target).split(/[\\/]+/).filter(Boolean)
  if (relSegments.length === 0) return false
  if (DATA_DIR_PRIVATE_DIRS.has(relSegments[0].toLowerCase())) return true
  if (relSegments.length === 1 && DATA_DIR_PRIVATE_DB_RE.test(relSegments[0])) return true
  return false
}
