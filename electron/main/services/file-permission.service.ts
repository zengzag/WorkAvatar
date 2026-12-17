import os from 'os'
import { normalizePath, isWithinPath, commonParentDir, isFsRoot } from './path-normalize'
import UnifiedInteractionService, { interactionContext } from './unified-interaction.service'
import PathService, { getTaskTempDir } from './path.service'
import mainUiI18n from './ui-i18n.service'
import type { DiffDisclosure } from '../../shared/types'

/**
 * 文件权限管理服务（统一门面）：
 * - 工作区边界判定（路径规范化后前缀匹配，兼容大小写/斜杠/符号链接/8.3 短名）
 * - 会话级授权缓存：目录级（"始终允许此文件夹"，含子树）+ 精确路径级（仅本次确认）
 * - 批量确认：多个区外路径按公共父目录归并，单次弹窗完成授权
 * - 任务级高权限（"本轮任务不再提醒"，登记在 UnifiedInteractionService）：本轮任务后续区外操作直接放行
 *
 * 所有需要文件权限判定的工具（file_write/files_edit/file_copy/file_move/file_delete）
 * 统一通过 authorizeFileOperation 走本服务，不再各自实现边界判定与弹窗。
 * 终端命令的越界写入由 sandbox.service.ts 在系统层强制，不经过这里。
 */

export interface AuthorizationResult {
  allowed: boolean
  error?: string
}

/** 弹窗展示的路径数上限，超出折叠 */
const MAX_DISPLAY_PATHS = 15

/** 敏感目录段（凭据/版本库/云凭证等）：位于工作区内也需确认 */
const SENSITIVE_DIR_SEGMENTS = new Set(['.git', '.ssh', '.aws', '.gnupg', '.kube', '.docker'])

/** 敏感文件名（凭据/密钥/环境变量等），模板类 .env.example/.sample 等不视为敏感 */
const SENSITIVE_FILE_RE = /^(\.env(\..+)?|\.git-credentials|\.npmrc|\.netrc|\.htpasswd|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|.*\.(pem|key|p12|pfx|keystore|jks))$/i
const ENV_TEMPLATE_RE = /\.(example|sample|template|dist)$/i

/** 路径列表文本（超出展示上限时折叠为一行统计），文件工具与脚本触发共用 */
function formatPathList(paths: string[]): string {
  const shown = paths.slice(0, MAX_DISPLAY_PATHS)
  const lines = shown.map((p) => `- ${p}`)
  if (paths.length > shown.length) {
    lines.push(mainUiI18n.t('filePermissionMorePaths', { count: paths.length }))
  }
  return lines.join('\n')
}

class FilePermissionService {
  private static instance: FilePermissionService
  /** 目录级授权缓存：allowKey(conversationId|sessionId) → 规范化目录集合（授权含全部子树） */
  private allowedDirsByKey: Map<string, Set<string>> = new Map()
  /** 精确路径级缓存：用户仅"确认"（非始终允许文件夹）过的规范化路径 */
  private allowedPathsByKey: Map<string, Set<string>> = new Map()

  private constructor() {}

  static getInstance(): FilePermissionService {
    if (!FilePermissionService.instance) {
      FilePermissionService.instance = new FilePermissionService()
    }
    return FilePermissionService.instance
  }

  /** 当前会话的有效工作区目录：优先任务工作区，其次注入工作区，最后回退员工工作区；失败返回 null */
  getWorkspacePath(): string | null {
    try {
      const ctx = interactionContext.getStore()
      if (!ctx || !ctx.employeeId) return null
      if (ctx.conversationId) {
        try {
          const db = require('./database.service').default.getInstance().getDb()
          const conv = db.prepare('SELECT workspace_path FROM conversations WHERE id = ?').get(ctx.conversationId) as { workspace_path?: string } | undefined
          if (conv?.workspace_path) return conv.workspace_path
        } catch { /* DB 不可用时回退到注入工作区 */ }
      }
      if (ctx.workspacePath) return ctx.workspacePath
      try {
        const db = require('./database.service').default.getInstance().getDb()
        const employee = db.prepare('SELECT workspace_path FROM employees WHERE id = ?').get(ctx.employeeId) as { workspace_path: string | null } | undefined
        return employee?.workspace_path || null
      } catch {
        return null
      }
    } catch {
      return null
    }
  }

