import { AsyncLocalStorage } from 'async_hooks'
import { ipcMain } from 'electron'
import { IPC_CHANNELS } from '../../shared/ipc-channels'
import { generateId } from './common-utils'
import mainUiI18n from './ui-i18n.service'
import type { ThinkingLevel, DiffDisclosure } from '../../shared/types'

/** 用户交互默认超时（5 分钟），工具层 timeoutMs 需大于此值以保证内层先触发 */
export const INTERACTION_TIMEOUT_MS = 300000

export interface InteractionOption {
  label: string
  value: string
  description?: string
  danger?: boolean
}

export interface InteractionRequest {
  id: string
  type: 'confirm' | 'select' | 'input'
  title: string
  message: string
  options?: InteractionOption[]
  defaultValue?: string
  placeholder?: string
  required?: boolean
  danger?: boolean
  timeout?: number
  source?: string
  /** 目录级授权范围：前端据此展示"始终允许此文件夹"按钮，授权结果由 FilePermissionService 缓存 */
  dirScope?: string
  /** 文件改动预览（unified diff）：渲染端按行前缀着色展示 */
  diff?: DiffDisclosure
  /**
   * 强制确认：不可逆操作（删除）与敏感文件路径的确认。
   * 渲染端据此隐藏"始终允许 / 始终允许此文件夹 / 本轮任务不再提醒"，且不消费 allowAlways 缓存。
   */
  forced?: boolean
  /** 模型主动申请本轮任务完整访问：渲染端确认后同时开启任务级高权限并回传 taskHighPermission */
  taskFullAccess?: boolean
  /** 发起请求的会话 id：前端据此把"本轮任务不再提醒"的高权限状态标记到对应会话 */
  conversationId?: string
  /** 小秘书转交请求时面板原本是否未打开（由主进程判定，避免渲染端可见性事件时序误判） */
  panelAutoOpened?: boolean
}

export interface InteractionResponse {
  id: string
  confirmed?: boolean
  selectedValue?: string
  inputValue?: string
  cancelled: boolean
  allowAlways?: boolean
  /** 用户选择"始终允许此文件夹"：授权 dirScope 目录子树，缓存由 FilePermissionService 管理 */
  allowAlwaysDir?: boolean
  /**
   * 用户选择"本轮任务不再提醒"：为当前会话开启高权限模式（等同 high_permission，但按会话持久），
   * 本轮任务后续所有文件读写/删除（含 shell、javascript 沙箱）不再弹窗确认。
   */
  taskHighPermission?: boolean
  /** 超时触发（非用户主动取消） */
  timedOut?: boolean
}

/** 渲染端开关本轮任务高权限模式的入参（conversationId 优先，无 DB 会话时降级 sessionId） */
export interface SetTaskHighPermissionParams {
  conversationId?: string
  sessionId?: string
  enabled: boolean
}

interface PendingRequest {
  resolve: (response: InteractionResponse) => void
  timer?: NodeJS.Timeout
  source?: string
  /** allowAlways 授权的缓存 key，优先为 conversationId，降级为 sessionId */
  allowKey?: string
}

interface SessionInfo {
  webContents: Electron.WebContents
  pendingRequests: Map<string, PendingRequest>
}

export interface SessionContext {
  sessionId: string
  employeeId: string
  conversationId?: string
  highPermission?: boolean
  /** 任务工作区目录（通用对话等无 DB 会话记录时直接注入，供文件/shell 工具作为沙箱边界） */
  workspacePath?: string
  /** 委托链深度（0=顶层会话），上限 2（主任务→子任务→子子任务） */
  delegationDepth?: number
  /** 委托链已参与的员工 id 列表，防环 */
  delegationChain?: string[]
  /** 主管会话 id，用于子员工事件回传前端 */
  parentSessionId?: string
  /**
   * 根会话（顶层任务）session id：委托逐级透传，子会话再派发时仍以它作为事件路由键，
   * 使任意层级的子任务进度都能落到渲染端已注册的会话上（否则嵌套层级事件被丢弃）。
   */
  rootSessionId?: string
  /** 本次委托 id，前端按此路由子员工事件到对应 delegation segment */
  delegationId?: string
  /** 主管会话的 AbortSignal，delegate 工具读取后传给子员工 chatStream 实现 abort 传播 */
  abortSignal?: AbortSignal
  /** 主管会话的思考模式设置，委托时传给子员工保持一致 */
  enableThinking?: ThinkingLevel
}

