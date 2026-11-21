import { app, BrowserWindow, dialog, globalShortcut, shell } from 'electron'
import AdmZip from 'adm-zip'
import { createRequire } from 'module'
import path from 'path'
import fs from 'fs'
import Database from 'better-sqlite3'
import { createLogger } from '../logger'
import { startupMark } from '../startup-timer'
import DatabaseService from '../database.service'
import mainUiI18n from '../ui-i18n.service'
import { IPC_CHANNELS } from '../../../shared/ipc-channels'
import { PLUGIN_PACKAGE_EXT } from '../../../shared/channels/plugin'
import type {
  PluginEventPayload,
  PluginInfo,
  PluginImportResult,
  PluginNavItemInfo,
  PluginRendererInfo,
  PluginSettingsInfo,
} from '../../../shared/channels/plugin'
import type {
  PluginContext,
  PluginDatabase,
  PluginManifest,
  PluginMigration,
  PluginServices,
  PluginSettingField,
  PluginWindowOptions,
  PluginWindowHandle,
  PluginNotificationPayload,
  PluginMessageAction,
  PluginMessageActionResult,
  PluginViewContribution,
  PluginCommand,
  PluginToolMiddleware,
} from '../../../../plugin-sdk/src'
import { HOST_NATIVE_DEPENDENCIES } from '../../../../plugin-sdk/src'
import { toToolMiddleware } from './middleware-adapter'
import { resolveDialogDefaultPath, rememberDialogPath } from '../dialog-path'
import type { ToolMiddleware } from '../agent/tools/tool-middleware'
import type { RegisteredEmployee } from '../employee-registry.service'
import {
  getCapability,
  canRegisterView,
  hasSystemFeature,
  canQueryKms,
  hasCollaboration,
  getSharedCapability,
  canCallPlugin,
  validateCapabilities,
  getWebviewOrigins,
  matchWebviewOrigin,
  canRegisterWebviewOrigins,
  normalizeWebviewHost,
} from './plugin-capability'
import { createDataAccessService } from './plugin-data-access'
import { createExecuteService } from './plugin-execute'
import { createEventBus } from './plugin-events'
import {
  applySettingUpdate,
  resolveSettingValues,
  validatePluginSettingsSchema,
} from './plugin-settings'

const logger = createLogger('PluginHost')

/** 内核事件名：模板任务运行事件（services.workflow.onRunEvent 的订阅键，非插件命名空间） */
export const WORKFLOW_EVENT_NAME = 'workflow:run-event'

/** 宿主插件协议版本（manifest.engine 与此比对，破坏性变更升 major） */
export const PLUGIN_PROTOCOL_VERSION = '0.2.0'

/** manifest.id 保留字：与内核导航/宿主通用桥冲突 */
const RESERVED_IDS = ['settings', 'tasks', 'employees', 'list', 'invoke', 'event']

const ID_RE = /^[a-z][a-z0-9-]{1,63}$/

/** 极简 semver：解析 x.y.z 与 >=a.b.c / ^x.y.z / * 组合范围，满足插件 engine 校验需求 */
export function parseVersion(v: string): number[] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v.trim())
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

export function engineSatisfies(engine: string, host: string): boolean {
  const range = engine.trim()
  if (range === '*' || range === '') return true
  const hostV = parseVersion(host)
  if (!hostV) return false
  for (const part of range.split(/\s+/)) {
    const m = /^(>=|<=|>|<|\^)?(\d+\.\d+\.\d+|\*)$/.exec(part)
    if (!m) return false
    const [, op, ver] = m
    if (ver === '*') continue
    const target = parseVersion(ver)!
    const cmp = compareVersions(hostV, target)
    let ok: boolean
    switch (op || '>=') {
      case '>=': ok = cmp >= 0; break
      case '<=': ok = cmp <= 0; break
      case '>': ok = cmp > 0; break
      case '<': ok = cmp < 0; break
      case '^': ok = caretSatisfies(hostV, target); break
      default: ok = cmp >= 0
    }
    if (!ok) return false
  }
  return true
}

/** 三版本号逐段比较 */
function compareVersions(a: number[], b: number[]): number {
  return a[0] !== b[0] ? a[0] - b[0]
    : a[1] !== b[1] ? a[1] - b[1]
    : a[2] - b[2]
}

/** ^（npm caret）语义：>0.0.0 锁定主版本；0.x 锁定次版本；0.0.x 锁定补丁。
 * （旧实现仅校验主版本相等，导致 ^0.2.0 错误接受 0.3.0） */
function caretSatisfies(hostV: number[], target: number[]): boolean {
  if (compareVersions(hostV, target) < 0) return false
  let upper: number[]
  if (target[0] > 0) upper = [target[0] + 1, 0, 0]
  else if (target[1] > 0) upper = [0, target[1] + 1, 0]
  else upper = [0, 0, target[2] + 1]
  return compareVersions(hostV, upper) < 0
}

interface PluginRecord {
  manifest: PluginManifest
  /** 统一为用户来源；项目/dev 插件与导入插件落地后不再区分内置特权 */
  source: 'user'
  rootDir: string
  enabled: boolean
  engineOk: boolean
  /** 内容指纹（入口文件 size-mtime[#导入序号]）：同版本覆盖重装/换包时识别变化并刷新渲染端 */
  rev: string
  /** active: activate 成功；error: 激活抛错；invalid: manifest/engine 校验失败；pending: 已安装未重启激活 */
  status: 'active' | 'disabled' | 'invalid' | 'error' | 'pending'
  statusMessage?: string
  /** activate 成功后的主进程模块（含 deactivate / onSettingsChanged） */
  module?: {
    deactivate?: () => void | Promise<void>
    onSettingsChanged?: (values: Record<string, unknown>) => void
  }
  /** 激活期间注册的 ctx 级资源清理函数（事件订阅取消等），下线时统一调用 */
  disposers?: Set<() => void>
}

/** manifest 员工 key 命名规则（与插件 id 一致） */
const EMPLOYEE_KEY_RE = /^[a-z][a-z0-9-]{1,63}$/

interface CollectedContributions {
  agentTools: unknown[]
  mcpTools: unknown[]
  fileAssociations: Map<string, string> // 扩展名(小写含点) → pluginId
  /** 插件注册的数字员工工具调用中间件（agentMiddleware 能力门控） */
  agentMiddlewares: PluginToolMiddleware[]
}

const SETTINGS_KEY = 'plugins.config'

/**
 * 插件宿主：
 * - 加载：dev 额外扫描项目 plugins/（开发源），release 仅扫 userData/plugins；双源撞 id 时 dev 优先，不拷贝不覆盖用户安装
 * - manifest 校验 → 启停过滤 → migrations → activate(ctx)，单插件异常隔离
 * - 通用 IPC 桥（plugin-host:invoke 按前缀路由到插件 handler）
 * - 贡献点收集（agent 工具 / MCP 工具 / 文件关联 / 全局快捷键）
 * - plugin:// 协议文件服务（见 registerPluginProtocol）
 */
class PluginHostService {
  private static instance: PluginHostService
  private records = new Map<string, PluginRecord>()
  /** plugin:<id>:<channel> → handler */
  private handlers = new Map<string, (payload: unknown) => Promise<unknown> | unknown>()
  private contributions = new Map<string, CollectedContributions>()
  /** 本宿主注册的全局快捷键（pluginId → accelerators，退出/下线时按插件注销） */
  private registeredShortcuts = new Map<string, Set<string>>()
  /** 插件运行时追加的内嵌网页主机名（pluginId → hosts，插件下线/禁用时清空） */
  private runtimeWebviewOrigins = new Map<string, Set<string>>()
  /** 插件渲染端窗口集合（主窗口 + tab 独立窗口），broadcast 时遍历 */
  private targets = new Set<BrowserWindow>()
  /** 插件经 ctx.services.windows 创建的窗口（pluginId → 窗口集合，退出/禁用/下线时按插件回收） */
  private pluginWindows = new Map<string, Set<BrowserWindow>>()
  /** 插件经 ctx.services.scheduler 注册的定时任务清理函数（pluginId:id → dispose） */
  private schedulerJobs = new Map<string, () => void>()
  /** 最近一次待导入的 zip 路径列表（多选导入；已装同 id 插件引导覆盖时复用，避免二次弹文件选择） */
  private pendingImportZips: string[] = []
  /** 插件注册的对话消息快捷操作（pluginId → actions，供前端清单查询与 IPC 路由） */
  private messageActions = new Map<string, PluginMessageAction[]>()
  /** 跨插件 RPC 的响应式方法（fully-qualified 'pluginId:method' → handler） */
  private busResponders = new Map<string, (payload: unknown) => unknown | Promise<unknown>>()
  /** 跨插件共享 KV 宿主库（dataDir/plugin-shared.db，惰性打开） */
  private sharedDb: Database.Database | null = null
  /** 订阅内核事件的插件监听器（ctx.services.events.subscribe 注册）：event → Set<callback> */
  private kernelEventListeners = new Map<string, Set<(payload: unknown) => void>>()
  /** 插件注册的 UI 视图注入（pluginId:view → contribution，供渲染端查询） */
  private viewContributions = new Map<string, PluginViewContribution>()
  /** 插件注册的命令（pluginId:commandId → command） */
  private commands = new Map<string, PluginCommand>()
  /** 插件设置变更监听（ctx.settings.onChanged 注册；插件下线时清空） */
  private pluginSettingsListeners = new Map<string, Set<(values: Record<string, unknown>) => void>>()
  private dataDir = ''
  private initialized = false
  /** 导入序号：保证用户每次手动导入都产生新的 rev（同一包重复导入也刷新渲染端） */
  private importSeq = 0

  private constructor() {}

  static getInstance(): PluginHostService {
    if (!PluginHostService.instance) {
      PluginHostService.instance = new PluginHostService()
    }
    return PluginHostService.instance
  }

  // ====== 目录 ======

  /**
   * 开发期插件源目录：项目根 plugins/（predev 已由 build-plugins 生成 dist）。
   * 仅非打包时作为额外扫描目录；release 不加载该目录。
   */
  private getDevPluginSourceDir(): string {
    return path.join(process.cwd(), 'plugins')
  }

  private getUserDir(): string {
    const { default: PathService } = require('../path.service')
    return path.join(PathService.getInstance().getDataDir(), 'plugins')
  }

  private getPluginDataDir(id: string): string {
    return path.join(this.dataDir, id)
  }

  // ====== 启停配置（内核 settings KV） ======

  private readDisabledList(): Set<string> {
    try {
      const row = DatabaseService.getInstance().getDb()
        .prepare('SELECT value FROM settings WHERE key = ?').get(SETTINGS_KEY) as { value: string } | undefined
      if (!row?.value) return new Set()
      const parsed = JSON.parse(row.value)
      return new Set(Array.isArray(parsed?.disabled) ? parsed.disabled : [])
    } catch {
      return new Set()
    }
  }

  private writeDisabledList(disabled: Set<string>): void {
    DatabaseService.getInstance().getDb()
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(SETTINGS_KEY, JSON.stringify({ disabled: Array.from(disabled) }))
  }

  // ====== 扫描与激活 ======

  /** 应用启动时调用：扫描 → 校验 → 迁移 → 激活。必须在内核 agent 服务初始化之前完成 */
  init(): void {
    if (this.initialized) return
    this.initialized = true
    const { default: PathService } = require('../path.service')
    const dataDir = PathService.getInstance().getDataDir()
    this.dataDir = path.join(dataDir, 'plugin-data')
    fs.mkdirSync(this.dataDir, { recursive: true })
    fs.mkdirSync(this.getUserDir(), { recursive: true })

    const disabled = this.readDisabledList()
    this.scanAndActivate(disabled)
    startupMark(`插件激活完成（共 ${this.records.size} 个，已启用 ${Array.from(this.records.values()).filter(r => r.enabled).length} 个）`)
  }

  /** 扫描目录 → 校验 → 激活。init 与 reload 复用（全量重建 records） */
  private scanAndActivate(disabled: Set<string>): void {
    this.records = this.scanRecords(disabled)
    this.validateAndActivateRecords()
  }

