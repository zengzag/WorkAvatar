import { BrowserWindow, Menu, app, globalShortcut, ipcMain, nativeTheme, screen } from 'electron'
import path from 'path'
import DatabaseService from './database.service'
import { createLogger } from './logger'
import mainUiI18n from './ui-i18n.service'
import PluginHostService from './plugin/plugin-host.service'
import { markPowerSaveIgnored } from './power-save.service'
import { IPC_CHANNELS } from '../../shared/ipc-channels'
import {
  DEFAULT_SECRETARY_SETTINGS,
  isSecretaryCharacterId,
  isSecretaryDockEdge,
  type SecretaryDockEdge,
  type SecretaryNotifyDismissPayload,
  type SecretaryNotifyPayload,
  type SecretaryRuntimeState,
  type SecretarySettings,
  type SecretarySide,
} from '../../shared/channels/secretary'
import {
  dockBodyInWindow,
  dockDistance,
  dockHitRectInWindow,
  dockWindowPosition,
  nearestDockEdge,
  panelPositionForDock,
} from '../../shared/secretary-dock'
import type { InteractionRequest } from './unified-interaction.service'

const logger = createLogger('Secretary')

/** settings 表中的持久化键 */
const SETTINGS_KEY = 'secretary_settings'
const POSITION_KEY = 'secretary_pet_position'
const PANEL_SIZE_KEY = 'secretary_panel_size'

/** 面板默认尺寸；用户可拖拽边缘调整（宽高一起存 settings secretary_panel_size） */
const DEFAULT_PANEL_WIDTH = 372
const MIN_PANEL_WIDTH = 300
const MAX_PANEL_WIDTH = 640
const DEFAULT_PANEL_HEIGHT = 420
const MIN_PANEL_HEIGHT = 320
const MAX_PANEL_HEIGHT = 900
/** 通知卡片弹窗的紧凑高度范围：按头部 + 卡片内容自适应，不再撑满整块面板 */
const DEFAULT_NOTICE_POPUP_HEIGHT = 156
const MIN_NOTICE_POPUP_HEIGHT = 96
const MAX_NOTICE_POPUP_HEIGHT = 360

/** 挂件窗口在挂件四周预留的透明区域：气泡与通知需要空间 */
const PET_PADDING_X = 140
const PET_PADDING_Y = 110
/** 气泡最大宽度（与 secretary.css 中 .pet-bubble 的 max-width 一致） */
const BUBBLE_MAX_WIDTH = 170
/** 挂件在窗口内距右下角的间距（必须与 secretary.css 中 .pet-anchor 的 right/bottom 一致） */
const PET_ANCHOR_GAP = 12
/** 挂件本体距屏幕边缘的留白 */
const EDGE_MARGIN = 12
/** 挂件边到屏幕边小于该距离才吸附，避免“一拖就贴边” */
const SNAP_DISTANCE = 48
/** 把挂件推进屏幕边缘（越过或贴边 4px 内）时进入贴边模式 */
const DOCK_ENTRY_DISTANCE = 4
/** 拖动贴边条时离当前边超过该距离即脱离贴边、还原挂件 */
const DOCK_RELEASE_DISTANCE = 40
/** 停用后延迟销毁窗口的时间：留给面板窗中止在跑的任务并落状态 */
const DISABLE_GRACE_MS = 400
/** 面板窗底色（跟随宿主主题）：透明改不透明后，show 前的底色必须与卡片一致，否则会闪色块 */
const PANEL_BG_DARK = '#141925'
const PANEL_BG_LIGHT = '#ffffff'
/** 宿主外观主题在 settings 表中的键 */
const APPEARANCE_THEME_KEY = 'appearance_theme'

const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, min), max)

/**
 * 小秘书浮窗服务：
 * - 挂件窗：透明置顶无任务栏，四态表情 + 气泡；透明区域点击穿透（forward 模式）
 * - 面板窗：贴挂件弹出，承载员工切换 / 任务清单 / 发任务 / 权限确认
 * - 两个窗口都加载宿主渲染端路由（/secretary/pet、/secretary/panel），复用主题、i18n 与全部 IPC
 */
class SecretaryWindowService {
  private static instance: SecretaryWindowService

  private mainWindow: BrowserWindow | null = null
  private petWin: BrowserWindow | null = null
  private panelWin: BrowserWindow | null = null
  private panelWidth = DEFAULT_PANEL_WIDTH
  private panelHeight = DEFAULT_PANEL_HEIGHT
  /** 通知卡片弹窗的临时高度；null 表示按用户设定的面板尺寸显示 */
  private panelPopupHeight: number | null = null
  /** 拖拽调整尺寸期间合并落盘，避免每帧写库 */
  private panelSizeTimer: NodeJS.Timeout | null = null
  private settings: SecretarySettings = { ...DEFAULT_SECRETARY_SETTINGS }
  private position: { x: number; y: number } | null = null
  private ipcReady = false
  private registeredHotkey: string | null = null
  /** 拖动起点：光标屏幕坐标 + 窗口坐标 */
  private dragOrigin: { cursorX: number; cursorY: number; winX: number; winY: number } | null = null
  /** 挂件靠屏幕哪一侧（决定窗口留白与气泡方向） */
  private side: SecretarySide = 'right'
  /** 贴边位置：null 为自由浮动的挂件 */
  private dockEdge: SecretaryDockEdge | null = null
  /** 贴边条是否展开为灵动岛（渲染端上报，决定透明区域命中范围） */
  private dockExpanded = false
  /** 本次拖动开始前是否已贴边：拖动结束据此决定回贴还是脱离 */
  private dragWasDocked: SecretaryDockEdge | null = null
  /** 挂件窗当前是否忽略鼠标（透明区域穿透） */
  private ignoreMouse = true
  private cursorTimer: NodeJS.Timeout | null = null
  /** 启用状态变化回调（主进程用它刷新托盘菜单文案） */
  private stateListener: (() => void) | null = null
  /** 渲染端是否已挂载完成：窗口加载完成 ≠ React 已注册 IPC 监听，必须等渲染端主动上报 */
  private petReady = false
  private panelReady = false
  /** 面板首帧是否已可显示（ready-to-show） */
  private panelReadyToShow = false
  /** 已请求显示面板但首帧还没就绪：ready-to-show 后再显示 */
  private panelRevealPending = false
  /** 面板首帧显示后是否聚焦：通知卡片自动弹出时只显示不抢键盘焦点 */
  private panelRevealFocus = true
  /** 面板未就绪期间积压的通知，面板上报 ready 后一次性补发 */
  private pendingNotices: SecretaryNotifyPayload[] = []
  /** 面板未就绪期间积压的交互请求（主窗口失焦时转由面板弹确认框） */
  private pendingInteractions: InteractionRequest[] = []
  /** 主窗口当前打开的任务会话：小秘书据此跳过该任务的进度提示与交互弹窗 */
  private mainActiveTaskId: string | null = null
  /** 上一次广播给面板的主窗口任务：可见性变化时去重 */
  private notifiedMainActiveTaskId: string | null = null