export const interactionContext = new AsyncLocalStorage<SessionContext>()

class UnifiedInteractionService {
  private static instance: UnifiedInteractionService
  private sessions: Map<string, SessionInfo> = new Map()
  /**
   * allowAlways 授权缓存，key 为 conversationId（优先）或 sessionId（降级）。
   * 生命周期：与 conversation 一致，conversation 删除时需调用 clearAllowedSources 清理。
   * 作用：使"本次任务始终允许"覆盖整个会话的后续消息，而非仅当前一条消息。
   */
  private allowedSourcesByKey: Map<string, Set<string>> = new Map()
  /**
   * "本轮任务不再提醒"高权限模式登记，key 与 allowedSourcesByKey 一致（conversationId 优先，降级 sessionId）。
   * 生命周期同样与 conversation 一致，clearAllowedSources 时一并清理。
   * 作用：用户在区外文件确认弹窗中选择该选项后，本轮任务后续文件操作（含 shell 删除/写入、
   * javascript 沙箱）不再弹窗，等价于把 high_permission 从"单条消息"提升为"整个任务"。
   */
  private taskHighPermissionKeys: Set<string> = new Set()
  private ipcRegistered = false

  private constructor() {}

  static getInstance(): UnifiedInteractionService {
    if (!UnifiedInteractionService.instance) {
      UnifiedInteractionService.instance = new UnifiedInteractionService()
    }
    return UnifiedInteractionService.instance
  }

  registerSession(sessionId: string, webContents: Electron.WebContents): void {
    this.sessions.set(sessionId, { webContents, pendingRequests: new Map() })
    this.ensureIpcRegistered()
  }

  unregisterSession(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (session) {
      for (const [requestId, pending] of session.pendingRequests) {
        if (pending.timer) clearTimeout(pending.timer)
        this.notifyRendererDismiss(session, requestId)
        this.withdrawSecretaryNotice(requestId)
        pending.resolve({ id: requestId, cancelled: true })
      }
      this.sessions.delete(sessionId)
    }
  }

  async request(request: Omit<InteractionRequest, 'id'>): Promise<InteractionResponse> {
    const ctx = interactionContext.getStore()
    if (!ctx) {
      return this.createDeniedResponse(request, 'No active session context')
    }

    const session = this.sessions.get(ctx.sessionId)
    if (!session || session.webContents.isDestroyed()) {
      return this.createDeniedResponse(request, 'Session not found or window closed')
    }

    // allowAlways 授权缓存 key：优先 conversationId（覆盖整个会话），降级 sessionId（仅当前消息流）
    const allowKey = ctx.conversationId || ctx.sessionId

    if (!request.forced && request.source && this.isSourceAllowed(allowKey, request.source)) {
      return {
        id: '',
        confirmed: true,
        cancelled: false,
        allowAlways: true,
      }
    }

    const id = generateId()
    // conversationId 随请求下发渲染端：用于把"本轮任务不再提醒"状态标记到对应会话（高权限开关同步显示）
    const fullRequest: InteractionRequest = { ...request, id, conversationId: ctx.conversationId || request.conversationId }
    const timeout = request.timeout || INTERACTION_TIMEOUT_MS

    // 主窗口未激活时，通过系统通知告知用户有数字员工询问
    // 避免用户错过权限请求；点击通知会聚焦主窗口显示交互弹窗
    this.maybeNotifyInactiveWindow(request, session.webContents, id)

    return new Promise<InteractionResponse>((resolve) => {
      const timer = setTimeout(() => {
        session.pendingRequests.delete(id)
        this.notifyRendererDismiss(session, id)
        this.withdrawSecretaryNotice(id)
        resolve({ id, cancelled: true, timedOut: true })
      }, timeout)

      session.pendingRequests.set(id, { resolve, timer, source: request.source, allowKey })

      try {
        session.webContents.send(IPC_CHANNELS.INTERACTION_REQUEST, fullRequest)
        this.maybeRelayToSecretary(fullRequest, session.webContents)
      } catch {
        clearTimeout(timer)
        session.pendingRequests.delete(id)
        this.withdrawSecretaryNotice(id)
        resolve({ id, cancelled: true })
      }
    })
  }