  /**
   * 纯扫描：从磁盘读取全部插件 manifest 并做静态校验，产出 records（不激活、不比对内存）。
   * 扫描目录顺序 = 优先级（dev 在前 → 与用户目录撞 id 时优先加载 dev 插件，不拷贝不覆盖用户安装）。
   */
  private scanRecords(disabled: Set<string>): Map<string, PluginRecord> {
    const records = new Map<string, PluginRecord>()
    const userDir = this.getUserDir()
    const scanDirs: Array<{ label: string; dir: string }> = []
    const isDevRuntime = !app.isPackaged || process.env.WORKAVATAR_E2E === '1'
    if (isDevRuntime) {
      const devDir = this.getDevPluginSourceDir()
      if (fs.existsSync(devDir)) {
        scanDirs.push({ label: 'dev', dir: devDir })
        // dev 模式额外把 plugins/examples/*（含 manifest.json 的示例插件）纳入开发源，
        // 便于直接改动并调试参考模板插件；优先级在 plugins/* 之后、用户目录之前。
        const examplesDir = path.join(devDir, 'examples')
        if (fs.existsSync(examplesDir)) {
          scanDirs.push({ label: 'dev-examples', dir: examplesDir })
        }
      }
    }
    scanDirs.push({ label: 'user', dir: userDir })
    logger.info(`插件扫描: isPackaged=${app.isPackaged} ${scanDirs.map(d => `${d.label}=${d.dir} (存在=${fs.existsSync(d.dir)})`).join(' | ')}`)
    for (const { dir } of scanDirs) {
      let entries: string[] = []
      try {
        // 只扫描真正的插件目录：必须包含 manifest.json。dev 源 plugins/ 为 git submodule，
        // 含 .git/node_modules/tests/examples 等非插件目录，统一以 manifest 存在与否判定。
        entries = fs.readdirSync(dir, { withFileTypes: true })
          .filter(e => e.isDirectory() && fs.existsSync(path.join(dir, e.name, 'manifest.json')))
          .map(e => e.name)
      } catch { /* 目录不存在则跳过 */ }
      for (const name of entries) {
        this.scanPluginInto(records, path.join(dir, name), disabled)
      }
    }
    logger.info(`插件扫描完成: 共 ${records.size} 个插件，${Array.from(records.values()).filter(r => r.status === 'invalid').length} 个无效`)
    for (const [id, r] of records) {
      if (r.status === 'invalid') logger.warn(`插件无效 ${id}: ${r.statusMessage ?? ''}`)
    }
    return records
  }

  /** 依赖满足性校验 + 拓扑顺序激活（对 records 中 enabled 且未激活的插件） */
  private validateAndActivateRecords(): void {
    const candidates = Array.from(this.records.values()).filter(r => r.enabled && r.status !== 'invalid')
    for (const r of candidates) {
      const reason = this.checkDependencies(r)
      if (reason) {
        r.status = 'invalid'
        r.statusMessage = reason
        r.enabled = false
      }
    }
    const remaining = candidates.filter(r => r.status !== 'invalid')
    const activated = new Set<string>()
    let progressed = true
    while (remaining.length > 0 && progressed) {
      progressed = false
      for (const r of [...remaining]) {
        const deps = Object.keys(r.manifest.dependencies ?? {})
        if (deps.every(d => activated.has(d))) {
          this.activateRecord(r)
          if (r.status === 'active') activated.add(r.manifest.id)
          const idx = remaining.indexOf(r)
          if (idx >= 0) remaining.splice(idx, 1)
          progressed = true
        }
      }
    }
  }

  /**
   * 增量激活单插件（含依赖拓扑）：先激活缺失的依赖，再激活本体。
   * 用于导入新插件 / 启用插件等"只动一个插件"的场景，不影响其他已激活插件。
   * activating 为当前递归路径（激活链），用于检测依赖循环，避免无限递归。
   */
  private activateSingle(id: string, activating = new Set<string>()): { ok: boolean; reason?: string } {
    const record = this.records.get(id)
    if (!record || record.status === 'invalid') return { ok: false, reason: record?.statusMessage }
    if (record.status === 'active') return { ok: true }
    if (!record.enabled) return { ok: false, reason: '插件已禁用' }
    if (activating.has(id)) {
      return { ok: false, reason: `依赖循环: ${Array.from(activating).concat(id).join(' → ')}` }
    }
    activating.add(id)
    const reason = this.checkDependencies(record)
    if (reason) return { ok: false, reason }
    // 依赖未激活时先激活依赖（递归，天然拓扑序）
    for (const depId of Object.keys(record.manifest.dependencies ?? {})) {
      const dep = this.records.get(depId)
      if (!dep || dep.status === 'invalid') return { ok: false, reason: this.checkDependencies(record) }
      if (dep.status !== 'active') {
        const r = this.activateSingle(depId, activating)
        if (!r.ok) return r
      }
    }
    this.activateRecord(record)
    // activateRecord 内部赋值 status，绕过前面的收窄断言实际状态
    return { ok: (record.status as PluginRecord['status']) === 'active', reason: record.statusMessage }
  }

  /**
   * 单插件完整下线：技能/员工/主进程 deactivate/require 缓存/快捷键/窗口/调度任务/
   * 事件订阅/IPC handler/贡献点全部按插件清理，不触碰其他插件。
   * 不修改 record.status（由调用方决定 disabled/invalid）。
   */
  private deactivateRecord(record: PluginRecord): void {
    const id = record.manifest.id
    // 插件下线后其 locale 可能被覆盖升级：清掉缓存，下次激活重新读取
    for (const key of [...this.pluginLocaleCache.keys()]) {
      if (key.startsWith(`${id}:`)) this.pluginLocaleCache.delete(key)
    }
    this.unregisterPluginSkills(id)
    try {
      const { default: EmployeeRegistryService } = require('../employee-registry.service') as typeof import('../employee-registry.service')
      EmployeeRegistryService.getInstance().unregisterPluginEmployees(id)
    } catch { /* ignore */ }
    if (record.module?.deactivate) {
      try { record.module.deactivate() } catch (err: any) {
        logger.warn(`插件 deactivate 失败: ${id}`, err?.message || err)
      }
    }
    record.module = undefined
    // 清 require 缓存（插件主进程模块是 CJS，require 有缓存，重新加载前必须删除）
    const entry = path.join(record.rootDir, record.manifest.main)
    try { delete require.cache[require.resolve(entry)] } catch { /* ignore */ }
    // 按插件清理宿主状态
    for (const acc of this.registeredShortcuts.get(id) ?? []) {
      try { globalShortcut.unregister(acc) } catch { /* ignore */ }
    }
    this.registeredShortcuts.delete(id)
    this.runtimeWebviewOrigins.delete(id)
    for (const win of this.pluginWindows.get(id) ?? []) {
      if (!win.isDestroyed()) try { win.destroy() } catch { /* ignore */ }
    }
    this.pluginWindows.delete(id)
    for (const [jobId, dispose] of [...this.schedulerJobs]) {
      if (jobId.startsWith(`${id}:`)) {
        try { dispose() } catch { /* ignore */ }
        this.schedulerJobs.delete(jobId)
      }
    }
    for (const key of [...this.handlers.keys()]) {
      if (key.startsWith(`plugin:${id}:`)) this.handlers.delete(key)
    }
    this.contributions.delete(id)
    this.messageActions.delete(id)
    this.pluginSettingsListeners.delete(id)
    for (const key of [...this.viewContributions.keys()]) {
      if (key.startsWith(`${id}:`)) this.viewContributions.delete(key)
    }
    for (const key of [...this.commands.keys()]) {
      if (key.startsWith(`${id}:`)) this.commands.delete(key)
    }
    for (const key of [...this.busResponders.keys()]) {
      if (key.startsWith(`${id}:`)) this.busResponders.delete(key)
    }
    for (const dispose of record.disposers ?? []) {
      try { dispose() } catch { /* ignore */ }
    }
    record.disposers?.clear()
    // 关闭该插件分库下已打开的 KV 连接（下次使用惰性重开；分库路径即 plugin-data/<id>/）
    this.closePluginKvDb(id)
    logger.info(`插件已下线: ${id}`)
  }

  /** 收集直接/间接依赖指定插件的已激活插件 id（下线时需连带下线） */
  private collectDependents(pluginId: string): string[] {
    const result = new Set<string>()
    const visit = (id: string) => {
      for (const [pid, r] of this.records) {
        if (result.has(pid) || r.status !== 'active') continue
        if (Object.keys(r.manifest.dependencies ?? {}).includes(id)) {
          result.add(pid)
          visit(pid)
        }
      }
    }
    visit(pluginId)
    return Array.from(result)
  }

  /**
   * 增量 reconcile：重新扫描磁盘并与内存 records 对比，仅对发生变化的插件做增量下线/激活，
   * 不重建未变化的插件（近似热插拔）。返回受影响的插件 id 列表。
   */
  reconcile(): string[] {
    const next = this.scanRecords(this.readDisabledList())
    const changed = new Set<string>()
    // 1. 已下线/已删除：内存有、磁盘无 → 下线（不删本地文件）
    for (const [id, record] of this.records) {
      if (!next.has(id)) {
        if (record.status === 'active') this.deactivateRecord(record)
        this.records.delete(id)
        changed.add(id)
      }
    }
    // 2. 新增/变更（版本/内容指纹/启停/engine 变化）→ 下线旧贡献后纳入新记录
    for (const [id, nextRecord] of next) {
      const current = this.records.get(id)
      const replaced = !current
        || current.manifest.version !== nextRecord.manifest.version
        || current.rev !== nextRecord.rev
        || current.enabled !== nextRecord.enabled
        || current.engineOk !== nextRecord.engineOk
        || (current.status === 'invalid' && nextRecord.status !== 'invalid')
      if (replaced) {
        if (current?.status === 'active') this.deactivateRecord(current)
        this.records.set(id, nextRecord)
        changed.add(id)
      }
    }
    // 3. 依赖校验 + 拓扑激活（仅对新增/变更/未激活的候选）
    if (changed.size > 0 || Array.from(this.records.values()).some(r => r.enabled && r.status === 'error')) {
      this.validateAndActivateRecords()
    }
    // 4. 依赖者传播：被下线插件（禁用/删除）的依赖者连同下线
    for (const id of changed) {
      const r = this.records.get(id)
      if (!r || !r.enabled) {
        for (const depId of this.collectDependents(id)) {
          const dep = this.records.get(depId)
          if (dep?.status === 'active') {
            this.deactivateRecord(dep)
            dep.status = 'invalid'
            dep.statusMessage = `依赖插件 ${id} 已不可用`
            dep.enabled = false
            changed.add(depId)
          }
        }
        if (r && r.status !== 'invalid') r.status = 'disabled'
      }
    }
    // 5. 有变更时统一收尾：工具集 epoch 递增（运行中 agent 保留旧工具集）+ 广播渲染端增量刷新
    // 与 setEnabled/deletePlugin/importPlugin 路径一致，保证"重新扫描"发现的工具/员工/技能变化即时生效
    if (changed.size > 0) this.afterPluginChanged()
    logger.info(`插件增量 reconcile 完成，变更: ${changed.size > 0 ? Array.from(changed).join(', ') : '无'}`)
    return Array.from(changed)
  }

  /** 插件影响主进程工具/员工/技能集合的变更后调用：清 agent 缓存（跳过运行中的任务） + 广播渲染端变更 */
  private afterPluginChanged(): void {
    try {
      const { default: EmployeeAgentService } = require('../employee-agent.service') as typeof import('../employee-agent.service')
      const agentService = EmployeeAgentService.getInstance()
      // 工具集 epoch 递增：运行中的 agent 保留旧工具集跑完本轮（tools schema 已快照），不打断生成；
      // 本轮结束后下次访问自动重建，新插件工具/员工/技能即时对后续对话生效
      agentService.bumpToolEpoch()
      agentService.clearAgentCache()
    } catch { /* ignore */ }
    this.notifyRendererChanged()
  }

  /** 广播渲染端插件集合变更（payload=全量 rendererPlugins 快照，前端 diff 后增量刷新） */
  notifyRendererChanged(): void {
    const payload = { rendererPlugins: this.getRendererPlugins() }
    for (const win of this.targets) {
      if (!win.isDestroyed()) {
        try { win.webContents.send(IPC_CHANNELS.PLUGIN_CHANGED, payload) } catch { /* ignore */ }
      }
    }
  }

  /** 校验某插件的依赖是否满足（缺失/未启用/无效/版本不满足均返回错误文案） */
  private checkDependencies(r: PluginRecord): string | undefined {
    const deps = r.manifest.dependencies ?? {}
    for (const [depId, range] of Object.entries(deps)) {
      const dep = this.records.get(depId)
      if (!dep) return `缺少依赖插件 ${depId}`
      if (!dep.enabled) return `依赖插件 ${depId} 未启用`
      if (dep.status === 'invalid') return `依赖插件 ${depId} 无效（${dep.statusMessage ?? ''}）`
      if (dep.manifest.version && !engineSatisfies(range, dep.manifest.version)) {
        return `依赖插件 ${depId} 版本不满足 ${range}（当前 ${dep.manifest.version}）`
      }
    }
    return undefined
  }