  static getInstance(): SecretaryWindowService {
    if (!SecretaryWindowService.instance) {
      SecretaryWindowService.instance = new SecretaryWindowService()
    }
    return SecretaryWindowService.instance
  }

  getSettings(): SecretarySettings {
    return { ...this.settings }
  }

  isPanelOpen(): boolean {
    return !!this.panelWin && !this.panelWin.isDestroyed() && this.panelWin.isVisible()
  }

  isEnabled(): boolean {
    return this.settings.enabled
  }

  /** 主窗口是否可见地打开着某个任务（隐藏 / 最小化都视为未打开） */
  private isMainWindowOpen(): boolean {
    const win = this.mainWindow
    if (!win || win.isDestroyed()) return false
    return win.isVisible() && !win.isMinimized()
  }

  /** 主窗口正在查看的任务会话；主窗口未打开或未定位到具体任务时为 null */
  getMainActiveTaskId(): string | null {
    return this.isMainWindowOpen() ? this.mainActiveTaskId : null
  }

  /** 该会话是否正由主窗口展示：是则小秘书不再重复提示其进度与交互 */
  isConversationOpenInMain(conversationId?: string): boolean {
    return !!conversationId && this.getMainActiveTaskId() === conversationId
  }

  private setMainActiveTask(conversationId: string | null): void {
    const next = conversationId || null
    if (next === this.mainActiveTaskId) return
    this.mainActiveTaskId = next
    this.notifyMainActiveTaskChanged()
  }

  private notifyMainActiveTaskChanged(): void {
    const id = this.getMainActiveTaskId()
    if (id === this.notifiedMainActiveTaskId) return
    this.notifiedMainActiveTaskId = id
    const panel = this.panelWin
    if (!panel || panel.isDestroyed()) return
    try {
      panel.webContents.send(IPC_CHANNELS.SECRETARY_MAIN_ACTIVE_TASK_CHANGED, id)
    } catch { /* 窗口正在销毁时忽略 */ }
  }

  /**
   * 通知交由小秘书承接：挂件弹气泡、面板记录通知条目。
   * 返回 true 表示已接管，调用方不再发系统通知/主窗口 antd 通知（避免重复提醒）。
   */
  deliverNotification(payload: Omit<SecretaryNotifyPayload, 'createdAt'>): boolean {
    if (!this.settings.enabled) return false
    // 面板未打开时直接弹一张带「知道了」的通知卡片：贴边模式同样自动弹出，避免只剩细条导致日程被错过；
    // 由面板以不抢键盘焦点的方式显示，不打断用户当前输入；ask_user 由交互请求本身弹确认框，不再叠通知卡片。
    const autoPopup = !this.isPanelOpen() && payload.clickTarget !== 'ask_user'
    const data: SecretaryNotifyPayload = { ...payload, createdAt: Date.now(), ...(autoPopup ? { autoPopup } : {}) }
    const pet = this.ensurePetWindow()
    // 面板窗可能从未打开过：隐藏创建，通知才能进列表
    const panel = this.ensurePanelWindow()
    if (this.petReady) this.sendTo(pet, data)
    if (this.panelReady) {
      this.sendTo(panel, data)
    } else {
      this.pendingNotices = [...this.pendingNotices, data].slice(-30)
    }
    if (autoPopup) {
      // 先以紧凑高度显示，渲染端测得卡片实际高度后再精确调整，避免先闪一块整面板
      this.panelPopupHeight = this.panelPopupHeight ?? DEFAULT_NOTICE_POPUP_HEIGHT
      this.showPanel(false)
    }
    return true
  }

  /** 面板当前生效尺寸：通知卡片弹窗时用紧凑高度，平时用用户设定的面板尺寸 */
  private panelLayoutSize(): { width: number; height: number } {
    if (this.panelPopupHeight != null) {
      return {
        width: Math.min(this.panelWidth, DEFAULT_PANEL_WIDTH),
        height: this.panelPopupHeight,
      }
    }
    return { width: this.panelWidth, height: this.panelHeight }
  }

  /** 渲染端按通知卡片内容上报弹窗高度；null 恢复用户设定的面板高度 */
  private setPanelPopupHeight(height: number | null): void {
    const next = height == null
      ? null
      : clamp(Math.round(height), MIN_NOTICE_POPUP_HEIGHT, MAX_NOTICE_POPUP_HEIGHT)
    if (next === this.panelPopupHeight) return
    this.panelPopupHeight = next
    if (this.isPanelOpen()) this.placePanel()
  }

  private sendTo(win: BrowserWindow | null, payload: SecretaryNotifyPayload): void {
    if (!win || win.isDestroyed()) return
    try {
      win.webContents.send(IPC_CHANNELS.SECRETARY_NOTIFY, payload)
    } catch { /* 窗口正在销毁时忽略 */ }
  }

  private sendDismissTo(win: BrowserWindow | null, payload: SecretaryNotifyDismissPayload): void {
    if (!win || win.isDestroyed()) return
    try {
      win.webContents.send(IPC_CHANNELS.SECRETARY_NOTIFY_DISMISS, payload)
    } catch { /* 窗口正在销毁时忽略 */ }
  }

  /**
   * 主窗口失焦时的用户交互（权限确认 / ask_user）转交面板窗直接弹确认框：
   * 用户无需先把主窗口叫出来，处理结果由面板窗回填。
   */
  relayInteraction(request: InteractionRequest): boolean {
    if (!this.settings.enabled) return false
    const panel = this.ensurePanelWindow()
    if (!panel) return false
    // 在 showPanel 之前判定面板原本是否打开：用户处理完自动弹出的确认框后要恢复隐藏
    const payload: InteractionRequest = { ...request, panelAutoOpened: !this.isPanelOpen() }
    if (this.panelReady) {
      try {
        panel.webContents.send(IPC_CHANNELS.INTERACTION_REQUEST, payload)
      } catch { /* 窗口正在销毁时忽略 */ }
    } else {
      this.pendingInteractions = [
        ...this.pendingInteractions.filter((item) => item.id !== payload.id),
        payload,
      ].slice(-10)
    }
    this.showPanel()
    return true
  }

  /** 交互请求已处理 / 已失效：关闭面板窗里的同一条确认框 */
  dismissPanelInteraction(requestId: string): void {
    if (!requestId) return
    this.pendingInteractions = this.pendingInteractions.filter((item) => item.id !== requestId)
    const panel = this.panelWin
    if (!panel || panel.isDestroyed()) return
    try {
      panel.webContents.send(IPC_CHANNELS.INTERACTION_DISMISS, { id: requestId })
    } catch { /* 窗口正在销毁时忽略 */ }
  }

  /**
   * 交互请求已在某个窗口处理（权限确认 / ask_user 等）：撤回对应的提醒，
   * 避免用户在主窗口处理完之后，小秘书里仍挂着同一条待确认通知。
   * clickId 为交互请求 id，通知下发时写入。
   */
  dismissInteractionNotice(requestId: string): void {
    if (!requestId) return
    const payload: SecretaryNotifyDismissPayload = { clickId: requestId }
    // 面板未就绪时通知还在队列里：直接移除，避免就绪后补发一条已处理的提醒
    this.pendingNotices = this.pendingNotices.filter(
      (item) => !(item.source === 'ask_user' && item.clickId === requestId),
    )
    this.sendDismissTo(this.petWin, payload)
    this.sendDismissTo(this.panelWin, payload)
    // 面板承接的确认框同样要关闭（主窗口先处理完时尤其必要）
    this.dismissPanelInteraction(requestId)
  }