  /**
   * 当前会话的任务临时目录（系统临时目录下，仅自定义工作区任务分配）。
   * 用于存放中间产物：与工作区同等可写放行，删除任务时自动清理。
   */
  getTaskTempPath(): string | null {
    try {
      const ctx = interactionContext.getStore()
      if (!ctx?.conversationId) return null
      const db = require('./database.service').default.getInstance().getDb()
      const conv = db.prepare('SELECT workspace_mode FROM conversations WHERE id = ?').get(ctx.conversationId) as { workspace_mode?: string } | undefined
      return conv?.workspace_mode === 'custom' ? getTaskTempDir(ctx.conversationId) : null
    } catch {
      return null
    }
  }

  /** 路径是否位于当前任务工作区内（规范化边界判定） */
  isPathInWorkspace(filePath: string): boolean {
    const root = this.getWorkspacePath()
    if (!root) return false
    return isWithinPath(normalizePath(filePath), normalizePath(root))
  }

  /** 路径是否位于当前任务临时目录内（中间产物目录） */
  isPathInTaskTemp(filePath: string): boolean {
    const tempPath = this.getTaskTempPath()
    if (!tempPath) return false
    const norm = normalizePath(filePath)
    return !!norm && isWithinPath(norm, normalizePath(tempPath))
  }

  /** 当前任务额外授权目录（规范化后的绝对路径；未配置返回空数组） */
  getAllowedDirs(): string[] {
    const dirs = interactionContext.getStore()?.allowedDirs
    if (!Array.isArray(dirs) || dirs.length === 0) return []
    const normalized: string[] = []
    for (const dir of dirs) {
      if (typeof dir !== 'string' || !dir.trim()) continue
      const norm = normalizePath(dir)
      if (norm) normalized.push(norm)
    }
    return normalized
  }

  /** 路径是否已获授权：工作区内 / 任务授权目录内 / 精确路径缓存命中 / 目录子树缓存命中 */
  isPathAuthorized(filePath: string): boolean {
    const norm = normalizePath(filePath)
    if (!norm) return false
    if (this.isPathInWorkspace(norm)) return true
    if (this.isPathInTaskTemp(norm)) return true
    if (this.getAllowedDirs().some((dir) => isWithinPath(norm, dir))) return true
    const allowKey = this.currentAllowKey()
    if (!allowKey) return false
    if (this.allowedPathsByKey.get(allowKey)?.has(norm)) return true
    const dirs = this.allowedDirsByKey.get(allowKey)
    if (dirs) {
      for (const dir of dirs) {
        if (isWithinPath(norm, dir)) return true
      }
    }
    return false
  }

  /** 授权一个目录子树（"始终允许此文件夹"） */
  allowDir(dir: string): void {
    const allowKey = this.currentAllowKey()
    if (!allowKey) return
    const norm = normalizePath(dir)
    if (!norm) return
    let set = this.allowedDirsByKey.get(allowKey)
    if (!set) {
      set = new Set()
      this.allowedDirsByKey.set(allowKey, set)
    }
    set.add(norm)
  }

  /** 清理指定会话的授权缓存（conversation 删除时调用，防内存泄漏与授权残留） */
  clearAuthorizations(allowKey: string): void {
    this.allowedDirsByKey.delete(allowKey)
    this.allowedPathsByKey.delete(allowKey)
  }

  /** "始终允许此文件夹"范围是否过宽（盘根/文件系统根、应用数据根、用户主目录），过宽则不提供该选项 */
  private isDirScopeTooBroad(dirScope: string): boolean {
    const scope = normalizePath(dirScope)
    // 盘根（C:\、/）：授权它等于静默授权整盘。必须按路径形状判定，
    // 不能只比对 dataDir/home —— 二者都在 C 盘时，D:\ 之类的盘根会被漏判
    if (isFsRoot(scope)) return true
    // PathService 依赖 electron.app，测试/无 electron 环境下跳过 dataDir 判定
    try {
      const dataDirNorm = normalizePath(PathService.getInstance().getDataDir())
      if (dataDirNorm && isWithinPath(dataDirNorm, scope)) return true
    } catch { /* ignore */ }
    const homeNorm = normalizePath(os.homedir())
    return !!homeNorm && isWithinPath(homeNorm, scope)
  }