  /**
   * 请求在主进程侧已失效（超时/会话结束）时通知渲染端关闭弹窗，
   * 避免用户面对一个已经无响应目标的弹窗。
   */
  private notifyRendererDismiss(session: SessionInfo, requestId: string): void {
    try {
      if (session.webContents.isDestroyed()) return
      session.webContents.send(IPC_CHANNELS.INTERACTION_DISMISS, { id: requestId })
    } catch { /* 窗口已销毁时忽略 */ }
  }

  /**
   * 主窗口未激活时，发送系统通知告知用户有数字员工询问。
   * 复用 NotificationService 的主窗口失焦检测与通知点击聚焦逻辑。
   * 通知 body 截断到 200 字符，避免过长。
   * 小秘书面板窗发起的请求不发通知：面板会自动弹出并把挂件切到等待态，本身已经是提醒。
   * clickId 携带交互请求 id：用户在主窗口处理完该请求后，据此撤回小秘书里的同一条提醒。
   */
  private maybeNotifyInactiveWindow(
    request: Omit<InteractionRequest, 'id'>,
    sender: Electron.WebContents,
    requestId: string,
  ): void {
    try {
      const secretaryWindow = require('./secretary-window.service').default
      const secretary = secretaryWindow.getInstance()
      if (secretary.isPanelWebContents(sender)) return
      // 该任务正由主窗口展示：确认框已在主窗口可见，小秘书不再重复提醒
      if (secretary.isConversationOpenInMain(request.conversationId)) return
      const notificationService = require('./notification.service').default.getInstance()
      if (!notificationService.isMainWindowInactive()) return
      const title = request.title || mainUiI18n.t('askUserNotifyTitle')
      const body = (request.message || '').slice(0, 200)
      notificationService.notify({
        title,
        body,
        clickTarget: 'ask_user',
        clickId: requestId,
        source: 'ask_user',
      })
    } catch { /* 通知失败不影响主流程 */ }
  }

  /**
   * 主窗口不在前台时，把交互请求同步转给面板窗直接弹确认框：
   * 用户可以就地完成授权 / 选择，不必先把主窗口叫出来。
   * 该任务已在主窗口打开时跳过：主窗口里的确认框本身就是用户要处理的那一个。
   */
  private maybeRelayToSecretary(request: InteractionRequest, sender: Electron.WebContents): void {
    try {
      const secretaryWindow = require('./secretary-window.service').default
      const secretary = secretaryWindow.getInstance()
      if (!secretary.isEnabled() || secretary.isPanelWebContents(sender)) return
      if (secretary.isConversationOpenInMain(request.conversationId)) return
      const notificationService = require('./notification.service').default.getInstance()
      if (!notificationService.isMainWindowInactive()) return
      secretary.relayInteraction(request)
    } catch { /* 小秘书未启用或模块不可用时忽略 */ }
  }

  /** 响应是否来自小秘书面板窗（面板可承接主窗口发起的交互） */
  private isSecretaryPanelSender(sender: Electron.WebContents): boolean {
    try {
      const secretaryWindow = require('./secretary-window.service').default
      return secretaryWindow.getInstance().isPanelWebContents(sender)
    } catch {
      return false
    }
  }

  /**
   * 交互请求已处理（用户响应 / 超时 / 会话结束）：撤回小秘书里对应的提醒。
   * 请求处理发生在主窗口时，小秘书不应再重复展示同一条待确认通知。
   */
  private withdrawSecretaryNotice(requestId: string): void {
    if (!requestId) return
    try {
      const secretaryWindow = require('./secretary-window.service').default
      secretaryWindow.getInstance().dismissInteractionNotice(requestId)
    } catch { /* 小秘书未启用或模块不可用时忽略 */ }
  }

  /**
   * 清理指定 conversation（或 sessionId）的 allowAlways 授权缓存与"本轮任务不再提醒"高权限登记。
   * 应在 conversation 删除时调用；文件授权缓存由 FilePermissionService.clearAuthorizations 同步清理。
   */
  clearAllowedSources(allowKey: string): void {
    this.allowedSourcesByKey.delete(allowKey)
    this.taskHighPermissionKeys.delete(allowKey)
  }

  /** 当前待处理交互请求总数（管家上下文 / 状态条使用） */
  getPendingCount(): number {
    let total = 0
    for (const session of this.sessions.values()) {
      total += session.pendingRequests.size
    }
    return total
  }