  /** 是否来自小秘书面板窗：面板会自己弹出并让挂件进入等待态，不需要再发系统通知 */
  isPanelWebContents(wc: Electron.WebContents | null | undefined): boolean {
    return !!wc && !!this.panelWin && !this.panelWin.isDestroyed() && this.panelWin.webContents === wc
  }

  init(mainWindow: BrowserWindow): void {
    this.mainWindow = mainWindow
    this.loadPersisted()
    this.registerIpc()
    // 主窗口隐藏 / 最小化 / 恢复时重新判定「是否正在展示任务」，驱动小秘书恢复或停止提示
    const notifyMainTask = () => this.notifyMainActiveTaskChanged()
    mainWindow.on('show', notifyMainTask)
    mainWindow.on('hide', notifyMainTask)
    mainWindow.on('minimize', notifyMainTask)
    mainWindow.on('restore', notifyMainTask)
    mainWindow.on('closed', () => {
      this.mainActiveTaskId = null
      notifyMainTask()
    })
    // 页面重载时清掉旧任务，避免挂件按已失效的会话继续抑制提示
    mainWindow.webContents.on('did-start-loading', () => this.setMainActiveTask(null))
    if (this.settings.enabled) {
      this.ensurePetWindow()
      // 面板窗是挂件状态的唯一数据源：隐藏常驻创建，未打开过面板时挂件也能收到主窗口任务进度
      this.ensurePanelWindow()
      this.registerHotkey()
    }
  }

  /** 托盘菜单 / 主窗口入口 */
  togglePanel(): void {
    if (!this.settings.enabled) return
    if (this.isPanelOpen()) this.hidePanel()
    else this.showPanel()
  }

  showPanel(focus = true): void {
    const win = this.ensurePanelWindow()
    if (!win) return
    // 首帧未就绪时等 ready-to-show，避免先露出空白窗口；尺寸固定，不再等内容高度
    if (this.panelReadyToShow) {
      this.revealPanel(focus)
      return
    }
    this.panelRevealFocus = focus
    this.panelRevealPending = true
  }

  /** 面板首帧已就绪：按当前固定尺寸定位并显示 */
  private revealPanel(focus = this.panelRevealFocus): void {
    this.panelRevealPending = false
    const win = this.panelWin
    if (!win || win.isDestroyed()) return
    this.placePanel()
    if (focus) {
      win.show()
      win.focus()
    } else {
      win.showInactive()
    }
    this.notifyPanelVisibility()
  }

  hidePanel(): void {
    this.panelRevealPending = false
    this.panelPopupHeight = null
    if (!this.panelWin || this.panelWin.isDestroyed()) return
    this.panelWin.hide()
    this.notifyPanelVisibility()
  }

  setSettings(patch: Partial<SecretarySettings>): SecretarySettings {
    const prev = this.settings
    this.settings = { ...this.settings, ...patch }
    // size / opacity / employeeId / character 属于渲染端偏好；enabled 与 hotkey 需要主进程生效
    this.settings.size = clamp(Math.round(this.settings.size || DEFAULT_SECRETARY_SETTINGS.size), 32, 192)
    this.settings.opacity = clamp(this.settings.opacity || 1, 0.4, 1)
    if (!isSecretaryCharacterId(this.settings.character)) {
      this.settings.character = DEFAULT_SECRETARY_SETTINGS.character
    }
    this.persistSettings()

    if (prev.enabled !== this.settings.enabled) {
      if (this.settings.enabled) {
        this.ensurePetWindow()
        // 与 init 一致：面板窗隐藏常驻，挂件才有任务状态可展示
        this.ensurePanelWindow()
        this.registerHotkey()
      } else {
        this.unregisterHotkey()
        this.disableWindows()
      }
    } else if (this.settings.enabled) {
      if (prev.size !== this.settings.size) this.applyPetSize()
      if (prev.hotkey !== this.settings.hotkey) this.registerHotkey()
    }
    this.broadcastState()
    this.stateListener?.()
    return this.getSettings()
  }

  setStateListener(fn: (() => void) | null): void {
    this.stateListener = fn
  }