  private scanPluginInto(records: Map<string, PluginRecord>, rootDir: string, disabled: Set<string>): void {
    // 无效插件统一以 id（目录名）为 key，与有效插件一致，保证可被删除/管理
    const fail = (id: string, message: string) => {
      records.set(id, {
        manifest: { id, name: id, version: '0.0.0', engine: '*', main: '' },
        source: 'user', rootDir, enabled: false, engineOk: false, rev: '', status: 'invalid', statusMessage: message,
      })
    }
    const manifestPath = path.join(rootDir, 'manifest.json')
    if (!fs.existsSync(manifestPath)) return fail(path.basename(rootDir), '缺少 manifest.json')
    let manifest: PluginManifest
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'))
    } catch (err: any) {
      return fail(path.basename(rootDir), `manifest.json 解析失败: ${err?.message || err}`)
    }
    if (!ID_RE.test(manifest.id ?? '')) return fail(path.basename(rootDir), `id 非法: ${manifest.id}`)
    if (RESERVED_IDS.includes(manifest.id)) return fail(manifest.id, `id 为保留字: ${manifest.id}`)
    if (!manifest.main) return fail(manifest.id, '缺少 main 入口')
    const entryPath = path.join(rootDir, manifest.main)
    if (!fs.existsSync(entryPath)) return fail(manifest.id, `主进程入口不存在: ${manifest.main}`)
    const engineOk = engineSatisfies(manifest.engine ?? '*', PLUGIN_PROTOCOL_VERSION)
    if (!engineOk) return fail(manifest.id, `engine 不兼容: 需要 ${manifest.engine}，宿主协议 ${PLUGIN_PROTOCOL_VERSION}`)
    const capCheck = validateCapabilities(manifest.capabilities)
    if (!capCheck.ok) return fail(manifest.id, `capabilities 非法: ${capCheck.reason}`)
    const settingsCheck = validatePluginSettingsSchema(manifest.settings)
    if (!settingsCheck.ok) return fail(manifest.id, `settings 非法: ${settingsCheck.reason}`)
    if (records.has(manifest.id)) {
      logger.warn(`插件 id 冲突，忽略后发现的: ${manifest.id} (${rootDir})`)
      return
    }
    const enabled = !disabled.has(manifest.id)
    records.set(manifest.id, {
      manifest, source: 'user', rootDir, enabled, engineOk, rev: this.computePluginRev(rootDir, manifest),
      status: enabled ? 'error' : 'disabled',
      statusMessage: enabled ? '尚未激活' : undefined,
    })
  }

  /**
   * 插件内容指纹：入口文件（优先渲染端）size + mtime。
   * 插件版本号不变但文件被替换（覆盖重装/直接从磁盘换包）时指纹变化，
   * 用于主进程增量重建与渲染端 cache-bust，避免加载内存/ESM 缓存的旧模块。
   */
  private computePluginRev(rootDir: string, manifest: PluginManifest): string {
    const entry = manifest.renderer || manifest.main
    if (!entry) return ''
    try {
      const stat = fs.statSync(path.join(rootDir, entry))
      return `${stat.size}-${Math.floor(stat.mtimeMs)}`
    } catch {
      return ''
    }
  }

  private activateRecord(record: PluginRecord): void {
    const { manifest, rootDir } = record
    const startedAt = performance.now()
    try {
      const req = createRequire(__filename)
      const mod = req(path.join(rootDir, manifest.main)) as {
        migrations?: PluginMigration[]
        activate: (ctx: PluginContext) => void | Promise<void>
        deactivate?: () => void | Promise<void>
        onSettingsChanged?: (values: Record<string, unknown>) => void
      }
      if (typeof mod.activate !== 'function') throw new Error('主进程入口缺少 activate 导出')

      const ctx = this.buildContext(record)
      this.runMigrations(record, mod.migrations ?? [], ctx)
      mod.activate(ctx)
      record.module = { deactivate: mod.deactivate, onSettingsChanged: mod.onSettingsChanged }
      record.status = 'active'
      record.statusMessage = undefined
      // 插件激活成功后注册其 manifest 声明的数字员工（异常隔离：单员工声明非法只跳过，不影响插件运行）
      this.registerManifestEmployees(record)
      // 插件激活成功后注册其内置 skills（<插件根>/skills/，source='plugin'，异常隔离单技能跳过）
      this.registerPluginSkills(record)
      logger.info(`插件已激活: ${manifest.id} v${manifest.version} (${record.source})，耗时 ${(performance.now() - startedAt).toFixed(0)}ms`)
    } catch (err: any) {
      record.status = 'error'
      record.statusMessage = err?.message || String(err)
      logger.error(`插件激活失败: ${manifest.id}:`, record.statusMessage)
      // 激活中途抛错时 buildContext/activate 可能已注册部分 handler/贡献点/订阅，
      // 走单插件下线清理残留（deactivateRecord 不修改 status，此处保留 error 供重试）
      this.deactivateRecord(record)
    }
  }

  private runMigrations(record: PluginRecord, migrations: PluginMigration[], ctx: PluginContext): void {
    if (!migrations.length) return
    const db = this.openPluginDatabase(record.manifest.id)
    db.exec('CREATE TABLE IF NOT EXISTS plugin_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)')
    const applied = new Set(
      (db.prepare('SELECT version FROM plugin_migrations').all() as { version: string }[]).map(r => r.version)
    )
    for (const migration of migrations) {
      if (applied.has(migration.version)) continue
      logger.info(`执行插件迁移 ${record.manifest.id}@${migration.version}`)
      const run = db.transaction(() => {
        migration.run({
          storage: ctx.storage,
          logger: ctx.services.logger,
        })
        db.prepare('INSERT INTO plugin_migrations (version, applied_at) VALUES (?, ?)')
          .run(migration.version, new Date().toISOString())
      })
      run() // 事务失败即抛错 → activateRecord 捕获 → 插件标记 error
    }
  }

  // ====== ctx 组装 ======

  /** 将插件 manifest.employees 声明注册进员工注册表（激活成功后调用） */
  private registerManifestEmployees(record: PluginRecord): void {
    const list = record.manifest.employees
    if (!list || list.length === 0) return
    const employees: RegisteredEmployee[] = []
    for (const e of list) {
      if (!e || typeof e.key !== 'string' || !EMPLOYEE_KEY_RE.test(e.key)) {
        logger.warn(`插件 ${record.manifest.id} 员工 key 非法，已跳过: ${e?.key}`)
        continue
      }
      if (!e.name || typeof e.systemPrompt !== 'string') {
        logger.warn(`插件 ${record.manifest.id} 员工缺少 name/systemPrompt，已跳过: ${e.key}`)
        continue
      }
      employees.push({
        id: e.key,
        source_key: e.key,
        name: e.name,
        description: e.description || '',
        rules: e.systemPrompt,
        profile_json: '',
        avatar_type: e.avatarType || 'default',
        memory_enabled: false,
        arch_version: 1,
        total_tasks: 0,
        total_approvals: 0,
        created_at: 0,
        updated_at: 0,
        defaultTools: e.defaultTools,
      })
    }
    if (employees.length === 0) return
    const { default: EmployeeRegistryService } = require('../employee-registry.service') as typeof import('../employee-registry.service')
    EmployeeRegistryService.getInstance().registerPluginEmployees(record.manifest.id, record.manifest.name, employees)
  }

  /** 注册插件内置 skills（<插件根>/skills/ 目录约定，source='plugin'）。无 skills 目录则直接返回 */
  private registerPluginSkills(record: PluginRecord): void {
    const skillsDir = path.join(record.rootDir, 'skills')
    if (!fs.existsSync(skillsDir)) return
    try {
      const { default: SkillRegistryService } = require('../skill-registry.service') as typeof import('../skill-registry.service')
      SkillRegistryService.getInstance().registerPluginSkills(record.manifest.id, skillsDir)
    } catch (err: any) {
      logger.warn(`插件 ${record.manifest.id} 技能注册失败（跳过，不影响插件运行）:`, err?.message || err)
    }
  }

  /** 插件下线（禁用/热重载/删除）时把其技能从可用集合移除（DB 记录保留，员工分配不丢失） */
  private unregisterPluginSkills(pluginId: string): void {
    try {
      const { default: SkillRegistryService } = require('../skill-registry.service') as typeof import('../skill-registry.service')
      SkillRegistryService.getInstance().markPluginSkillsInactive(pluginId)
    } catch (err: any) {
      logger.warn(`插件 ${pluginId} 技能下线失败（忽略）:`, err?.message || err)
    }
  }

  /** 物理删除插件技能（仅插件删除时）：连同员工分配关联级联清除 */
  private removePluginSkills(pluginId: string): void {
    try {
      const { default: SkillRegistryService } = require('../skill-registry.service') as typeof import('../skill-registry.service')
      SkillRegistryService.getInstance().removePluginSkills(pluginId)
    } catch (err: any) {
      logger.warn(`插件 ${pluginId} 技能删除失败（忽略）:`, err?.message || err)
    }
  }

  /** 校验系统能力特性（capabilities.system.features） */
  private hasSystemFeature(record: PluginRecord, feature: Parameters<typeof hasSystemFeature>[1]): boolean {
    return hasSystemFeature(record.manifest.capabilities, feature)
  }

  private openPluginDatabase(id: string, name = 'index'): Database.Database {
    const dir = this.getPluginDataDir(id)
    fs.mkdirSync(dir, { recursive: true })
    const db = new Database(path.join(dir, `${name}.db`))
    db.pragma('journal_mode = WAL')
    return db
  }

  /** 插件 KV 专用连接（index.db，按插件缓存复用；key = 插件 id，个别旧快照的 key 兼容为分库路径，闭库时按目录收尾段归一匹配） */
  private kvDbs = new Map<string, Database.Database>()

  private getKvDb(id: string): Database.Database {
    let db = this.kvDbs.get(id)
    if (!db) {
      db = this.openPluginDatabase(id)
      db.exec('CREATE TABLE IF NOT EXISTS plugin_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
      this.kvDbs.set(id, db)
    }
    return db
  }

  /** 设置项在内核 settings 表中的存储键 */
  private settingsStorageKey(pluginId: string): string {
    return `plugin.settings:${pluginId}`
  }

  private readStoredSettings(pluginId: string): Record<string, unknown> {
    try {
      const row = DatabaseService.getInstance().getDb()
        .prepare('SELECT value FROM settings WHERE key = ?').get(this.settingsStorageKey(pluginId)) as { value: string } | undefined
      const parsed = row?.value ? JSON.parse(row.value) : null
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }

  /** 当前生效的设置值（schema 默认值 + 已保存值，非法值回退默认） */
  private resolvePluginSettings(record: PluginRecord): Record<string, unknown> {
    return resolveSettingValues(record.manifest.settings, this.readStoredSettings(record.manifest.id))
  }

  /** 设置变更通知：插件监听器 → 模块热应用回调 → 插件渲染端广播 */
  private notifyPluginSettingsChanged(record: PluginRecord, values: Record<string, unknown>): void {
    const id = record.manifest.id
    for (const listener of this.pluginSettingsListeners.get(id) ?? []) {
      try { listener(values) } catch (err: any) {
        logger.warn(`插件设置监听执行失败: ${id}`, err?.message || err)
      }
    }
    try { record.module?.onSettingsChanged?.(values) } catch (err: any) {
      logger.warn(`插件 onSettingsChanged 执行失败: ${id}`, err?.message || err)
    }
    this.broadcast(id, 'settings:changed', values)
  }

  /** 关闭某插件的 KV 专用连接（插件分库 plugin-data/<id>/index.db，下线时释放 fd；下次使用重新惰性打开） */
  private closePluginKvDb(id: string): void {
    for (const key of [...this.kvDbs.keys()]) {
      if (key === id || path.basename(path.dirname(path.resolve(key))) === id) {
        this.closeKvDbEntry(key)
      }
    }
  }

  /** 退出时关闭全部插件 KV 专用连接 */
  private closeAllKvDbs(): void {
    for (const key of [...this.kvDbs.keys()]) {
      this.closeKvDbEntry(key)
    }
  }

  private closeKvDbEntry(key: string): void {
    const db = this.kvDbs.get(key)
    if (!db) return
    this.kvDbs.delete(key)
    try { db.close() } catch (err: any) {
      logger.warn(`插件 KV 库关闭失败（${key}，忽略）:`, err?.message || err)
    }
  }

  /** 跨插件共享 KV 宿主库（惰性打开，跨插件/跨热重载持久） */
  private getSharedDb(): Database.Database {
    if (!this.sharedDb) {
      this.sharedDb = new Database(path.join(this.dataDir, 'plugin-shared.db'))
      this.sharedDb.pragma('journal_mode = WAL')
      this.sharedDb.exec(`
        CREATE TABLE IF NOT EXISTS plugin_shared (
          namespace TEXT NOT NULL,
          key TEXT NOT NULL,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (namespace, key)
        )
      `)
    }
    return this.sharedDb
  }

  /** 校验共享 KV key 与插件方法名的简单命名规则（防冲突与路径穿越语义混淆） */
  private assertSimpleName(name: string, what: string): void {
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(name)) {
      throw new Error(`${what} 非法: ${name}（仅允许字母/数字/._-，≤128）`)
    }
  }

  /** 插件 locale 缓存（key = 插件 id:版本号，升级后自动失效） */
  private pluginLocaleCache = new Map<string, Record<string, Record<string, unknown>>>()

  /** 读取插件 locale 目录下的语言包（缺失或解析失败返回空对象） */
  private loadPluginLocales(record: PluginRecord): Record<string, Record<string, unknown>> {
    const cacheKey = `${record.manifest.id}:${record.rev}`
    const cached = this.pluginLocaleCache.get(cacheKey)
    if (cached) return cached
    const locales: Record<string, Record<string, unknown>> = {}
    const localeDir = path.join(record.rootDir, record.manifest.locale ?? 'locale')
    try {
      for (const file of fs.readdirSync(localeDir)) {
        const m = /^([\w-]+)\.json$/.exec(file)
        if (!m) continue
        try { locales[m[1]] = JSON.parse(fs.readFileSync(path.join(localeDir, file), 'utf-8')) } catch { /* 忽略坏文件 */ }
      }
    } catch { /* 无 locale 目录 */ }
    this.pluginLocaleCache.set(cacheKey, locales)
    return locales
  }

  /**
   * 主进程侧插件文案解析（ctx.services.i18n.t）：
   * 用当前应用语言查插件 locale，缺失回退 zh-CN，再回退 key 本身。
   */
  private translatePluginText(record: PluginRecord, key: string, params?: Record<string, string | number>): string {
    const locales = this.loadPluginLocales(record)
    const lookup = (lng: string): unknown => {
      const bundle = locales[lng]
      if (!bundle) return undefined
      // 插件 locale 普遍使用扁平 key（如 "settings.greeting"）；优先直取，兼容嵌套结构
      if (Object.prototype.hasOwnProperty.call(bundle, key)) return bundle[key]
      return key.split('.').reduce<unknown>(
        (acc, part) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[part] : undefined),
        bundle,
      )
    }
    const resolved = lookup(mainUiI18n.getLocale()) ?? lookup('zh-CN')
    let text = typeof resolved === 'string' ? resolved : key
    if (params) {
      for (const [name, value] of Object.entries(params)) {
        text = text.split(`{{${name}}}`).join(String(value))
      }
    }
    return text
  }

  /** 插件 locale 缺失该 key 时回退 manifest 原文 */
  private localizedPluginText(record: PluginRecord, key: string, fallback: string): string {
    const text = this.translatePluginText(record, key)
    return text === key ? fallback : text
  }

  private buildContext(record: PluginRecord): PluginContext {
    const { manifest } = record
    const pluginLogger = createLogger(`Plugin:${manifest.id}`)

    const services: PluginServices = {
      logger: pluginLogger,
      host: {
        getDataDir: () => {
          const { default: PathService } = require('../path.service')
          return PathService.getInstance().getDataDir()
        },
        listNativeModules: () => ({ ...HOST_NATIVE_DEPENDENCIES }),
      },
      i18n: {
        t: (key, params) => this.translatePluginText(record, key, params),
      },
    }

    // ====== 插件私有密钥（services.secrets，需 capabilities.secrets 授权） ======
    if (getCapability(record.manifest.capabilities, 'secrets')) {
      const { SecureKeyStorage } = require('../secure-key-storage') as typeof import('../secure-key-storage')
      const secrets = new SecureKeyStorage(DatabaseService.getInstance().getDb())
      const assertKey = (key: string): string => {
        if (!/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(key)) throw new Error(`非法密钥名: ${key}`)
        return key
      }
      services.secrets = {
        get: async (key) => secrets.getPluginSecret(manifest.id, assertKey(key)),
        set: async (key, value) => { await secrets.savePluginSecret(manifest.id, assertKey(key), String(value)) },
        delete: async (key) => { await secrets.deletePluginSecret(manifest.id, assertKey(key)) },
      }
    }

    // ====== 数据访问层（services.data，需 capabilities.data 授权） ======
    if (getCapability(record.manifest.capabilities, 'data')) {
      const { default: WorkspaceManagerService } = require('../workspace-manager.service')
      const { default: LLMClientService } = require('../llm-client.service')
      const { default: EmployeeMemoryService } = require('../employee-memory.service')
      const db = DatabaseService.getInstance().getDb()
      services.data = createDataAccessService({
        workspace: {
          getAllConversationsWithEmployee: (p) => WorkspaceManagerService.getInstance().getAllConversationsWithEmployee(p),
          getConversation: (id) => WorkspaceManagerService.getInstance().getConversation(id),
          getConversationMessages: (id) => {
            try {
              return WorkspaceManagerService.getInstance().getConversationMessages(id)
            } catch {
              return []
            }
          },
          appendConversationMessage: (id, message) => {
            const seq = WorkspaceManagerService.getInstance().appendConversationMessage(id, message)
            // 其它入口（如飞书）写入主会话后通知各窗口刷新，避免主窗口长期停留在旧消息
            for (const win of BrowserWindow.getAllWindows()) {
              try {
                win.webContents.send(IPC_CHANNELS.CONVERSATION_CHANGED, { id, action: 'update' })
              } catch { /* 窗口销毁时忽略 */ }
            }
            return seq
          },
          upsertConversationMessage: (id, message) => {
            const seq = WorkspaceManagerService.getInstance().upsertConversationMessage(id, message)
            for (const win of BrowserWindow.getAllWindows()) {
              try {
                win.webContents.send(IPC_CHANNELS.CONVERSATION_CHANGED, { id, action: 'update' })
              } catch { /* 窗口销毁时忽略 */ }
            }
            return seq
          },
          createConversation: (e, s, t, m, p) => WorkspaceManagerService.getInstance().createConversation(e, s, t, m, p),
          updateConversation: (id, data) => WorkspaceManagerService.getInstance().updateConversation(id, data),
          deleteConversation: (id) => WorkspaceManagerService.getInstance().deleteConversation(id),
          ensureOneAvatarConversation: () => {
            // 管家已迁移为独立线程（butler:*），不再作为员工会话暴露给插件数据层
            throw new Error('OneAvatar 已迁移为独立管家线程，插件请通过管家入口发送消息')
          },
          getEmployeeList: () => WorkspaceManagerService.getInstance().getEmployeeList(),
          getEmployee: (id) => WorkspaceManagerService.getInstance().getEmployee(id),
          createEmployee: (n, d, p, r) => WorkspaceManagerService.getInstance().createEmployee(n, d, p, r),
          updateEmployee: (id, data) => WorkspaceManagerService.getInstance().updateEmployee(id, data),
          deleteEmployee: (id, dw) => WorkspaceManagerService.getInstance().deleteEmployee(id, dw),
        },
        llm: {
          getProviderList: () => LLMClientService.getInstance().getProviderList(),
          getProvider: (id) => LLMClientService.getInstance().getProvider(id),
          createProvider: (p) => LLMClientService.getInstance().createProvider(p),
          updateProvider: (id, p) => LLMClientService.getInstance().updateProvider(id, p),
          deleteProvider: (id) => LLMClientService.getInstance().deleteProvider(id),
        },
        memory: {
          listMemories: (e) => EmployeeMemoryService.getInstance().listMemories(e),
          searchMemories: (e, q, l) => EmployeeMemoryService.getInstance().searchMemories(e, q, l),
          createMemory: (p) => EmployeeMemoryService.getInstance().createMemory(p),
          updateMemory: (id, p) => EmployeeMemoryService.getInstance().updateMemory(id, p),
          deleteMemory: (id) => EmployeeMemoryService.getInstance().deleteMemory(id),
          togglePin: (id) => EmployeeMemoryService.getInstance().togglePin(id),
        },
        settings: {
          get: (key) => (db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value,
        },
      })
    }

    // ====== 宿主能力层（services.execute，需 capabilities.execute 授权） ======
    if (getCapability(record.manifest.capabilities, 'execute')) {
      const EmployeeAgentService = require('../employee-agent.service').default
      const LLMClientService = require('../llm-client.service').default
      const { createPiProvider } = require('../agent/llm/pi-provider-factory')
      const pluginId = manifest.id
      services.execute = createExecuteService({
        runAgentTask: async (params, callbacks, signal) => {
          const employeeAgent = EmployeeAgentService.getInstance()
          const { provider_id, model_id } = (() => {
            const db = DatabaseService.getInstance().getDb()
            const emp = db.prepare('SELECT provider_id, model_id FROM employees WHERE id = ?').get(params.employeeId) as any
            return emp || { provider_id: null, model_id: null }
          })()
          let conversationId = params.conversationId
          if (!conversationId) {
            const { default: WorkspaceManagerService } = require('../workspace-manager.service')
            const conv = WorkspaceManagerService.getInstance().createConversation(params.employeeId)
            conversationId = conv.id
          }
          let resultText = ''
          await employeeAgent.chatStream(
            {
              employee_id: params.employeeId,
              provider_id: provider_id,
              model_id: model_id,
              messages: [{ role: 'user', content: params.prompt }],
              conversation_id: conversationId,
              use_skills: false,
              collection_ids: [] as string[],
              minimal_mode: true,
              high_permission: false,
            },
            {
              onChunk: (text: string) => { resultText += text; callbacks?.onChunk?.(text) },
              onDone: () => callbacks?.onDone?.({ text: resultText }),
              onError: (err: string) => callbacks?.onError?.(err),
            },
            signal,
          )
          return { conversationId, text: resultText }
        },
        runAgentChat: async (params, callbacks, signal) => {
          // 通用模式：不传 employeeId，走通用对话引擎（不绑定员工，自定义 system + tools）
          if (!params.employeeId) {
            const GenericChatService = require('../generic-chat.service').default
            const genericChat = GenericChatService.getInstance()
            // 会话 id：复用传入或新建（通用对话不进入任务列表，conversationId 由调用方管理）
            let conversationId = params.conversationId
            if (!conversationId) {
              conversationId = `generic_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
            }
            const tools = (params.tools || []).map((t: any) => ({
              ...t,
              source: 'plugin' as const,
              permission: t.permission as any,
              handler: (args: any, context: any) => t.handler(args, {
                ...(context || {}),
                employeeId: null,
              }),
            }))

            // 可选：注入宿主内置 shell/文件工具，并分配任务工作区（类似数字员工）
            let builtinTools: any[] = []
            let taskWorkspace = params.workspacePath
            if (params.enableBuiltinTools) {
              const { shellExecTool } = require('../agent/tools/shell-exec.tool')
              const { residentFileTools } = require('../agent/tools/fs-tools')
              builtinTools = [shellExecTool, ...residentFileTools]
              // 插件已指定任务工作区（持久化到会话）则直接复用，否则在插件数据目录下为本次会话新建
              if (!taskWorkspace) {
                const { default: PathService } = require('../path.service')
                const base = path.join(PathService.getInstance().getDataDir(), 'plugins', manifest.id, 'tasks')
                const ts = new Date()
                const pad = (n: number) => String(n).padStart(2, '0')
                const dirName = `${ts.getFullYear()}${pad(ts.getMonth() + 1)}${pad(ts.getDate())}_${pad(ts.getHours())}${pad(ts.getMinutes())}${pad(ts.getSeconds())}`
                taskWorkspace = path.join(base, dirName)
                let i = 1
                while (fs.existsSync(taskWorkspace)) {
                  taskWorkspace = path.join(base, `${dirName}_${i}`)
                  i++
                }
                fs.mkdirSync(taskWorkspace, { recursive: true })
              }
              // 插件传入的目录可能尚未创建，确保存在以便文件工具使用
              if (!fs.existsSync(taskWorkspace)) fs.mkdirSync(taskWorkspace, { recursive: true })
            }

            const run = () => genericChat.chatStream(
              {
                providerId: params.providerId,
                modelId: params.modelId,
                systemPrompt: params.system,
                tools: [...builtinTools, ...tools],
                useSkills: params.useSkills ?? false,
                enableThinking: params.enableThinking ? 'high' : false,
                minimalMode: params.minimalMode ?? false,
                conversationId,
                // LLM 调用日志按插件名/会话分文件，便于定位
                logName: pluginId,
              },
              params.messages,
              {
                onChunk: (text: string) => callbacks?.onChunk?.(text),
                onThought: (thought: string) => callbacks?.onThought?.(thought),
                onToolCall: (tc: any) => callbacks?.onToolCall?.({ id: tc.id, name: tc.name, arguments: tc.args, iteration: tc.iteration }),
                onToolCallDelta: (delta: any) => callbacks?.onToolCallDelta?.(delta),
                onToolResult: (tr: any) => callbacks?.onToolResult?.(tr),
                onToolProgress: (p: any) => callbacks?.onToolProgress?.(p),
                onDone: (metadata?: any) => callbacks?.onDone?.(metadata),
                onError: (err: string) => callbacks?.onError?.(err),
              },
              signal,
            )

            if (taskWorkspace) {
              const { interactionContext } = require('../unified-interaction.service')
              await interactionContext.run(
                {
                  sessionId: conversationId,
                  employeeId: 'generic',
                  conversationId,
                  workspacePath: taskWorkspace,
                  highPermission: params.highPermission === true,
                },
                run,
              )
            } else {
              await run()
            }
            return { conversationId }
          }

          const employeeAgent = EmployeeAgentService.getInstance()
          // 会话 id 必须为字符串：复用传入或新建（ExecuteDeps 契约要求返回 { conversationId: string }）
          let conversationId: string
          if (params.conversationId) {
            conversationId = params.conversationId
          } else {
            const { default: WorkspaceManagerService } = require('../workspace-manager.service')
            conversationId = WorkspaceManagerService.getInstance().createConversation(params.employeeId).id
          }
          await employeeAgent.chatStream(
            {
              employee_id: params.employeeId,
              provider_id: params.providerId,
              model_id: params.modelId,
              messages: params.messages,
              conversation_id: conversationId,
              use_skills: params.useSkills ?? false,
              enable_thinking: params.enableThinking ? 'high' : false,
              minimal_mode: params.minimalMode ?? true,
              high_permission: params.highPermission ?? false,
              system: params.system,
            },
            {
              onChunk: (text: string) => callbacks?.onChunk?.(text),
              onThought: (thought: string) => callbacks?.onThought?.(thought),
              onToolCall: (tc: any) => callbacks?.onToolCall?.({ id: tc.id, name: tc.name, arguments: tc.args, iteration: tc.iteration }),
              onToolCallDelta: (delta: any) => callbacks?.onToolCallDelta?.(delta),
              onToolResult: (tr: any) => callbacks?.onToolResult?.(tr),
              onToolProgress: (p: any) => callbacks?.onToolProgress?.(p),
              onDone: (metadata?: any) => callbacks?.onDone?.(metadata),
              onError: (err: string) => callbacks?.onError?.(err),
            },
            signal,
          )
          return { conversationId }
        },
        runLlmChat: async (params) => {
          const llmClient = LLMClientService.getInstance()
          const providerId = params.providerId || (() => {
            const providers = llmClient.getProviderList() as any[]
            return providers.find((p: any) => p.is_default)?.id || providers[0]?.id
          })()
          const provider = await llmClient.getProviderConfig(providerId)
          if (!provider) throw new Error('No LLM provider available')
          const pi = await createPiProvider(provider.id, params.modelId || provider.model)
          if (!pi) throw new Error('Failed to create LLM provider')
          const messages: any[] = []
          if (params.system) messages.push({ role: 'system', content: params.system })
          messages.push({ role: 'user', content: params.prompt })
          const response = await pi.chat(messages, [], { logSource: `plugin:${pluginId}` })
          return response.content
        },
        runLlmStream: async (params, callbacks, signal) => {
          const llmClient = LLMClientService.getInstance()
          const providerId = params.providerId || (() => {
            const providers = llmClient.getProviderList() as any[]
            return providers.find((p: any) => p.is_default)?.id || providers[0]?.id
          })()
          const provider = await llmClient.getProviderConfig(providerId)
          if (!provider) throw new Error('No LLM provider available')
          const pi = await createPiProvider(provider.id, params.modelId || provider.model)
          if (!pi) throw new Error('Failed to create LLM provider')
          const messages: any[] = []
          if (params.system) messages.push({ role: 'system', content: params.system })
          if (params.history) {
            for (const h of params.history) messages.push({ role: 'user', content: h })
          }
          messages.push({ role: 'user', content: params.prompt })
          let accumulated = ''
          await pi.chatStream(
            messages,
            [],
            {
              onChunk: (chunk: string) => { accumulated += chunk; callbacks?.onChunk?.(chunk) },
              onThought: (thought: string) => callbacks?.onThought?.(thought),
              onToolCall: (tc: any) => callbacks?.onToolCall?.(tc),
            },
            signal,
            { temperature: params.temperature, maxTokens: params.maxTokens, logSource: `plugin:${pluginId}` },
          )
          return accumulated
        },
      })
    }

    // ====== 模板任务运行层（services.workflow，需 capabilities.workflow 授权） ======
    if (getCapability(record.manifest.capabilities, 'workflow')) {
      const { default: WorkflowRuntimeService } = require('../workflow-runtime.service')
      if (!record.disposers) record.disposers = new Set()
      const disposers = record.disposers
      services.workflow = {
        run: async (params: any) => WorkflowRuntimeService.getInstance().startRun(params),
        getRun: async (runId: string) => WorkflowRuntimeService.getInstance().getRun(runId) ?? null,
        listRuns: async (filter?: any) => WorkflowRuntimeService.getInstance().listRuns(filter),
        abortRun: async (runId: string) => WorkflowRuntimeService.getInstance().abortRun(runId),
        deleteRun: async (runId: string) => WorkflowRuntimeService.getInstance().deleteRun(runId),
        deleteRunWorkspace: async (path: string) => WorkflowRuntimeService.getInstance().deleteRunWorkspace(path),
        onRunEvent: (runId: string | undefined, callback: (event: any) => void) => {
          const listener = (event: any) => {
            if (runId && event?.runId !== runId) return
            callback(event)
          }
          const set = this.kernelEventListeners.get(WORKFLOW_EVENT_NAME) ?? new Set()
          set.add(listener)
          this.kernelEventListeners.set(WORKFLOW_EVENT_NAME, set)
          const cleanup = () => {
            disposers.delete(cleanup)
            const current = this.kernelEventListeners.get(WORKFLOW_EVENT_NAME)
            current?.delete(listener)
            if (current && current.size === 0) this.kernelEventListeners.delete(WORKFLOW_EVENT_NAME)
          }
          disposers.add(cleanup)
          return cleanup
        },
      }
    }

    // ====== 系统集成层（services.events，需 capabilities.events 授权） ======
    if (getCapability(record.manifest.capabilities, 'events')) {
      const base = createEventBus(this.kernelEventListeners, manifest.id, pluginLogger)
      if (!record.disposers) record.disposers = new Set()
      // 包装 subscribe：记录取消函数到 record.disposers，单插件下线时统一取消其全部事件订阅
      const disposers = record.disposers
      services.events = {
        ...base,
        subscribe: ((event: string, callback: (payload: unknown) => void) => {
          const dispose = base.subscribe(event, callback)
          // cleanup 同时注册进 record.disposers 与返回给插件：任一触发都取消订阅并修剪空监听集合
          const cleanup = () => {
            disposers.delete(cleanup)
            dispose()
            const set = this.kernelEventListeners.get(event)
            if (set && set.size === 0) this.kernelEventListeners.delete(event)
          }
          disposers.add(cleanup)
          return cleanup
        }) as typeof base.subscribe,
        publish: base.publish,
      }
    }

    // ====== KMS 数据查询层（services.kms，需 capabilities.kms 授权） ======
    if (getCapability(record.manifest.capabilities, 'kms')) {
      const { default: KMSService } = require('../kms/kms.service')
      const kms = KMSService.getInstance()
      const guard = (kind: 'search' | 'content' | 'collections') => {
        const check = canQueryKms(record.manifest.capabilities, kind)
        if (!check.ok) throw new Error(check.reason)
      }
      services.kms = {
        search: async (query, options) => {
          guard('search')
          if (typeof query !== 'string' || !query.trim()) throw new Error('kms.search 需要 query')
          return kms.search(query, {
            collectionIds: options?.collectionIds,
            fileExtensions: options?.fileExtensions,
            topK: options?.limit,
          })
        },
        listCollections: async () => {
          guard('collections')
          return (kms.listCollections() as Array<{ id: string; name: string; description: string; file_count: number }>)
            .map((c) => ({ id: c.id, name: c.name, description: c.description ?? '', file_count: c.file_count ?? 0 }))
        },
        getContent: async (fileId, options) => {
          guard('content')
          if (typeof fileId !== 'string' || !fileId) throw new Error('kms.getContent 需要 fileId')
          return kms.getFileContent(fileId, {
            paragraphId: options?.paragraphId,
            maxChars: options?.maxChars,
          })
        },
      }
    }

    // ====== 插件协作层（services.shared / bus，需 capabilities.collaboration 授权） ======
    if (hasCollaboration(record.manifest.capabilities)) {
      const pluginId = manifest.id
      const sharedCap = getSharedCapability(record.manifest.capabilities)
      if (sharedCap) {
        const db = this.getSharedDb()
        const readAll = !!sharedCap.read
        const sharedGet = <T,>(namespace: string, key: string, def?: T): Promise<T | undefined> => {
          const row = db.prepare('SELECT value FROM plugin_shared WHERE namespace = ? AND key = ?').get(namespace, key) as { value: string } | undefined
          return Promise.resolve(row ? JSON.parse(row.value) as T : def)
        }
        services.shared = {
          set: (key, value) => {
            this.assertSimpleName(key, '共享 key')
            db.prepare(
              'INSERT INTO plugin_shared (namespace, key, value, updated_at) VALUES (?, ?, ?, ?) ' +
              'ON CONFLICT(namespace, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
            ).run(pluginId, key, JSON.stringify(value), Date.now())
            return Promise.resolve()
          },
          get: (key, def) => {
            this.assertSimpleName(key, '共享 key')
            return sharedGet(pluginId, key, def)
          },
          getFrom: (target, key, def) => {
            this.assertSimpleName(target, '插件 id'); this.assertSimpleName(key, '共享 key')
            if (target !== pluginId && !readAll) throw new Error('跨插件读共享数据需要 collaboration.shared.read 能力')
            return sharedGet(target, key, def)
          },
          delete: (key) => {
            this.assertSimpleName(key, '共享 key')
            db.prepare('DELETE FROM plugin_shared WHERE namespace = ? AND key = ?').run(pluginId, key)
            return Promise.resolve()
          },
          keys: () => {
            const rows = db.prepare('SELECT key FROM plugin_shared WHERE namespace = ?').all(pluginId) as { key: string }[]
            return Promise.resolve(rows.map(r => r.key))
          },
          keysAll: () => {
            if (!readAll) return Promise.reject(new Error('列出全部共享 key 需要 collaboration.shared.read 能力'))
            const rows = db.prepare('SELECT namespace, key FROM plugin_shared').all() as { namespace: string; key: string }[]
            return Promise.resolve(rows.map(r => `${r.namespace}:${r.key}`))
          },
        }
      }
      services.bus = {
        respond: (method, handler) => {
          this.assertSimpleName(method, '方法名')
          const full = `${pluginId}:${method}`
          this.busResponders.set(full, handler)
          return () => { if (this.busResponders.get(full) === handler) this.busResponders.delete(full) }
        },
        call: <T,>(targetMethod: string, payload?: unknown): Promise<T> => {
          const check = canCallPlugin(record.manifest.capabilities, targetMethod)
          if (!check.ok) return Promise.reject(new Error(check.reason))
          const handler = this.busResponders.get(targetMethod)
          if (!handler) return Promise.reject(new Error(`跨插件方法未注册: ${targetMethod}`))
          return Promise.resolve().then(() => handler(payload)) as Promise<T>
        },
      }
    }

    if (this.hasSystemFeature(record, 'notification')) {
      const { default: NotificationService } = require('../notification.service')
      services.notification = {
        // 系统通知由主进程直接展示，需在此按当前语言解析插件文案（渲染端通知会再次用 i18nKey 本地化）；
        // 文案键在插件 locale 中缺失时保留插件传入的兜底文案
        notify: (payload: PluginNotificationPayload) => {
          const resolve = (key?: string, fallback?: string): string => {
            if (!key) return fallback || ''
            const text = this.translatePluginText(record, key, payload.i18nParams)
            return text === key ? (fallback || '') : text
          }
          return NotificationService.getInstance().notify({
            title: resolve(payload.i18nTitleKey, payload.title),
            body: resolve(payload.i18nKey, payload.body),
            clickTarget: payload.clickTarget as any,
            clickId: payload.clickId,
            source: `plugin:${manifest.id}`,
            silent: payload.silent,
            i18nKey: payload.i18nKey,
            i18nTitleKey: payload.i18nTitleKey,
            i18nParams: payload.i18nParams,
          } as any)
        },
      }
    }

    if (this.hasSystemFeature(record, 'scheduler')) {
      const jobMap = this.schedulerJobs
      const pluginId = manifest.id
      // 回调异常隔离：单插件定时回调抛错不允许冒泡为 uncaughtException 导致宿主退出
      const safeFn = (fn: (...args: any[]) => any) => (...args: any[]) => {
        try {
          const ret = fn(...args)
          if (ret && typeof ret.catch === 'function') {
            ret.catch((err: any) => logger.error(`Plugin ${pluginId} scheduler callback rejected:`, err))
          }
        } catch (err) {
          logger.error(`Plugin ${pluginId} scheduler callback threw:`, err)
        }
      }
      services.scheduler = {
        every: (intervalMs, fn) => {
          const id = `${pluginId}:every:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`
          const timer = setInterval(safeFn(fn), intervalMs)
          if (timer.unref) timer.unref()
          jobMap.set(id, () => clearInterval(timer))
          return id
        },
        cron: (expression, fn) => {
          const id = `${pluginId}:cron:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`
          // 仅支持 5 段式且每段为 * 或单个精确值；*/n、区间、列表等语法不支持，显式抛错避免静默失效
          const parts = expression.trim().split(/\s+/)
          if (parts.length !== 5) throw new Error(`cron 表达式必须为 5 段式: ${expression}`)
          for (const part of parts) {
            if (part !== '*' && !/^\d+$/.test(part)) {
              throw new Error(`cron 表达式仅支持 * 或单个数值（不支持 */n、区间、列表）: ${expression}`)
            }
          }
          const safe = safeFn(fn)
          // 简单实现：每分钟检查一次 cron 表达式
          const check = () => {
            const now = new Date()
            const matchMin = parts[0] === '*' || parts[0] === String(now.getMinutes())
            const matchHour = parts[1] === '*' || parts[1] === String(now.getHours())
            const matchDay = parts[2] === '*' || parts[2] === String(now.getDate())
            const matchMonth = parts[3] === '*' || parts[3] === String(now.getMonth() + 1)
            const matchDow = parts[4] === '*' || parts[4] === String(now.getDay())
            if (matchMin && matchHour && matchDay && matchMonth && matchDow) safe()
          }
          // 先对齐到下一分钟边界再启动，避免 setInterval 从注册时刻起算导致漏触发/重复触发
          const msToNextMinute = 60_000 - (Date.now() % 60_000)
          const timer = setTimeout(() => {
            check()
            const interval = setInterval(check, 60_000)
            if (interval.unref) interval.unref()
            jobMap.set(id, () => clearInterval(interval))
          }, msToNextMinute)
          if (timer.unref) timer.unref()
          jobMap.set(id, () => clearTimeout(timer))
          return id
        },
        cancel: (jobId) => {
          const dispose = jobMap.get(jobId)
          if (dispose) { dispose(); jobMap.delete(jobId) }
        },
      }
    }

    if (this.hasSystemFeature(record, 'windows')) {
      // 预加载脚本路径
      const getPreloadPath = () => {
        if (!app.isPackaged || process.env.WORKAVATAR_E2E === '1') {
          return path.join(process.cwd(), 'dist-electron', 'preload', 'index.js')
        }
        return path.join(__dirname, '..', '..', '..', 'preload', 'index.js')
      }
      services.windows = {
        create: (options: PluginWindowOptions): PluginWindowHandle => {
          const id = `${manifest.id}:win:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`
          // 远程 URL（OAuth 登录页等）不注入宿主 preload，避免宿主 IPC 通道泄漏给外部页面；
          // data:/about: 为插件主进程自生成的内联页面（如 voice 悬浮字幕），按本地内容处理
          const isRemoteUrl = !options.contentPath && !!options.url && !/^(plugin:|file:|data:|about:)/i.test(options.url)
          const winOptions: any = {
            width: options.width,
            height: options.height,
            title: options.title || manifest.name,
            autoHideMenuBar: true,
            show: false,
            webPreferences: {
              nodeIntegration: false,
              contextIsolation: true,
              preload: isRemoteUrl ? undefined : getPreloadPath(),
            },
          }
          if (options.alwaysOnTop) winOptions.alwaysOnTop = true
          if (options.frame !== undefined) winOptions.frame = options.frame
          if (options.transparent) {
            winOptions.transparent = true
            winOptions.hasShadow = options.hasShadow ?? false
          }
          if (options.skipTaskbar) winOptions.skipTaskbar = true
          if (options.focusable !== undefined) winOptions.focusable = options.focusable
          if (options.resizable !== undefined) winOptions.resizable = options.resizable
          if (options.x !== undefined) winOptions.x = options.x
          if (options.y !== undefined) winOptions.y = options.y

          const win = new BrowserWindow(winOptions)
          win.once('ready-to-show', () => win.show())
          // 窗口按插件归属记录（下线时仅销毁该插件创建的窗口）
          if (!this.pluginWindows.has(manifest.id)) this.pluginWindows.set(manifest.id, new Set())
          this.pluginWindows.get(manifest.id)!.add(win)
          // 窗口纳入广播目标；closed 时统一从两个集合清理
          this.targets.add(win)
          win.on('closed', () => { this.pluginWindows.get(manifest.id)?.delete(win); this.targets.delete(win) })

          // 加载内容
          if (options.contentPath) {
            const fullPath = path.resolve(record.rootDir, options.contentPath)
            win.loadFile(fullPath)
          } else if (options.url) {
            win.loadURL(options.url)
          }

          return {
            id,
            close: () => { if (!win.isDestroyed()) win.close() },
            send: (event, payload) => { if (!win.isDestroyed()) win.webContents.send(event, payload) },
            onClosed: (cb) => { win.on('closed', () => cb()) },
            setSize: (w, h) => { if (!win.isDestroyed()) win.setSize(w, h) },
            show: () => { if (!win.isDestroyed()) win.show() },
            hide: () => { if (!win.isDestroyed()) win.hide() },
            isVisible: () => !win.isDestroyed() && win.isVisible(),
          }
        },
      }
    }

    if (this.hasSystemFeature(record, 'native')) {
      // 校验模块在宿主原生白名单内；不在则拒绝借用并提示，避免插件依赖宿主未提供模块
      const assertNativeWhitelisted = (name: string) => {
        if (!(name in HOST_NATIVE_DEPENDENCIES)) {
          throw new Error(`宿主不提供原生模块 "${name}"；可用：${Object.keys(HOST_NATIVE_DEPENDENCIES).join(', ')}`)
        }
      }
      services.native = {
        borrow: (name) => {
          assertNativeWhitelisted(name)
          try { return require(name) } catch { return null }
        },
        modulePath: (name) => {
          assertNativeWhitelisted(name)
          try { return require.resolve(name) } catch { return '' }
        },
      }
    }

    const contributions: CollectedContributions = {
      agentTools: [], mcpTools: [], fileAssociations: new Map(), agentMiddlewares: [],
    }
    this.contributions.set(manifest.id, contributions)

    const record_ = record
    return {
      manifest,
      hostVersion: app.getVersion(),
      paths: {
        root: record_.rootDir,
        data: this.getPluginDataDir(manifest.id),
        resources: path.join(record_.rootDir, 'resources'),
      },
      ipc: {
        handle: (channel, handler) => {
          if (!channel || channel.includes(':')) throw new Error(`非法通道名: ${channel}`)
          const scope = manifest.ipc ?? []
          if (!scope.includes('*') && !scope.includes(channel)) {
            throw new Error(`通道 "${channel}" 未在 manifest.ipc 声明`)
          }
          this.handlers.set(`plugin:${manifest.id}:${channel}`, handler)
        },
        broadcast: (event, payload) => {
          this.broadcast(manifest.id, event, payload)
        },
      },
      storage: {
        rootDir: record_.rootDir,
        resourcesDir: path.join(record_.rootDir, 'resources'),
        dataDir: this.getPluginDataDir(manifest.id),
        openSqlite: (name?: string) => this.openPluginDatabase(manifest.id, name || 'index') as unknown as PluginDatabase,
        get: async <T,>(key: string, defaultValue?: T) => {
          const row = this.getKvDb(manifest.id).prepare('SELECT value FROM plugin_kv WHERE key = ?').get(key) as { value: string } | undefined
          if (!row) return defaultValue
          try { return JSON.parse(row.value) as T } catch { return defaultValue }
        },
        set: async (key: string, value: unknown) => {
          this.getKvDb(manifest.id)
            .prepare('INSERT INTO plugin_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
            .run(key, JSON.stringify(value))
        },
        delete: async (key: string) => {
          this.getKvDb(manifest.id).prepare('DELETE FROM plugin_kv WHERE key = ?').run(key)
        },
        keys: async () => {
          return (this.getKvDb(manifest.id).prepare('SELECT key FROM plugin_kv').all() as { key: string }[]).map(r => r.key)
        },
      },
      settings: {
        getAll: () => this.resolvePluginSettings(record_),
        get: <T,>(key: string) => this.resolvePluginSettings(record_)[key] as T | undefined,
        onChanged: (callback) => {
          let listeners = this.pluginSettingsListeners.get(manifest.id)
          if (!listeners) {
            listeners = new Set()
            this.pluginSettingsListeners.set(manifest.id, listeners)
          }
          listeners.add(callback)
          return () => {
            const current = this.pluginSettingsListeners.get(manifest.id)
            current?.delete(callback)
            if (current && current.size === 0) this.pluginSettingsListeners.delete(manifest.id)
          }
        },
      },
      services,
      webview: {
        allowOrigins: (hosts) => {
          const check = canRegisterWebviewOrigins(manifest.capabilities)
          if (!check.ok) throw new Error(check.reason)
          if (!Array.isArray(hosts)) throw new Error('allowOrigins 参数必须是主机名数组')
          const next = new Set<string>()
          for (const raw of hosts) {
            const host = normalizeWebviewHost(raw)
            if (!host) throw new Error(`非法的内嵌站点主机名: ${String(raw)}`)
            next.add(host)
          }
          this.runtimeWebviewOrigins.set(manifest.id, next)
        },
      },
      contributions: {
        registerAgentTools: (tools) => {
          for (const tool of tools) {
            const dup = this.findToolOwner(tool.id)
            if (dup) throw new Error(`工具 id "${tool.id}" 已被插件 ${dup} 注册`)
          }
          contributions.agentTools.push(...tools)
        },
        registerAgentMiddleware: (middlewares) => {
          if (!this.hasSystemFeature(record_, 'agentMiddleware')) {
            throw new Error('未声明 agentMiddleware 能力')
          }
          contributions.agentMiddlewares.push(...middlewares)
        },
        registerMcpTools: (tools) => { contributions.mcpTools.push(...tools) },
        registerFileAssociations: (assocs) => {
          for (const a of assocs) contributions.fileAssociations.set(a.extension.toLowerCase(), manifest.id)
        },
        registerGlobalShortcuts: (shortcuts) => {
          if (!this.hasSystemFeature(record_, 'globalShortcuts')) {
            throw new Error('未声明 globalShortcuts 能力')
          }
          if (!this.registeredShortcuts.has(manifest.id)) this.registeredShortcuts.set(manifest.id, new Set())
          for (const s of shortcuts) {
            const accelerator = s.accelerator
            const ok = globalShortcut.register(accelerator, () => Promise.resolve(s.handler()).catch(e => pluginLogger.error('快捷键执行失败:', e)))
            if (!ok) {
              pluginLogger.warn(`全局快捷键注册失败（可能已被占用）: ${accelerator}`)
              continue
            }
            this.registeredShortcuts.get(manifest.id)!.add(accelerator)
          }
        },
        registerMessageActions: (actions) => {
          for (const action of actions) {
            const channel = `message-action:${action.id}`
            this.handlers.set(`plugin:${manifest.id}:${channel}`, async (payload: any) => {
              try {
                const result: PluginMessageActionResult | undefined | void =
                  await action.handler({ content: payload?.content ?? '', messageId: payload?.messageId })
                return result || {}
              } catch (err: any) {
                return { error: err?.message || String(err) } as PluginMessageActionResult
              }
            })
          }
          this.messageActions.set(manifest.id, actions)
        },
        registerView: (view: PluginViewContribution) => {
          const check = canRegisterView(record_.manifest.capabilities, view.view)
          if (!check.ok) throw new Error(check.reason)
          this.viewContributions.set(`${manifest.id}:${view.view}`, view)
        },
        registerCommand: (command: PluginCommand) => {
          const channel = `command:${command.id}`
          this.handlers.set(`plugin:${manifest.id}:${channel}`, async (payload: any) => {
            try {
              return await command.handler(payload?.args)
            } catch (err: any) {
              return { error: err?.message || String(err) }
            }
          })
          this.commands.set(`${manifest.id}:${command.id}`, command)
        },
      },
    }
  }

  private findToolOwner(toolId: string): string | undefined {
    for (const [id, c] of this.contributions) {
      if (c.agentTools.some(t => (t as { id: string }).id === toolId)) return id
    }
    return undefined
  }

  // ====== IPC 通用桥 ======

  /** preload 通用调用桥入口：按 plugin:<id>:<channel> 路由到插件 handler */
  dispatch(pluginId: string, channel: string, payload: unknown): Promise<unknown> {
    const record = this.records.get(pluginId)
    if (!record || record.status !== 'active') {
      return Promise.reject(new Error(`插件不可用: ${pluginId}`))
    }
    const handler = this.handlers.get(`plugin:${pluginId}:${channel}`)
    if (!handler) return Promise.reject(new Error(`通道未注册: plugin:${pluginId}:${channel}`))
    // 用 Promise.resolve().then 包裹，handler 同步抛错也统一转为 rejected promise
    return Promise.resolve().then(() => handler(payload))
  }

  /** 主进程 → 本插件所有渲染端推送事件 */
  broadcast(pluginId: string, event: string, payload?: unknown): void {
    const message: PluginEventPayload = { pluginId, event, payload }
    for (const win of this.targets) {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.PLUGIN_EVENT, message)
      }
    }
  }

  addTarget(win: BrowserWindow): void {
    this.targets.add(win)
    win.on('closed', () => this.targets.delete(win))
  }

  // ====== 渲染端信息 ======

  listPlugins(): PluginInfo[] {
    return Array.from(this.records.values()).map(r => ({
      id: r.manifest.id,
      name: this.localizedPluginText(r, 'name', r.manifest.name),
      version: r.manifest.version,
      description: r.manifest.description
        ? this.localizedPluginText(r, 'description', r.manifest.description)
        : undefined,
      author: r.manifest.author,
      source: r.source,
      enabled: r.enabled,
      status: r.status,
      statusMessage: r.statusMessage,
      dependencies: r.manifest.dependencies,
      nav: r.manifest.nav ? {
        label: r.manifest.nav.label,
        icon: r.manifest.nav.icon,
        order: r.manifest.nav.order ?? 100,
        detachable: r.manifest.nav.detachable ?? false,
      } : undefined,
      hasRenderer: !!r.manifest.renderer,
      hasSettings: (r.manifest.settings?.length ?? 0) > 0,
      hasSettingsView: canRegisterView(r.manifest.capabilities, 'settings.tab').ok,
    })).sort((a, b) => a.id.localeCompare(b.id))
  }

  /** 设置表单展示文案按插件 locale 解析（无界面插件不会注册渲染端 locale，必须在宿主侧解析） */
  private localizeSettingFields(record: PluginRecord, fields: PluginSettingField[]): PluginSettingField[] {
    return fields.map(field => ({
      ...field,
      label: this.translatePluginText(record, field.label),
      description: field.description ? this.translatePluginText(record, field.description) : undefined,
      placeholder: field.placeholder ? this.translatePluginText(record, field.placeholder) : undefined,
      options: field.options?.map(option => ({
        ...option,
        label: this.translatePluginText(record, option.label),
      })),
    }))
  }

  /** 读取插件设置（schema + 当前生效值），供宿主设置页渲染表单 */
  getPluginSettings(pluginId: string): PluginSettingsInfo {
    const record = this.records.get(pluginId)
    if (!record) throw new Error(`插件不存在: ${pluginId}`)
    return {
      fields: this.localizeSettingFields(record, record.manifest.settings ?? []),
      values: this.resolvePluginSettings(record),
    }
  }

  /** 保存插件设置（校验 + 落库 + 通知插件热应用），返回保存后的完整值 */
  setPluginSettings(pluginId: string, values: Record<string, unknown>): PluginSettingsInfo {
    const record = this.records.get(pluginId)
    if (!record) throw new Error(`插件不存在: ${pluginId}`)
    const fields = record.manifest.settings ?? []
    const next = applySettingUpdate(fields, this.resolvePluginSettings(record), values)
    DatabaseService.getInstance().getDb()
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(this.settingsStorageKey(pluginId), JSON.stringify(next))
    this.notifyPluginSettingsChanged(record, next)
    return { fields: this.localizeSettingFields(record, fields), values: next }
  }

  /** 渲染端动态加载所需的插件信息（仅激活成功且有渲染端入口） */
  getRendererPlugins(): PluginRendererInfo[] {
    const result: PluginRendererInfo[] = []
    for (const r of this.records.values()) {
      if (r.status !== 'active' || !r.manifest.renderer) continue
      const locales: Record<string, Record<string, unknown>> = {}
      const localeDir = path.join(r.rootDir, r.manifest.locale ?? 'locale')
      try {
        for (const file of fs.readdirSync(localeDir)) {
          const m = /^([\w-]+)\.json$/.exec(file)
          if (!m) continue
          try { locales[m[1]] = JSON.parse(fs.readFileSync(path.join(localeDir, file), 'utf-8')) } catch { /* 忽略坏文件 */ }
        }
      } catch { /* 无 locale 目录 */ }
      result.push({
        id: r.manifest.id,
        name: r.manifest.name,
        version: r.manifest.version,
        rev: r.rev,
        entry: r.manifest.renderer,
        nav: r.manifest.nav ? {
          label: r.manifest.nav.label,
          icon: r.manifest.nav.icon,
          order: r.manifest.nav.order ?? 100,
          detachable: r.manifest.nav.detachable ?? false,
        } : undefined,
        locales,
      })
    }
    return result
  }

  // ====== 管理操作 ======

  setEnabled(pluginId: string, enabled: boolean): void {
    const record = this.records.get(pluginId)
    if (!record) throw new Error(`插件不存在: ${pluginId}`)
    const disabled = this.readDisabledList()
    if (enabled) disabled.delete(pluginId)
    else disabled.add(pluginId)
    this.writeDisabledList(disabled)
    record.enabled = enabled
    if (!enabled) {
      // 禁用：连带下线依赖它的已激活插件，再单插件下线（不触碰其他插件）
      for (const depId of this.collectDependents(pluginId)) {
        const dep = this.records.get(depId)
        if (dep?.status === 'active') {
          this.deactivateRecord(dep)
          dep.status = 'invalid'
          dep.statusMessage = `依赖插件 ${pluginId} 已禁用`
          dep.enabled = false
        }
      }
      if (record.status === 'active') {
        this.deactivateRecord(record)
      }
      if (record.status !== 'invalid') {
        record.status = 'disabled'
        record.statusMessage = undefined
      }
      logger.info(`插件已禁用: ${pluginId}（即时生效）`)
    } else {
      // 已激活插件重复启用：直接返回，避免二次 activate（重复注册 handler/定时任务/订阅）
      if (record.status === 'active') {
        logger.info(`插件已处于启用状态: ${pluginId}`)
        return
      }
      // 启用：重置被连带禁用的"依赖问题"（dependents 下线时标记），重新校验并即时拓扑激活
      if (record.status === 'invalid' && !record.statusMessage?.startsWith('依赖插件')) {
        // 静态校验失败（manifest/engine/capabilities 非法）不随启用绕过
        logger.warn(`插件启用被拒绝（静态校验失败）: ${pluginId} — ${record.statusMessage}`)
        this.afterPluginChanged()
        return
      }
      record.enabled = true
      record.status = 'error'
      record.statusMessage = undefined
      const reason = this.checkDependencies(record)
      if (reason) {
        record.status = 'invalid'
        record.statusMessage = reason
        logger.warn(`插件启用被拒绝: ${pluginId} — ${reason}`)
        this.afterPluginChanged()
        return
      }
      const r = this.activateSingle(pluginId)
      if (!r.ok && !record.statusMessage) {
        record.statusMessage = r.reason
      }
      logger.info(`插件已启用: ${pluginId}（即时生效）`)
    }
    this.afterPluginChanged()
  }

  deletePlugin(pluginId: string): void {
    const record = this.records.get(pluginId)
    if (!record) throw new Error(`插件不存在: ${pluginId}`)
    // 删除时物理清理插件技能（连同员工分配关联）
    this.removePluginSkills(pluginId)
    // 连带下线依赖它的已激活插件
    for (const depId of this.collectDependents(pluginId)) {
      const dep = this.records.get(depId)
      if (dep?.status === 'active') {
        this.deactivateRecord(dep)
        dep.status = 'invalid'
        dep.statusMessage = `依赖插件 ${pluginId} 已删除`
        dep.enabled = false
      }
    }
    // 单插件完整下线（贡献点/handler/事件/窗口等按插件清理）
    if (record.status === 'active') this.deactivateRecord(record)
    fs.rmSync(record.rootDir, { recursive: true, force: true })
    this.records.delete(pluginId)
    // 删除时卸载插件员工
    const { default: EmployeeRegistryService } = require('../employee-registry.service') as typeof import('../employee-registry.service')
    EmployeeRegistryService.getInstance().unregisterPluginEmployees(pluginId)
    logger.info(`插件已删除: ${pluginId}（即时生效）`)
    this.afterPluginChanged()
  }

  // ====== 插件包导入 ======

  /** 从 zip 包解压到目标目录；防空路径穿越、拒绝自带原生模块 */
  private extractPluginZip(zip: AdmZip, destDir: string): void {
    fs.mkdirSync(destDir, { recursive: true })
    const root = path.resolve(destDir)
    for (const entry of zip.getEntries()) {
      if (entry.isDirectory) continue
      const entryName = entry.entryName.replace(/\\/g, '/')
      if (/\.node$/i.test(entryName)) throw new Error('插件禁止自带原生模块（.node），请改用宿主 native 服务租借')
      const target = path.resolve(destDir, entryName)
      if (target !== root && !target.startsWith(root + path.sep)) {
        throw new Error(`非法路径: ${entryName}`)
      }
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, entry.getData())
    }
  }

  /**
   * 导入插件包（支持多选）：选文件 → 预扫描已安装冲突 → 逐个校验/解压到 userData/plugins/<id>。
   * 已安装相同 id 插件且未指定 overwrite 时返回 needsUpgradeConfirm（前端二次确认），
   * 确认后再以 overwrite=true 批量重装（复用上次多选路径，不再弹选择框）。
   */
  async importPlugin(overwrite?: boolean): Promise<PluginImportResult> {
    let zipPaths = overwrite ? this.pendingImportZips : []
    if (zipPaths.length === 0) {
      const res = await dialog.showOpenDialog({
        title: '导入 WorkAvatar 插件',
        defaultPath: resolveDialogDefaultPath(),
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'WorkAvatar 插件包', extensions: [PLUGIN_PACKAGE_EXT] }],
      })
      if (res.canceled || res.filePaths.length === 0) return { ok: false, message: 'cancelled' }
      rememberDialogPath(res.filePaths[0])
      zipPaths = res.filePaths
      this.pendingImportZips = zipPaths
    }

    // 预扫描：存在已安装冲突时先整体返回 needsUpgradeConfirm（不先导入部分文件），确认后再批量覆盖
    if (!overwrite) {
      const conflicts: Array<{ id: string; version: string }> = []
      for (const zipPath of zipPaths) {
        const manifest = this.readZipManifest(zipPath)
        if (!manifest) continue
        if (fs.existsSync(path.join(this.getUserDir(), manifest.id))) {
          conflicts.push({ id: manifest.id, version: manifest.version })
        }
      }
      if (conflicts.length > 0) {
        const first = conflicts[0]
        const destDir = path.join(this.getUserDir(), first.id)
        const existing = this.records.get(first.id)
        return {
          ok: false,
          needsUpgradeConfirm: {
            existingVersion: existing?.manifest.version ?? this.readLocalManifestVersion(destDir),
            newVersion: first.version,
            count: conflicts.length,
          },
        }
      }
    }

    // 逐个导入（冲突已在预扫描阶段确认，此处全部按覆盖处理），聚合成功/失败结果
    const errors: string[] = []
    let okCount = 0
    let lastId = ''
    let lastVersion = ''
    for (const zipPath of zipPaths) {
      const r = await this.importPluginFromPath(zipPath, true)
      if (r.ok) {
        okCount++
        if (r.id) lastId = r.id
        if (r.version) lastVersion = r.version
      } else if (r.message && r.message !== 'cancelled') {
        errors.push(`${path.basename(zipPath)}: ${r.message}`)
      }
    }
    this.pendingImportZips = []
    if (errors.length > 0) {
      return {
        ok: false,
        count: okCount,
        message:
          okCount > 0
            ? `${okCount} 个插件导入成功，${errors.length} 个失败：${errors.join('；')}`
            : `插件导入失败：${errors.join('；')}`,
      }
    }
    return { ok: true, count: okCount, id: lastId, version: lastVersion }
  }

  /** 读取 zip 包内 manifest 的关键字段（预扫描冲突用；非法包返回 null） */
  private readZipManifest(zipPath: string): { id: string; version: string } | null {
    try {
      const zip = new AdmZip(zipPath)
      const manifestEntry = zip.getEntries().find(e =>
        e.entryName.replace(/\\/g, '/').toLowerCase() === 'manifest.json'
      )
      if (!manifestEntry) return null
      const manifest = JSON.parse(manifestEntry.getData().toString('utf-8'))
      if (!manifest.id || !manifest.version) return null
      return { id: manifest.id, version: manifest.version }
    } catch {
      return null
    }
  }

  /** 从指定路径导入插件包（系统"打开方式"直接加载 / 应用内导入复用） */
  async importPluginFromPath(zipPath: string, overwrite?: boolean): Promise<PluginImportResult> {
    let zip: AdmZip
    try {
      zip = new AdmZip(zipPath)
    } catch (err: any) {
      this.pendingImportZips = []
      return { ok: false, message: `无法读取插件包: ${err?.message || err}` }
    }

    const manifestEntry = zip.getEntries().find(e =>
      e.entryName.replace(/\\/g, '/').toLowerCase() === 'manifest.json'
    )
    if (!manifestEntry) {
      this.pendingImportZips = []
      return { ok: false, message: '插件包缺少 manifest.json' }
    }
    let manifest: PluginManifest
    try {
      manifest = JSON.parse(manifestEntry.getData().toString('utf-8'))
    } catch {
      this.pendingImportZips = []
      return { ok: false, message: 'manifest.json 解析失败' }
    }
    if (!manifest.id || !manifest.main || !manifest.version) {
      this.pendingImportZips = []
      return { ok: false, message: 'manifest 缺少 id/main/version 字段' }
    }

    const existing = this.records.get(manifest.id)
    const destDir = path.join(this.getUserDir(), manifest.id)
    // 已安装且未显式覆盖 → 引导二次确认（升级/重装）
    if (fs.existsSync(destDir) && !overwrite) {
      return {
        ok: false,
        needsUpgradeConfirm: {
          existingVersion: existing?.manifest.version ?? this.readLocalManifestVersion(destDir),
          newVersion: manifest.version,
        },
      }
    }

    // 覆盖升级已激活插件：先完整下线旧贡献（贡献点/handler/事件/员工/技能等），
    // 再执行 rmSync+解压，避免旧实例 deactivate/文件句柄与替换中的新包目录互相干扰
    if (existing?.status === 'active') {
      this.deactivateRecord(existing)
    }

    try {
      if (fs.existsSync(destDir)) fs.rmSync(destDir, { recursive: true, force: true })
      this.extractPluginZip(zip, destDir)
      const mainEntry = path.join(destDir, manifest.main)
      if (!fs.existsSync(mainEntry)) {
        throw new Error(`解压后主进程入口不存在: ${manifest.main}`)
      }
    } catch (err: any) {
      this.pendingImportZips = []
      return { ok: false, message: `导入失败: ${err?.message || err}` }
    }

    // 纳入记录（若此前是 invalid 状态也一并重建），导入成功即增量激活，无需重启
    this.records.delete(manifest.id)
    const disabled = this.readDisabledList()
    this.scanPluginInto(this.records, destDir, disabled)
    const installed = this.records.get(manifest.id)
    // 用户手动导入一律视为一次新安装：rev 追加导入序号，保证同版本重装也刷新渲染端（ESM 按 URL 缓存）
    if (installed) installed.rev = `${installed.rev}#${++this.importSeq}`
    if (installed && installed.enabled) {
      const depsReason = this.checkDependencies(installed)
      if (!depsReason) {
        this.activateSingle(manifest.id)
      } else {
        installed.status = 'invalid'
        installed.statusMessage = depsReason
      }
    }
    logger.info(`插件已导入: ${manifest.id} v${manifest.version}`)
    this.afterPluginChanged()
    return { ok: true, id: manifest.id, version: manifest.version }
  }

  /** 读取已安装插件目录下的版本（manifest 不在内存记录时的兜底） */
  private readLocalManifestVersion(dir: string): string | undefined {
    try {
      const raw = fs.readFileSync(path.join(dir, 'manifest.json'), 'utf-8')
      return JSON.parse(raw)?.version
    } catch {
      return undefined
    }
  }

  openUserPluginsDir(): void {
    fs.mkdirSync(this.getUserDir(), { recursive: true })
    shell.openPath(this.getUserDir())
  }

  // ====== 查询接口（宿主内部使用） ======

  getPluginNavItem(id: string): PluginNavItemInfo | undefined {
    const r = this.records.get(id)
    if (!r?.manifest.nav || r.status !== 'active') return undefined
    return {
      label: r.manifest.nav.label,
      icon: r.manifest.nav.icon,
      order: r.manifest.nav.order ?? 100,
      detachable: r.manifest.nav.detachable ?? false,
    }
  }

  getPluginName(id: string): string | undefined {
    const r = this.records.get(id)
    return r?.manifest.name
  }

  /** tab 分离窗口用：内核 tab 或插件的 detachable 均可分离 */
  isDetachable(tabKey: string): boolean {
    return this.getPluginNavItem(tabKey)?.detachable === true
  }

  /**
   * 汇总所有「已启用」插件声明的内嵌网页站点白名单。
   * 主窗口 `<webview>` 守卫（will-attach-webview）据此判定 src 是否放行。
   */
  getAllowedWebviewOrigins(): string[] {
    const out = new Set<string>()
    for (const record of this.records.values()) {
      if (!record.enabled || record.status === 'invalid') continue
      for (const origin of getWebviewOrigins(record.manifest.capabilities)) out.add(origin)
    }
    // 插件运行时追加的自定义站点域名（仅精确主机名；下线时已清理）
    for (const hosts of this.runtimeWebviewOrigins.values()) {
      for (const host of hosts) out.add(host)
    }
    return Array.from(out)
  }

  /** 判断某个 `<webview>` 的 src 是否被许可（仅 https，且命中已启用插件的白名单） */
  isWebviewUrlAllowed(rawUrl: string): boolean {
    let parsed: URL
    try {
      parsed = new URL(rawUrl)
    } catch {
      return false
    }
    if (parsed.protocol !== 'https:') return false
    return this.getAllowedWebviewOrigins().some(o => matchWebviewOrigin(o, parsed.hostname))
  }

  getAgentTools(): unknown[] {
    const tools: unknown[] = []
    for (const c of this.contributions.values()) tools.push(...c.agentTools)
    return tools
  }

  /** 全部插件注册并已适配为宿主格式的数字员工工具中间件（供新建 agent 时挂载；仅激活成功插件） */
  getAgentToolMiddlewares(): ToolMiddleware[] {
    const middlewares: ToolMiddleware[] = []
    for (const [pluginId, c] of this.contributions) {
      const record = this.records.get(pluginId)
      if (!record || record.status !== 'active') continue
      for (const m of c.agentMiddlewares) middlewares.push(toToolMiddleware(m, pluginId))
    }
    return middlewares
  }

  /** 按插件分组的 agent 工具（仅激活成功且贡献了工具的插件），供工具分类按插件聚合 */
  getPluginAgentToolGroups(): Array<{ pluginId: string; pluginName: string; tools: unknown[] }> {
    const result: Array<{ pluginId: string; pluginName: string; tools: unknown[] }> = []
    for (const [pluginId, c] of this.contributions) {
      const record = this.records.get(pluginId)
      if (!record || record.status !== 'active') continue
      if (c.agentTools.length === 0) continue
      result.push({ pluginId, pluginName: record.manifest.name, tools: c.agentTools })
    }
    return result
  }

  /** 插件贡献的对话消息快捷操作清单（仅激活成功插件，供前端渲染按钮） */
  getMessageActions(): Array<{ pluginId: string; id: string; title: string; icon?: string; target?: string }> {
    const result: Array<{ pluginId: string; id: string; title: string; icon?: string; target?: string }> = []
    for (const [pluginId, actions] of this.messageActions) {
      const record = this.records.get(pluginId)
      if (!record || record.status !== 'active') continue
      for (const a of actions) {
        result.push({ pluginId, id: a.id, title: a.title, icon: a.icon, target: a.target })
      }
    }
    return result
  }

  getFileAssociationOwner(extension: string): string | undefined {
    const ext = extension.toLowerCase()
    for (const [id, c] of this.contributions) {
      if (c.fileAssociations.has(ext)) return id
    }
    return undefined
  }

  /** 内核广播事件给所有订阅插件（ctx.services.events.subscribe） */
  notifyKernelEvent(event: string, payload: unknown): void {
    const set = this.kernelEventListeners.get(event)
    if (!set) return
    for (const callback of set) {
      try { callback(payload) } catch (err: any) {
        logger.warn(`插件内核事件 ${event} 回调失败:`, err?.message || err)
      }
    }
  }

  /** 内核删除 conversation 时通知所有订阅插件（v2 事件名 conversation:deleted） */
  notifyConversationDeleted(conversationId: string): void {
    this.notifyKernelEvent('conversation:deleted', conversationId)
  }

  /**
   * 数字员工运行时事件桥：把 agent 事件广播给订阅 'agent:event' 的插件。
   * data 透传 agent 原始事件数据；无订阅者时 notifyKernelEvent 早退，零额外成本。
   */
  notifyAgentEvent(employeeId: string, conversationId: string | undefined, event: string, data: unknown): void {
    this.notifyKernelEvent('agent:event', { employeeId, conversationId, event, data })
  }

  /** 插件注册的 UI 视图注入清单（供渲染端查询渲染） */
  getViewContributions(): Array<{ pluginId: string; view: string; component: unknown }> {
    const result: Array<{ pluginId: string; view: string; component: unknown }> = []
    for (const [key, v] of this.viewContributions) {
      const sep = key.indexOf(':')
      const pluginId = key.slice(0, sep)
      const record = this.records.get(pluginId)
      if (!record || record.status !== 'active') continue
      result.push({ pluginId, view: v.view, component: v.component })
    }
    return result
  }

  /** 插件注册的命令清单（供渲染端斜杠菜单/宿主调用） */
  getCommands(): Array<{ pluginId: string; id: string; title: string }> {
    const result: Array<{ pluginId: string; id: string; title: string }> = []
    for (const [key, c] of this.commands) {
      const sep = key.indexOf(':')
      const pluginId = key.slice(0, sep)
      const record = this.records.get(pluginId)
      if (!record || record.status !== 'active') continue
      result.push({ pluginId, id: c.id, title: c.title })
    }
    return result
  }

  /** 按文件扩展名解析应路由到的插件 id（无插件声明该扩展名时返回 undefined） */
  getPluginForFileExtension(extension: string): string | undefined {
    return this.getFileAssociationOwner(extension)
  }

  // ====== plugin:// 协议 ======

  /** plugin://<id>/<相对路径> → 插件目录内文件；越权路径 403，未启用插件 404 */
  servePluginFile(url: string): Response {
    const parsed = new URL(url)
    const id = parsed.hostname
    let rel: string
    try {
      rel = decodeURIComponent(parsed.pathname).replace(/^\/+/, '')
    } catch {
      return new Response('Bad Request', { status: 400 })
    }
    const record = this.records.get(id)
    if (!record || record.status !== 'active') {
      return new Response('Plugin not available', { status: 404 })
    }
    const root = path.resolve(record.rootDir)
    const target = path.resolve(root, rel)
    if (target !== root && !target.startsWith(root + path.sep)) {
      return new Response('Forbidden', { status: 403 })
    }
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      return new Response('File not found', { status: 404 })
    }
    const ext = path.extname(target).slice(1).toLowerCase()
    const mime = PLUGIN_MIME[ext] ?? 'application/octet-stream'
    // no-store：禁止 Chromium 缓存插件文件，否则插件升级/重装后渲染端仍加载旧版本
    return new Response(fs.readFileSync(target), {
      headers: { 'Content-Type': mime, 'Cache-Control': 'no-store' },
    })
  }

  // ====== 退出清理 ======

  shutdown(): void {
    for (const accelerators of this.registeredShortcuts.values()) {
      for (const accelerator of accelerators) {
        try { globalShortcut.unregister(accelerator) } catch { /* ignore */ }
      }
    }
    this.registeredShortcuts.clear()
    this.busResponders.clear()
    // 清理插件注册的定时任务
    for (const [, dispose] of this.schedulerJobs) {
      try { dispose() } catch { /* ignore */ }
    }
    this.schedulerJobs.clear()
    // 关闭跨插件共享库
    if (this.sharedDb) {
      try { this.sharedDb.close() } catch { /* ignore */ }
      this.sharedDb = null
    }
    // 关闭全部插件 KV 专用连接（deactivateRecord 只处理下线插件，此处兜底全量关闭）
    this.closeAllKvDbs()
    // 清理插件创建的窗口
    for (const wins of this.pluginWindows.values()) {
      for (const win of wins) {
        if (!win.isDestroyed()) try { win.destroy() } catch { /* ignore */ }
      }
    }
    this.pluginWindows.clear()
    for (const record of this.records.values()) {
      if (record.status === 'active' && record.module?.deactivate) {
        try { record.module.deactivate() } catch (err) {
          logger.warn(`插件 deactivate 失败: ${record.manifest.id}`, err)
        }
      }
    }
  }
}

const PLUGIN_MIME: Record<string, string> = {
  js: 'text/javascript',
  mjs: 'text/javascript',
  cjs: 'text/javascript',
  css: 'text/css',
  json: 'application/json',
  html: 'text/html',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  wasm: 'application/wasm',
  onnx: 'application/octet-stream',
  txt: 'text/plain',
  md: 'text/markdown',
}

export default PluginHostService