  /**
   * 核心入口：校验一组目标路径的文件操作权限。
   * - 工作区内 / 任务授权目录内 / 已授权路径自动通过（高权限模式同样直接通过）
   * - 敏感路径（.git/.ssh/.env/密钥等）即使在工作区内也需确认
   * - 区外未授权路径合并为一次弹窗批量确认；用户可选"始终允许此文件夹"（授权公共父目录子树）
   * - options.scopeDir：显式指定"始终允许此文件夹"的授权目录（用于目标本身就是目录的场景，
   *   如 cwd 在区外时授权 cwd 自身；不传则取目标路径的公共父目录）
   * - options.diff：文件改动预览（unified diff），随确认弹窗下发
   * - 无交互上下文（后台任务）时默认拒绝，防止绕过工作区边界
   * - 删除（file_delete）移入回收站可恢复，与写入同规则：受高权限 / 目录授权 / 本轮任务授权控制
   */
  async authorizeFileOperation(
    operation: string,
    targetPaths: string[],
    options?: { scopeDir?: string; diff?: DiffDisclosure },
  ): Promise<AuthorizationResult> {
    const root = this.getWorkspacePath()
    const rootNorm = root ? normalizePath(root) : null
    const tempPath = this.getTaskTempPath()
    const tempNorm = tempPath ? normalizePath(tempPath) : null

    const outside: string[] = []
    const sensitive: string[] = []
    const allowedDirs = this.getAllowedDirs()
    for (const p of targetPaths) {
      const norm = normalizePath(p)
      if (!norm) continue
      // 任务临时目录与工作区同等放行（敏感文件仍需确认）
      const inWorkspace = (!!rootNorm && isWithinPath(norm, rootNorm))
        || (!!tempNorm && isWithinPath(norm, tempNorm))
      // 任务授权目录（如自动化任务配置的目录）与工作区同等对待，但敏感文件仍需确认
      const inAllowed = !inWorkspace && allowedDirs.some((dir) => isWithinPath(norm, dir))
      if (inWorkspace || inAllowed) {
        if (this.isSensitivePath(norm)) sensitive.push(norm)
        continue
      }
      if (this.isPathAuthorized(norm)) continue
      outside.push(norm)
    }
    if (outside.length === 0 && sensitive.length === 0) return { allowed: true }

    // 敏感路径：不接受"始终允许 / 本轮不再提醒"预授权，必须每次显式确认
    const forced = sensitive.length > 0

    const ctx = interactionContext.getStore()
    if (!ctx) {
      const what = sensitive.length > 0 ? `${operation}敏感文件` : `${operation}工作区外文件`
      return { allowed: false, error: `${what}需要交互确认，但当前无交互上下文（可能是后台任务），已拒绝` }
    }
    // 高权限模式：单条消息级（ctx.highPermission）或本轮任务级（用户在确认弹窗选择"本轮任务不再提醒"）。
    // forced（敏感路径）请求不受其影响，仍需逐次确认。
    if (!forced && (ctx.highPermission || UnifiedInteractionService.getInstance().isTaskHighPermission())) {
      return { allowed: true }
    }

    // "始终允许此文件夹"的授权范围：显式 scopeDir 优先（目标本身是目录），否则取公共父目录。
    // forced 请求不提供目录级授权，避免一次授权覆盖敏感目录子树。
    let dirScope = forced
      ? undefined
      : ((options?.scopeDir ? normalizePath(options.scopeDir) : null) || commonParentDir(outside) || undefined)
    // 防过宽授权：agent 一次请求互不相关路径时公共父目录可能收敛到盘根/用户主目录，
    // 此时"始终允许"等于静默授权整盘。此类过宽范围不提供该选项（仅一次性确认）。
    if (dirScope && this.isDirScopeTooBroad(dirScope)) {
      dirScope = undefined
    }
    const message = this.buildConfirmMessage(operation, outside, sensitive)
    const title = outside.length > 0
      ? mainUiI18n.t('filePermissionOutsideTitle')
      : mainUiI18n.t('sensitiveFileTitle')

    try {
      const response = await UnifiedInteractionService.getInstance().request({
        type: 'confirm',
        title,
        message,
        danger: true,
        source: `security:fs_outside_workspace:${operation}`,
        dirScope,
        forced,
        diff: options?.diff,
      })

      if (response.cancelled || response.confirmed !== true) {
        const subject = outside.length > 0 ? `${operation}工作区外文件的操作` : `${operation}敏感文件的操作`
        const reason = response.timedOut
          ? `用户在5分钟内未响应确认，可能不在电脑旁，${subject}已取消`
          : `用户取消了${subject}`
        return { allowed: false, error: reason }
      }

      if (response.allowAlwaysDir && dirScope) {
        this.allowDir(dirScope)
      } else if (!forced) {
        // 仅本次确认：缓存精确路径，同路径后续操作自动通过（防止重复弹窗）
        for (const p of outside) this.cacheAuthorizedPath(p)
      }
      return { allowed: true }
    } catch {
      return { allowed: false, error: `${operation}确认失败，操作已取消` }
    }
  }