  /** 唤起主窗口（挂件右键菜单） */
  showMainWindow(): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return
    if (this.mainWindow.isMinimized()) this.mainWindow.restore()
    this.mainWindow.show()
    this.mainWindow.focus()
  }

  /** 打开主窗口的「设置 → 小秘书」 */
  openSettings(): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return
    this.showMainWindow()
    this.mainWindow.webContents.send(IPC_CHANNELS.SECRETARY_OPEN_SETTINGS)
  }

  dispose(): void {
    this.unregisterHotkey()
    this.destroyWindows()
  }

  /* ================= 窗口 ================= */

  private getPreloadPath(): string {
    return app.isPackaged
      ? path.join(__dirname, '..', 'preload', 'index.js')
      : path.join(process.cwd(), 'dist-electron', 'preload', 'index.js')
  }

  private loadRoute(win: BrowserWindow, route: string, query?: Record<string, string>): void {
    if (app.isPackaged) {
      win.loadFile(path.join(__dirname, '..', '..', 'dist', 'index.html'), { hash: route, query })
    } else {
      // 沿用 hash 路由，query 放在 hash 前，渲染端用 location.search 同步读取
      const search = query ? `?${new URLSearchParams(query).toString()}` : ''
      win.loadURL(`http://localhost:5173/${search}#${route}`)
    }
  }

  private petWindowSize(): { width: number; height: number } {
    // 挂件越小，单侧留白要越大，否则气泡（max 220px）会被窗口边界裁掉
    const padX = Math.max(PET_PADDING_X, BUBBLE_MAX_WIDTH + 8 - this.settings.size)
    return {
      // 左右留白对称：挂件水平居中，贴左/贴右只翻气泡方向，窗口位置不用跟着重算
      width: this.settings.size + padX * 2,
      height: this.settings.size + PET_PADDING_Y,
    }
  }

  /** 挂件本体在窗口内的偏移（左上角相对窗口左上角） */
  private petInset(): { left: number; top: number } {
    const { width, height } = this.petWindowSize()
    return {
      left: (width - this.settings.size) / 2,
      top: height - PET_ANCHOR_GAP - this.settings.size,
    }
  }

  /** 由窗口 bounds 反推挂件本体在屏幕上的矩形 */
  private petRect(bounds: Electron.Rectangle): Electron.Rectangle {
    const inset = this.petInset()
    return {
      x: bounds.x + inset.left,
      y: bounds.y + inset.top,
      width: this.settings.size,
      height: this.settings.size,
    }
  }

  /** 贴边条（或展开后的灵动岛）在屏幕上的矩形 */
  private dockBodyRect(bounds: Electron.Rectangle, expanded = this.dockExpanded): Electron.Rectangle {
    if (!this.dockEdge) return this.petRect(bounds)
    const body = dockBodyInWindow(this.dockEdge, bounds.width, bounds.height, expanded)
    return {
      x: bounds.x + Math.round(body.x),
      y: bounds.y + Math.round(body.y),
      width: body.width,
      height: body.height,
    }
  }

  /** 当前可交互区域：贴边时是贴边条热区，否则是挂件本体 */
  private currentHitRect(bounds: Electron.Rectangle): Electron.Rectangle {
    if (!this.dockEdge) return this.petRect(bounds)
    const hit = dockHitRectInWindow(this.dockEdge, bounds.width, bounds.height, this.dockExpanded)
    return {
      x: bounds.x + Math.round(hit.x),
      y: bounds.y + Math.round(hit.y),
      width: hit.width,
      height: hit.height,
    }
  }

  /**
   * 进入 / 更新贴边：窗口贴到屏幕边缘，贴边条落在边缘上。
   * anchor 是贴边条沿边方向期望的中心（通常是拖动结束时光标处的挂件 / 灵动岛中心）。
   */
  private dockTo(edge: SecretaryDockEdge, anchor: { x: number; y: number }): void {
    const win = this.petWin
    if (!win || win.isDestroyed()) return
    const { width, height } = this.petWindowSize()
    const bounds = win.getBounds()
    const area = screen.getDisplayMatching(bounds).workArea
    const pos = dockWindowPosition(edge, area, width, height, anchor)
    const prevEdge = this.dockEdge
    this.dockEdge = edge
    // 同一侧回贴时保留渲染端的展开状态（拖动结束后指针可能仍在灵动岛上）；换边 / 初次贴边则收起
    if (prevEdge !== edge) this.dockExpanded = false
    win.setPosition(pos.x, pos.y)
    this.position = pos
    this.updateSide(area, pos.x + width / 2)
    this.notifyDockChanged()
    this.persistPosition()
    if (this.isPanelOpen()) this.placePanel()
    logger.info(`Pet docked to ${edge}`)
  }

  /** 脱离贴边：挂件出现在灵动岛原来的中心位置 */
  private undockPet(bounds: Electron.Rectangle): void {
    const win = this.petWin
    if (!win || win.isDestroyed()) return
    const body = this.dockBodyRect(bounds, true)
    const area = screen.getDisplayMatching(bounds).workArea
    const size = this.settings.size
    const left = clamp(
      body.x + body.width / 2 - size / 2,
      area.x + EDGE_MARGIN,
      area.x + area.width - EDGE_MARGIN - size,
    )
    const top = clamp(
      body.y + body.height / 2 - size / 2,
      area.y + EDGE_MARGIN,
      area.y + area.height - EDGE_MARGIN - size,
    )
    this.dockEdge = null
    this.dockExpanded = false
    this.updateSide(area, left + size / 2)
    this.movePetTo(left, top)
    this.notifyDockChanged()
    this.persistPosition()
    logger.info('Pet undocked')
  }

  private notifyDockChanged(): void {
    if (!this.petWin || this.petWin.isDestroyed()) return
    this.petWin.webContents.send(IPC_CHANNELS.SECRETARY_DOCK_CHANGED, this.dockEdge)
  }

  /** 把挂件本体放到指定屏幕位置（反算窗口位置） */
  private movePetTo(petLeft: number, petTop: number): void {
    if (!this.petWin || this.petWin.isDestroyed()) return
    const inset = this.petInset()
    const x = Math.round(petLeft - inset.left)
    const y = Math.round(petTop - inset.top)
    this.petWin.setPosition(x, y)
    this.position = { x, y }
    if (this.isPanelOpen()) this.placePanel()
  }

  /**
   * 记录拖动起点：光标屏幕坐标 + 窗口坐标。
   * 每次按下都必须重置，残留的起点会让下一次拖动按旧基准算位移，窗口直接跳到别处。
   */
  private beginPetDrag(): void {
    const win = this.petWin
    if (!win || win.isDestroyed()) return
    const cursor = screen.getCursorScreenPoint()
    const bounds = win.getBounds()
    this.dragOrigin = { cursorX: cursor.x, cursorY: cursor.y, winX: bounds.x, winY: bounds.y }
    this.dragWasDocked = this.dockEdge
    // 拖动期间保持可交互：此时切回穿透会打断渲染端的 pointer capture，挂件卡在半路
    if (this.ignoreMouse) {
      this.ignoreMouse = false
      win.setIgnoreMouseEvents(false)
    }
  }

  /** 挂件停在屏幕左半侧时，窗口留白与气泡一起翻到右侧 */
  private updateSide(area: Electron.Rectangle, petCenterX: number): void {
    const next: SecretarySide = petCenterX < area.x + area.width / 2 ? 'left' : 'right'
    if (next === this.side) return
    this.side = next
    if (this.petWin && !this.petWin.isDestroyed()) {
      this.petWin.webContents.send(IPC_CHANNELS.SECRETARY_SIDE_CHANGED, this.side)
    }
  }

  private notifySide(): void {
    if (this.petWin && !this.petWin.isDestroyed()) {
      this.petWin.webContents.send(IPC_CHANNELS.SECRETARY_SIDE_CHANGED, this.side)
    }
  }

  private defaultPosition(): { x: number; y: number } {
    const area = screen.getPrimaryDisplay().workArea
    const inset = this.petInset()
    // 默认让挂件本体落在右下角留白处，而不是让窗口贴边
    return {
      x: area.x + area.width - EDGE_MARGIN - this.settings.size - inset.left,
      y: area.y + area.height - EDGE_MARGIN - this.settings.size - inset.top,
    }
  }

  /** 位置落在哪块屏幕的工作区内（显示器被拔掉或挂件跑出屏幕时回退主屏） */
  private resolvePosition(): { x: number; y: number } {
    const fallback = this.defaultPosition()
    const { width, height } = this.petWindowSize()
    const base = this.position || fallback
    const rect = { x: base.x, y: base.y, width, height }
    const area = screen.getDisplayMatching(rect).workArea
    if (this.dockEdge) {
      // 贴边窗口位置由边缘 + 原窗口中心反算，显示器变化时也能贴回对应边缘
      return dockWindowPosition(this.dockEdge, area, width, height, {
        x: rect.x + width / 2,
        y: rect.y + height / 2,
      })
    }
    if (!this.position) return fallback
    // 用挂件本体判断是否还在屏内：窗口带 140px 透明留白，贴左边缘时窗口 x 会是负数
    const pet = this.petRect(rect)
    const visibleX = Math.min(pet.x + pet.width, area.x + area.width) - Math.max(pet.x, area.x)
    const visibleY = Math.min(pet.y + pet.height, area.y + area.height) - Math.max(pet.y, area.y)
    if (visibleX < 48 || visibleY < 48) return fallback
    const inset = this.petInset()
    return {
      x: Math.round(clamp(pet.x, area.x + EDGE_MARGIN, area.x + area.width - EDGE_MARGIN - pet.width) - inset.left),
      y: Math.round(clamp(pet.y, area.y + EDGE_MARGIN, area.y + area.height - EDGE_MARGIN - pet.height) - inset.top),
    }
  }

  private ensurePetWindow(): BrowserWindow {
    if (this.petWin && !this.petWin.isDestroyed()) return this.petWin
    const { width, height } = this.petWindowSize()
    const pos = this.resolvePosition()
    const win = new BrowserWindow({
      x: pos.x,
      y: pos.y,
      width,
      height,
      transparent: true,
      backgroundColor: '#00000000',
      frame: false,
      resizable: false,
      maximizable: false,
      minimizable: false,
      skipTaskbar: true,
      // Windows 下 skipTaskbar 只隐藏任务栏按钮，仍会出现在 Alt+Tab；工具窗口可从窗口切换器隐藏
      ...(process.platform === 'win32' ? { type: 'toolbar' } : {}),
      alwaysOnTop: true,
      hasShadow: false,
      show: false,
      webPreferences: {
        preload: this.getPreloadPath(),
        nodeIntegration: false,
        contextIsolation: true,
        // 通知提示音由挂件窗合成播放，需允许无用户手势自动播放
        autoplayPolicy: 'no-user-gesture-required',
      },
    })
    win.setAlwaysOnTop(true, 'floating')
    // 常驻浮窗：显示时不阻止系统熄屏/锁屏
    markPowerSaveIgnored(win)
    win.once('ready-to-show', () => {
      win.showInactive()
      // 透明区域不拦截桌面点击；渲染端命中挂件本体时再临时关闭
      win.setIgnoreMouseEvents(true, { forward: true })
      this.ignoreMouse = true
      this.startCursorWatcher()
    })
    win.on('closed', () => {
      this.petWin = null
      this.petReady = false
      this.hidePanel()
    })
    win.webContents.on('did-start-loading', () => { this.petReady = false })
    this.petReady = false
    this.petWin = win
    // 带上设置快照：挂件首帧就渲染用户选中的形象/尺寸/不透明度，避免先闪默认形象再切换
    // dock 一并带上：上次贴边的话首帧直接渲染贴边条，不会先闪一下挂件
    this.loadRoute(win, '/secretary/pet', {
      settings: JSON.stringify(this.getSettings()),
      ...(this.dockEdge ? { dock: this.dockEdge } : {}),
    })
    logger.info('Pet window created')
    return win
  }

  private ensurePanelWindow(): BrowserWindow | null {
    if (this.panelWin && !this.panelWin.isDestroyed()) return this.panelWin
    // 面板窗用普通不透明窗口：透明窗口 hide 后再 show 会重新合成并送出一帧全透明空帧，
    // 表现为面板"出现→消失→重现"；不透明窗口没有这个问题，圆角与阴影交给系统（Win11 原生圆角）
    const win = new BrowserWindow({
      width: this.panelWidth,
      height: this.panelHeight,
      backgroundColor: this.panelBackgroundColor(),
      frame: false,
      resizable: false,
      maximizable: false,
      minimizable: false,
      skipTaskbar: true,
      // Windows 下 skipTaskbar 只隐藏任务栏按钮，仍会出现在 Alt+Tab；工具窗口可从窗口切换器隐藏
      ...(process.platform === 'win32' ? { type: 'toolbar' } : {}),
      alwaysOnTop: true,
      show: false,
      webPreferences: {
        preload: this.getPreloadPath(),
        nodeIntegration: false,
        contextIsolation: true,
      },
    })
    win.setAlwaysOnTop(true, 'floating')
    // 常驻浮窗：显示时不阻止系统熄屏/锁屏
    markPowerSaveIgnored(win)
    // 首帧可显示：此时才允许 show，避免露出空白窗口
    win.once('ready-to-show', () => {
      this.panelReadyToShow = true
      if (!this.panelRevealPending) return
      this.revealPanel()
    })
    win.on('closed', () => {
      this.panelWin = null
      this.panelReady = false
      this.panelReadyToShow = false
      this.panelRevealPending = false
      this.panelRevealFocus = true
      this.pendingInteractions = []
      this.notifyPanelVisibility()
    })
    win.webContents.on('did-start-loading', () => { this.panelReady = false })
    this.panelReady = false
    this.panelReadyToShow = false
    this.panelRevealFocus = true
    this.panelWin = win
    this.loadRoute(win, '/secretary/panel')
    logger.info('Panel window created')
    return win
  }

  /** 面板窗底色：读宿主主题设置，system/未设置时按系统明暗解析 */
  private panelBackgroundColor(): string {
    try {
      const row = DatabaseService.getInstance().getDb()
        .prepare('SELECT value FROM settings WHERE key = ?')
        .get(APPEARANCE_THEME_KEY) as { value?: string } | undefined
      if (row?.value === 'dark') return PANEL_BG_DARK
      if (row?.value === 'light') return PANEL_BG_LIGHT
    } catch { /* DB 异常时按系统主题兜底 */ }
    return nativeTheme.shouldUseDarkColors ? PANEL_BG_DARK : PANEL_BG_LIGHT
  }

  /** 面板贴挂件弹出：挂件在右半屏时面板放左侧，反之放右侧；底边对齐挂件本体并夹在工作区内 */
  private placePanel(): void {
    const panel = this.panelWin
    if (!panel || panel.isDestroyed()) return
    const pet = this.petWin
    const petBounds = pet && !pet.isDestroyed()
      ? pet.getBounds()
      : { x: this.resolvePosition().x, y: this.resolvePosition().y, ...this.petWindowSize() }
    const area = screen.getDisplayMatching(petBounds).workArea
    const { width, height } = this.panelLayoutSize()

    // 贴边模式：面板贴在对应屏幕边缘，沿边对齐贴边条
    if (this.dockEdge) {
      const strip = this.dockBodyRect(petBounds, false)
      const pos = panelPositionForDock(this.dockEdge, strip, area, width, height)
      panel.setBounds({ x: pos.x, y: pos.y, width, height })
      return
    }

    // 以挂件本体为锚点：窗口比挂件大一圈，用窗口坐标会让面板偏离挂件
    const body = this.petRect(petBounds)
    const preferLeft = body.x + body.width / 2 > area.x + area.width / 2

    let x = preferLeft ? body.x - width - 14 : body.x + body.width + 14
    if (x < area.x + 12 || x + width > area.x + area.width - 12) {
      x = preferLeft ? body.x + body.width + 14 : body.x - width - 14
    }
    x = clamp(x, area.x + 12, Math.max(area.x + 12, area.x + area.width - width - 12))
    const y = clamp(
      body.y + body.height - height,
      area.y + 12,
      Math.max(area.y + 12, area.y + area.height - height - 12)
    )
    panel.setBounds({ x: Math.round(x), y: Math.round(y), width, height })
  }

  private applyPetSize(): void {
    if (!this.petWin || this.petWin.isDestroyed()) return
    const { width, height } = this.petWindowSize()
    const bounds = this.petWin.getBounds()
    const area = screen.getDisplayMatching(bounds).workArea
    if (this.dockEdge) {
      // 贴边时窗口尺寸变化不影响贴边条，只需重新把贴边条钉回边缘（保持其原有的屏幕中心）
      this.petWin.setBounds({ x: bounds.x, y: bounds.y, width, height })
      const pos = dockWindowPosition(this.dockEdge, area, width, height, {
        x: bounds.x + bounds.width / 2,
        y: bounds.y + bounds.height / 2,
      })
      this.petWin.setPosition(pos.x, pos.y)
      this.position = pos
      this.persistPosition()
      if (this.isPanelOpen()) this.placePanel()
      return
    }
    const oldPet = this.petRect(bounds)
    const size = this.settings.size
    // 缩放时保持挂件左上角不动（左右留白与顶部间距都是常量，挂件坐标不受尺寸影响），再夹回工作区
    const left = clamp(oldPet.x, area.x + EDGE_MARGIN, area.x + area.width - EDGE_MARGIN - size)
    const top = clamp(oldPet.y, area.y + EDGE_MARGIN, area.y + area.height - EDGE_MARGIN - size)
    this.petWin.setBounds({ x: bounds.x, y: bounds.y, width, height })
    this.updateSide(area, left + size / 2)
    this.movePetTo(left, top)
    this.persistPosition()
  }

  private destroyWindows(): void {
    this.panelRevealPending = false
    if (this.cursorTimer) {
      clearInterval(this.cursorTimer)
      this.cursorTimer = null
    }
    if (this.panelSizeTimer) {
      clearTimeout(this.panelSizeTimer)
      this.panelSizeTimer = null
      this.persistPanelSize()
    }
    if (this.panelWin && !this.panelWin.isDestroyed()) this.panelWin.destroy()
    if (this.petWin && !this.petWin.isDestroyed()) this.petWin.destroy()
    this.panelWin = null
    this.petWin = null
    this.petReady = false
    this.panelReady = false
    this.panelReadyToShow = false
    this.panelPopupHeight = null
    this.dockExpanded = false
    this.pendingNotices = []
    this.pendingInteractions = []
  }

  /**
   * 停用：先广播设置（面板窗据此中止在跑的任务并落状态），再延迟销毁窗口。
   * 渲染端处理广播是异步的，立即销毁会让任务永远停在“执行中”，主进程里的 agent 也会继续跑工具。
   */
  private disableWindows(): void {
    setTimeout(() => {
      if (!this.settings.enabled) this.destroyWindows()
    }, DISABLE_GRACE_MS)
  }

  /**
   * 轮询光标位置切换鼠标穿透：
   * ignoreMouseEvents(true, { forward: true }) 只转发 mousemove，收不到拖拽事件，
   * 只靠渲染端悬停判定会导致「文件拖到挂件上直接穿透到桌面」。主进程轮询能覆盖拖拽场景。
   */
  private startCursorWatcher(): void {
    if (this.cursorTimer) return
    this.cursorTimer = setInterval(() => {
      const win = this.petWin
      if (!win || win.isDestroyed() || !win.isVisible()) return
      // 拖动中不切穿透：ignoreMouseEvents 会让渲染端丢掉 pointer capture
      if (this.dragOrigin) return
      const body = this.currentHitRect(win.getBounds())
      const p = screen.getCursorScreenPoint()
      const inside = p.x >= body.x && p.x <= body.x + body.width
        && p.y >= body.y && p.y <= body.y + body.height
      const nextIgnore = !inside
      if (nextIgnore === this.ignoreMouse) return
      this.ignoreMouse = nextIgnore
      win.setIgnoreMouseEvents(nextIgnore, { forward: true })
    }, 150)
    this.cursorTimer.unref?.()
  }

  private notifyPanelVisibility(): void {
    // 挂件据此切换表情，面板据此在每次打开时回到任务列表并刷新员工/模型
    for (const win of [this.petWin, this.panelWin]) {
      if (!win || win.isDestroyed()) continue
      win.webContents.send(IPC_CHANNELS.SECRETARY_PANEL_VISIBILITY, this.isPanelOpen())
    }
  }

  private broadcastState(): void {
    for (const win of [this.petWin, this.panelWin]) {
      if (!win || win.isDestroyed()) continue
      win.webContents.send(IPC_CHANNELS.SECRETARY_PANEL_VISIBILITY, this.isPanelOpen())
      win.webContents.send(IPC_CHANNELS.SECRETARY_SETTINGS_CHANGED, this.getSettings())
    }
    this.notifySide()
    this.notifyDockChanged()
  }

  /* ================= 快捷键 ================= */

  private registerHotkey(): void {
    this.unregisterHotkey()
    const accel = (this.settings.hotkey || DEFAULT_SECRETARY_SETTINGS.hotkey).trim()
    if (!accel) return
    try {
      const ok = globalShortcut.register(accel, () => this.togglePanel())
      if (ok) {
        this.registeredHotkey = accel
        logger.info(`Hotkey registered: ${accel}`)
      } else {
        logger.warn(`Hotkey registration rejected: ${accel}`)
      }
    } catch (err: any) {
      logger.warn('Hotkey registration failed:', err?.message || err)
    }
  }

  private unregisterHotkey(): void {
    if (!this.registeredHotkey) return
    try {
      globalShortcut.unregister(this.registeredHotkey)
    } catch { /* ignore */ }
    this.registeredHotkey = null
  }

  /* ================= 持久化 ================= */

  private loadPersisted(): void {
    try {
      const db = DatabaseService.getInstance().getDb()
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(SETTINGS_KEY) as { value?: string } | undefined
      if (row?.value) {
        this.settings = { ...DEFAULT_SECRETARY_SETTINGS, ...JSON.parse(row.value) }
        if (!isSecretaryCharacterId(this.settings.character)) {
          this.settings.character = DEFAULT_SECRETARY_SETTINGS.character
        }
      }
      const sizeRow = db.prepare('SELECT value FROM settings WHERE key = ?').get(PANEL_SIZE_KEY) as { value?: string } | undefined
      if (sizeRow?.value) {
        const parsed = JSON.parse(sizeRow.value)
        if (Number.isFinite(parsed?.width) && parsed.width > 0) {
          this.panelWidth = clamp(Math.round(parsed.width), MIN_PANEL_WIDTH, MAX_PANEL_WIDTH)
        }
        if (Number.isFinite(parsed?.height) && parsed.height > 0) {
          this.panelHeight = clamp(Math.round(parsed.height), MIN_PANEL_HEIGHT, MAX_PANEL_HEIGHT)
        }
      }
      const posRow = db.prepare('SELECT value FROM settings WHERE key = ?').get(POSITION_KEY) as { value?: string } | undefined
      if (posRow?.value) {
        const parsed = JSON.parse(posRow.value)
        if (Number.isFinite(parsed?.x) && Number.isFinite(parsed?.y)) {
          this.position = { x: parsed.x, y: parsed.y }
        }
        if (parsed?.side === 'left' || parsed?.side === 'right') {
          this.side = parsed.side
        }
        if (isSecretaryDockEdge(parsed?.dock)) {
          this.dockEdge = parsed.dock
        }
      }
    } catch (err: any) {
      logger.warn('读取小秘书设置失败，使用默认值:', err?.message || err)
    }
  }

  private schedulePersistPanelSize(): void {
    if (this.panelSizeTimer) clearTimeout(this.panelSizeTimer)
    this.panelSizeTimer = setTimeout(() => {
      this.panelSizeTimer = null
      this.persistPanelSize()
    }, 400)
    this.panelSizeTimer.unref?.()
  }

  private persistPanelSize(): void {
    try {
      DatabaseService.getInstance().getDb()
        .prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, unixepoch()) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
        .run(PANEL_SIZE_KEY, JSON.stringify({ width: this.panelWidth, height: this.panelHeight }))
    } catch (err: any) {
      logger.warn('保存小秘书面板尺寸失败:', err?.message || err)
    }
  }

  private persistSettings(): void {
    try {
      DatabaseService.getInstance().getDb()
        .prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, unixepoch()) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
        .run(SETTINGS_KEY, JSON.stringify(this.settings))
    } catch (err: any) {
      logger.warn('保存小秘书设置失败:', err?.message || err)
    }
  }

  private persistPosition(): void {
    if (!this.position) return
    try {
      DatabaseService.getInstance().getDb()
        .prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, unixepoch()) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
        .run(POSITION_KEY, JSON.stringify({ ...this.position, side: this.side, dock: this.dockEdge }))
    } catch (err: any) {
      logger.warn('保存挂件位置失败:', err?.message || err)
    }
  }

  /* ================= IPC ================= */

  private state(): SecretaryRuntimeState {
    return {
      panelOpen: this.isPanelOpen(),
      settings: this.getSettings(),
      hotkeyRegistered: !this.settings.hotkey || this.registeredHotkey === this.settings.hotkey,
      side: this.side,
      dockEdge: this.dockEdge,
      mainActiveTaskId: this.getMainActiveTaskId(),
    }
  }

  private registerIpc(): void {
    if (this.ipcReady) return
    this.ipcReady = true

    ipcMain.handle(IPC_CHANNELS.SECRETARY_GET_STATE, () => this.state())
    ipcMain.handle(IPC_CHANNELS.SECRETARY_SHOW_PANEL, () => { this.showPanel(); return true })
    ipcMain.handle(IPC_CHANNELS.SECRETARY_HIDE_PANEL, () => { this.hidePanel(); return true })
    ipcMain.handle(IPC_CHANNELS.SECRETARY_TOGGLE_PANEL, () => { this.togglePanel(); return this.isPanelOpen() })
    ipcMain.handle(IPC_CHANNELS.SECRETARY_SET_SETTINGS, (_e, patch: Partial<SecretarySettings>) => {
      this.setSettings(patch || {})
      return this.state()
    })

    ipcMain.on(IPC_CHANNELS.SECRETARY_DRAG_START, () => this.beginPetDrag())

    ipcMain.on(IPC_CHANNELS.SECRETARY_MOVE_PET, () => {
      const win = this.petWin
      if (!win || win.isDestroyed()) return
      if (!this.dragOrigin) this.beginPetDrag()
      const origin = this.dragOrigin
      if (!origin) return
      // 光标坐标由主进程读取：渲染端的 screenX/Y 是「客户端坐标 + 窗口位置」换算出来的，
      // 窗口被程序移动时这个换算会互相污染，release 下表现为位置抖动/乱跳
      const cursor = screen.getCursorScreenPoint()
      const x = Math.round(origin.winX + (cursor.x - origin.cursorX))
      const y = Math.round(origin.winY + (cursor.y - origin.cursorY))
      const bounds = win.getBounds()
      if (x === bounds.x && y === bounds.y) return
      win.setPosition(x, y)
      this.position = { x, y }
      if (this.isPanelOpen()) this.placePanel()
    })

    ipcMain.on(IPC_CHANNELS.SECRETARY_DRAG_END, () => {
      const origin = this.dragOrigin
      const wasDocked = this.dragWasDocked
      this.dragOrigin = null
      this.dragWasDocked = null
      // 没有进行中的拖动（如窗口失焦时补发的结束）直接忽略
      if (!origin || !this.petWin || this.petWin.isDestroyed()) return
      const bounds = this.petWin.getBounds()
      // 只按下没移动：不吸附、不落盘，避免点一下挂件就贴边 / 点一下贴边条就脱离
      if (bounds.x === origin.winX && bounds.y === origin.winY) return
      const area = screen.getDisplayMatching(bounds).workArea

      // 原本处于贴边模式：拖回边缘附近继续贴边（可换边），拖离足够远则还原挂件
      if (wasDocked) {
        const body = this.dockBodyRect(bounds, true)
        if (dockDistance(body, area, wasDocked) <= DOCK_RELEASE_DISTANCE) {
          this.dockTo(wasDocked, { x: body.x + body.width / 2, y: body.y + body.height / 2 })
          return
        }
        const other = nearestDockEdge(body, area, DOCK_ENTRY_DISTANCE)
        if (other && other !== wasDocked) {
          this.dockTo(other, { x: body.x + body.width / 2, y: body.y + body.height / 2 })
          return
        }
        this.undockPet(bounds)
        return
      }

      const pet = this.petRect(bounds)

      // 拖进屏幕边缘（越过或贴边几像素）即进入贴边模式；只是靠近则沿用吸附留白
      const dockEdge = nearestDockEdge(pet, area, DOCK_ENTRY_DISTANCE)
      if (dockEdge) {
        this.dockTo(dockEdge, { x: pet.x + pet.width / 2, y: pet.y + pet.height / 2 })
        return
      }

      // 以「挂件本体」而不是窗口（含 140×110 透明留白）贴边，
      // 并且只在与屏幕边缘的距离小于 SNAP_DISTANCE 时吸附，中间区域保持自由摆放
      let left = pet.x
      let top = pet.y

      const distLeft = pet.x - area.x
      const distRight = area.x + area.width - (pet.x + pet.width)
      const distTop = pet.y - area.y
      const distBottom = area.y + area.height - (pet.y + pet.height)

      if (distLeft <= SNAP_DISTANCE) left = area.x + EDGE_MARGIN
      else if (distRight <= SNAP_DISTANCE) left = area.x + area.width - EDGE_MARGIN - pet.width

      if (distTop <= SNAP_DISTANCE) top = area.y + EDGE_MARGIN
      else if (distBottom <= SNAP_DISTANCE) top = area.y + area.height - EDGE_MARGIN - pet.height

      // 兜底夹紧：挂件本体必须完整留在工作区内
      left = clamp(left, area.x + EDGE_MARGIN, area.x + area.width - EDGE_MARGIN - pet.width)
      top = clamp(top, area.y + EDGE_MARGIN, area.y + area.height - EDGE_MARGIN - pet.height)

      // 先决定靠哪一侧（窗口留白与气泡随之翻转），再按挂件坐标落窗口位置
      this.updateSide(area, left + pet.width / 2)
      this.movePetTo(left, top)
      this.persistPosition()
    })

    // 贴边条展开 / 收起：主进程按展开后的灵动岛范围放行透明区域命中
    ipcMain.on(IPC_CHANNELS.SECRETARY_SET_DOCK_EXPANDED, (event, expanded: boolean) => {
      if (event.sender !== this.petWin?.webContents) return
      this.dockExpanded = !!expanded
    })

    // 主窗口当前查看的任务：只有主窗口自己有资格上报，避免小秘书窗口误改
    ipcMain.on(IPC_CHANNELS.SECRETARY_SET_MAIN_ACTIVE_TASK, (event, conversationId: string | null) => {
      if (!this.mainWindow || this.mainWindow.isDestroyed() || event.sender !== this.mainWindow.webContents) return
      this.setMainActiveTask(typeof conversationId === 'string' && conversationId ? conversationId : null)
    })

    ipcMain.on(IPC_CHANNELS.SECRETARY_SET_PANEL_SIZE, (
      event,
      size: { width?: number; height?: number; anchorX?: 'left' | 'right'; anchorY?: 'top' | 'bottom' },
    ) => {
      const win = this.panelWin
      if (!win || win.isDestroyed() || win.webContents !== event.sender) return
      // 通知卡片弹窗期间不响应面板拖拽尺寸，避免把临时紧凑高度写进用户配置
      if (this.panelPopupHeight != null) return
      const bounds = win.getBounds()
      const area = screen.getDisplayMatching(bounds).workArea
      const maxWidth = Math.min(MAX_PANEL_WIDTH, Math.max(MIN_PANEL_WIDTH, area.width - 24))
      const maxHeight = Math.min(MAX_PANEL_HEIGHT, Math.max(MIN_PANEL_HEIGHT, area.height - 24))
      const width = clamp(Math.round(Number(size?.width) || this.panelWidth), MIN_PANEL_WIDTH, maxWidth)
      const height = clamp(Math.round(Number(size?.height) || this.panelHeight), MIN_PANEL_HEIGHT, maxHeight)
      this.panelWidth = width
      this.panelHeight = height
      // anchor 是保持不动的那条边：拖左/上边缘时右/下边缘固定，拖右/下边缘时左/上边缘固定
      const rawX = size?.anchorX === 'right' ? bounds.x + bounds.width - width : bounds.x
      const rawY = size?.anchorY === 'bottom' ? bounds.y + bounds.height - height : bounds.y
      const x = clamp(rawX, area.x + 12, Math.max(area.x + 12, area.x + area.width - width - 12))
      const y = clamp(rawY, area.y + 12, Math.max(area.y + 12, area.y + area.height - height - 12))
      win.setBounds({ x: Math.round(x), y: Math.round(y), width, height })
      this.schedulePersistPanelSize()
    })

    ipcMain.on(IPC_CHANNELS.SECRETARY_SET_PANEL_POPUP_HEIGHT, (event, height: number | null) => {
      if (event.sender !== this.panelWin?.webContents) return
      this.setPanelPopupHeight(typeof height === 'number' && Number.isFinite(height) ? height : null)
    })

    ipcMain.on(IPC_CHANNELS.SECRETARY_SET_IGNORE_MOUSE, (event, ignore: boolean) => {
      const win = BrowserWindow.fromWebContents(event.sender)
      if (!win || win.isDestroyed()) return
      if (win !== this.petWin) return
      // 拖动中到达的「开启穿透」是鼠标移到挂件外的旧事件，落地会中断拖动
      if (this.dragOrigin && ignore) return
      this.ignoreMouse = !!ignore
      win.setIgnoreMouseEvents(this.ignoreMouse, { forward: true })
    })

    ipcMain.on(IPC_CHANNELS.SECRETARY_CONTEXT_MENU, (event) => {
      const win = BrowserWindow.fromWebContents(event.sender)
      if (!win || win.isDestroyed() || win !== this.petWin) return
      // 用原生菜单：小窗只有挂件大小，渲染端浮层会被裁掉
      Menu.buildFromTemplate([
        { label: mainUiI18n.t('secretaryMenuMainWindow'), click: () => this.showMainWindow() },
        { type: 'separator' },
        { label: mainUiI18n.t('secretaryMenuOpen'), click: () => this.showPanel() },
        { type: 'separator' },
        { label: mainUiI18n.t('secretaryMenuHide'), click: () => this.setSettings({ enabled: false }) },
        { type: 'separator' },
        { label: mainUiI18n.t('secretaryMenuSettings'), click: () => this.openSettings() },
      ]).popup({ window: win })
    })

    ipcMain.handle(IPC_CHANNELS.SECRETARY_QUIT, () => {
      this.setSettings({ enabled: false })
      return true
    })

    // 渲染端挂载完成（React 已注册通知监听）：面板窗补发加载期间积压的通知
    ipcMain.on(IPC_CHANNELS.SECRETARY_WINDOW_READY, (event, kind: 'pet' | 'panel') => {
      if (kind === 'pet' && event.sender === this.petWin?.webContents) {
        this.petReady = true
        // 渲染端可能错过建窗后的贴边变化：挂载完成时补一次当前状态
        this.notifyDockChanged()
        const latest = this.pendingNotices[this.pendingNotices.length - 1]
        if (latest) this.sendTo(this.petWin, latest)
        return
      }
      if (kind !== 'panel' || event.sender !== this.panelWin?.webContents) return
      this.panelReady = true
      const pending = this.pendingNotices
      this.pendingNotices = []
      for (const item of pending) this.sendTo(this.panelWin, item)
      const interactions = this.pendingInteractions
      this.pendingInteractions = []
      for (const request of interactions) {
        try {
          this.panelWin.webContents.send(IPC_CHANNELS.INTERACTION_REQUEST, request)
        } catch { /* 窗口正在销毁时忽略 */ }
      }
    })

    // 面板通知条目点击：聚焦主窗口，并按来源复用宿主通知的点击路由
    // （插件来源走插件桥 notify-click，其余下发 CALENDAR_NOTIFY_CLICK）
    ipcMain.on(IPC_CHANNELS.SECRETARY_NOTIFY_CLICK, (_e, payload: { clickTarget?: string; clickId?: string; source?: string }) => {
      this.showMainWindow()
      const clickData = { target: payload?.clickTarget, id: payload?.clickId }
      const pluginId = payload?.source?.startsWith('plugin:') ? payload.source.slice('plugin:'.length) : null
      try {
        if (pluginId) {
          PluginHostService.getInstance().broadcast(pluginId, 'notify-click', clickData)
          return
        }
        if (this.mainWindow && !this.mainWindow.isDestroyed()) {
          this.mainWindow.webContents.send(IPC_CHANNELS.CALENDAR_NOTIFY_CLICK, clickData)
        }
      } catch (err: any) {
        logger.warn('Notify click failed:', err?.message || err)
      }
    })

    ipcMain.handle(IPC_CHANNELS.SECRETARY_OPEN_TASK, (_e, payload: { employeeId: string; conversationId: string }) => {
      if (!payload?.conversationId) return false
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        if (this.mainWindow.isMinimized()) this.mainWindow.restore()
        this.mainWindow.show()
        this.mainWindow.focus()
        this.mainWindow.webContents.send(IPC_CHANNELS.SECRETARY_OPEN_TASK, payload)
      }
      return true
    })
  }
}

export default SecretaryWindowService