  /** 当前会话是否已开启"本轮任务不再提醒"高权限模式（不传 allowKey 时取当前交互上下文） */
  isTaskHighPermission(allowKey?: string): boolean {
    const key = allowKey || this.currentAllowKey()
    if (!key) return false
    return this.taskHighPermissionKeys.has(key)
  }

  /**
   * 开启/关闭指定会话的任务级高权限模式。
   * 开启来源：用户在安全确认弹窗选择"本轮任务不再提醒"（IPC 响应携带 taskHighPermission）；
   * 关闭来源：渲染端高权限开关（ChatInput）点击关闭。
   */
  setTaskHighPermission(allowKey: string, enabled: boolean): void {
    if (!allowKey) return
    if (enabled) {
      this.taskHighPermissionKeys.add(allowKey)
    } else {
      this.taskHighPermissionKeys.delete(allowKey)
    }
  }

  private currentAllowKey(): string | null {
    const ctx = interactionContext.getStore()
    if (!ctx) return null
    return ctx.conversationId || ctx.sessionId || null
  }

  private isSourceAllowed(allowKey: string, source: string): boolean {
    return this.allowedSourcesByKey.get(allowKey)?.has(source) || false
  }

  private allowSource(allowKey: string, source: string): void {
    let set = this.allowedSourcesByKey.get(allowKey)
    if (!set) {
      set = new Set()
      this.allowedSourcesByKey.set(allowKey, set)
    }
    set.add(source)
  }

  private createDeniedResponse(request: Omit<InteractionRequest, 'id'>, _reason: string): InteractionResponse {
    if (request.type === 'confirm') {
      return { id: '', confirmed: false, cancelled: false }
    }
    return { id: '', cancelled: true }
  }

  private ensureIpcRegistered(): void {
    if (this.ipcRegistered) return
    this.ipcRegistered = true

    ipcMain.handle(IPC_CHANNELS.INTERACTION_RESPONSE, (event, response: InteractionResponse) => {
      let owner: SessionInfo | null = null
      let pending: PendingRequest | undefined
      for (const [, session] of this.sessions) {
        if (session.webContents !== event.sender) continue
        pending = session.pendingRequests.get(response.id)
        if (pending) {
          owner = session
          break
        }
      }
      // 小秘书面板承接了主窗口发起的交互：允许面板窗回填同一条请求
      if (!pending && this.isSecretaryPanelSender(event.sender)) {
        for (const [, session] of this.sessions) {
          const hit = session.pendingRequests.get(response.id)
          if (hit) {
            pending = hit
            owner = session
            break
          }
        }
      }
      if (!pending || !owner) return { success: false, error: 'Request not found' }
      if (pending.timer) clearTimeout(pending.timer)
      owner.pendingRequests.delete(response.id)
      // 用户点击"本次任务始终允许"时，缓存授权到 conversation 级别
      if (response.allowAlways && pending.source && pending.allowKey) {
        this.allowSource(pending.allowKey, pending.source)
      }
      // 用户点击"本轮任务不再提醒"：开启任务级高权限模式，本轮任务后续文件操作不再弹窗
      if (response.taskHighPermission && pending.allowKey) {
        this.setTaskHighPermission(pending.allowKey, true)
      }
      // 面板窗回填时，原发起窗口需要关掉同一条弹窗
      if (owner.webContents !== event.sender) this.notifyRendererDismiss(owner, response.id)
      pending.resolve(response)
      // 用户已在窗口里处理完该请求：撤回小秘书里同一条待确认提醒
      this.withdrawSecretaryNotice(response.id)
      return { success: true }
    })

    // 渲染端开关任务级高权限模式：ChatInput 高权限按钮关闭该模式时调用（开启走确认弹窗响应）
    ipcMain.handle(IPC_CHANNELS.INTERACTION_SET_TASK_PERMISSION, (_event, params: SetTaskHighPermissionParams) => {
      const key = params?.conversationId || params?.sessionId
      if (!key) return { success: false, error: '缺少会话标识' }
      this.setTaskHighPermission(key, params.enabled === true)
      return { success: true }
    })
  }

  static getContext(): SessionContext | undefined {
    return interactionContext.getStore()
  }
}

export default UnifiedInteractionService