  /**
   * 是否为敏感路径（凭据 / 密钥 / 版本库内部目录）：命中任一目录段或文件名即视为敏感。
   * 位于工作区内也需确认，且不提供"始终允许"。
   */
  isSensitivePath(filePath: string): boolean {
    const norm = normalizePath(filePath)
    if (!norm) return false
    const segs = norm.split(/[\\/]+/).filter(Boolean)
    for (const seg of segs) {
      if (SENSITIVE_DIR_SEGMENTS.has(seg.toLowerCase())) return true
    }
    const base = segs[segs.length - 1] || ''
    if (!SENSITIVE_FILE_RE.test(base)) return false
    // .env.example / .env.sample 等模板不是敏感文件
    if (/^\.env\./i.test(base) && ENV_TEMPLATE_RE.test(base)) return false
    return true
  }

  private currentAllowKey(): string | null {
    const ctx = interactionContext.getStore()
    if (!ctx) return null
    return ctx.conversationId || ctx.sessionId
  }

  private cacheAuthorizedPath(normPath: string): void {
    const allowKey = this.currentAllowKey()
    if (!allowKey) return
    let set = this.allowedPathsByKey.get(allowKey)
    if (!set) {
      set = new Set()
      this.allowedPathsByKey.set(allowKey, set)
    }
    set.add(normPath)
  }

  /** 操作动词本地化（调用方传入的是中文动作名） */
  private localizeOperation(operation: string): string {
    const keyMap: Record<string, 'fileOperationWrite' | 'fileOperationAppend' | 'fileOperationModify' | 'fileOperationCopy' | 'fileOperationMove' | 'fileOperationDelete'> = {
      '写入': 'fileOperationWrite',
      '追加': 'fileOperationAppend',
      '修改': 'fileOperationModify',
      '复制到': 'fileOperationCopy',
      '移动': 'fileOperationMove',
      '删除': 'fileOperationDelete',
    }
    const key = keyMap[operation]
    return key ? mainUiI18n.t(key) : operation
  }

  private buildConfirmMessage(
    operation: string,
    paths: string[],
    sensitive: string[],
  ): string {
    const parts: string[] = []
    if (paths.length > 0) {
      parts.push(mainUiI18n.t('filePermissionOutsideMessage', {
        operation: this.localizeOperation(operation),
        count: paths.length,
        paths: formatPathList(paths),
      }))
    }
    if (sensitive.length > 0) {
      parts.push(this.buildSensitiveSection(sensitive))
      parts.push(mainUiI18n.t('filePermissionSensitiveMessage'))
    }
    return parts.join('\n\n')
  }

  /** 敏感路径提示段落（弹窗与通知文案共用） */
  private buildSensitiveSection(sensitive: string[]): string {
    if (sensitive.length === 0) return ''
    return `${mainUiI18n.t('filePermissionSensitiveSection')}\n\n${formatPathList(sensitive)}`
  }
}

export default FilePermissionService
