/** 小秘书浮窗：主进程与渲染进程之间的通道与共享类型 */

export const SECRETARY_CHANNELS = {
  /** 显示 / 隐藏 / 切换面板（挂件点击、快捷键、托盘共用） */
  SECRETARY_SHOW_PANEL: 'secretary:show-panel',
  SECRETARY_HIDE_PANEL: 'secretary:hide-panel',
  SECRETARY_TOGGLE_PANEL: 'secretary:toggle-panel',
  /** 主进程 → 挂件窗：面板显隐变化 */
  SECRETARY_PANEL_VISIBILITY: 'secretary:panel-visibility',
  /** 主进程 → 两个窗口：设置变更（尺寸/不透明度/免打扰等） */
  SECRETARY_SETTINGS_CHANGED: 'secretary:settings-changed',
  /** 主进程 → 挂件窗：挂件贴左/贴右变化（气泡朝反方向展开） */
  SECRETARY_SIDE_CHANGED: 'secretary:side-changed',
  /** 读取运行态（设置 + 面板是否打开） */
  SECRETARY_GET_STATE: 'secretary:get-state',
  SECRETARY_SET_SETTINGS: 'secretary:set-settings',
  /** 挂件拖动开始：主进程记录光标与窗口起点（send） */
  SECRETARY_DRAG_START: 'secretary:drag-start',
  /** 挂件拖动中：主进程按系统光标坐标移动窗口（send） */
  SECRETARY_MOVE_PET: 'secretary:move-pet',
  /** 拖动结束：吸附到屏幕边缘并落盘 */
  SECRETARY_DRAG_END: 'secretary:drag-end',
  /** 面板左右/上下边缘拖拽调整宽高（宽高一起持久化） */
  SECRETARY_SET_PANEL_SIZE: 'secretary:set-panel-size',
  /** 渲染端 → 主进程：通知卡片弹窗按内容高度临时收缩窗口（null 恢复用户设定的面板高度） */
  SECRETARY_SET_PANEL_POPUP_HEIGHT: 'secretary:set-panel-popup-height',
  /** 透明区域点击穿透开关（挂件窗口用） */
  SECRETARY_SET_IGNORE_MOUSE: 'secretary:set-ignore-mouse',
  /** 退出小秘书（从面板菜单触发） */
  SECRETARY_QUIT: 'secretary:quit',
  /** 打开主窗口并定位到某个任务（面板点击任务行） */
  SECRETARY_OPEN_TASK: 'secretary:open-task',
  /** 挂件右键：由主进程弹出原生菜单（避免小窗裁切） */
  SECRETARY_CONTEXT_MENU: 'secretary:context-menu',
  /** 主进程 → 主窗口：打开「设置 → 小秘书」 */
  SECRETARY_OPEN_SETTINGS: 'secretary:open-settings',
  /** 主进程 → 挂件窗/面板窗：宿主通知（小秘书启用时承接系统通知） */
  SECRETARY_NOTIFY: 'secretary:notify',
  /** 主进程 → 挂件窗/面板窗：交互请求已在任意窗口处理，撤回对应提醒 */
  SECRETARY_NOTIFY_DISMISS: 'secretary:notify-dismiss',
  /** 面板窗 → 主进程：点击通知条目，聚焦主窗口并跳转目标 */
  SECRETARY_NOTIFY_CLICK: 'secretary:notify-click',
  /** 渲染端 → 主进程：窗口已完成挂载，可以接收通知（挂件窗/面板窗各自上报） */
  SECRETARY_WINDOW_READY: 'secretary:window-ready',
  /** 主进程 → 挂件窗：贴边模式变化（贴到哪条边 / 取消贴边） */
  SECRETARY_DOCK_CHANGED: 'secretary:dock-changed',
  /** 渲染端 → 主进程：贴边条已展开 / 收起，主进程据此调整透明区域命中范围 */
  SECRETARY_SET_DOCK_EXPANDED: 'secretary:set-dock-expanded',
  /** 主窗口 → 主进程：当前正在查看的任务会话（null = 未打开具体任务） */
  SECRETARY_SET_MAIN_ACTIVE_TASK: 'secretary:set-main-active-task',
  /** 主进程 → 面板窗：主窗口可查看的任务变化（隐藏/最小化/切换任务） */
  SECRETARY_MAIN_ACTIVE_TASK_CHANGED: 'secretary:main-active-task-changed',
} as const

/** 撤回提醒的关联键：交互请求 id（通知下发时写入 clickId） */
export interface SecretaryNotifyDismissPayload {
  clickId?: string
}

/** 小秘书承接的通知载荷（复用宿主 NotifyPayload 字段，额外带接收时间） */
export interface SecretaryNotifyPayload {
  title: string
  body: string
  clickTarget?: string
  clickId?: string
  source?: string
  /** 静默标记：抑制提示音，其余提醒行为不变 */
  silent?: boolean
  i18nKey?: string
  i18nTitleKey?: string
  i18nParams?: Record<string, string | number>
  createdAt: number
  /** 由面板直接弹出通知卡片（不抢键盘焦点，「知道了」/倒计时结束收起） */
  autoPopup?: boolean
}

/** 可选的挂件形象，数组顺序即设置面板展示顺序；robot（波波，默认形象）屏幕脸默认显示应用图标、可被员工头像图替换，blob 为最初的圆团子 */
export const SECRETARY_CHARACTER_IDS = ['robot', 'blob', 'momo', 'pip'] as const

export type SecretaryCharacterId = (typeof SECRETARY_CHARACTER_IDS)[number]

export function isSecretaryCharacterId(value: unknown): value is SecretaryCharacterId {
  return typeof value === 'string' && (SECRETARY_CHARACTER_IDS as readonly string[]).includes(value)
}

export interface SecretarySettings {
  /** 是否启用小秘书（关闭时销毁窗口并注销快捷键） */
  enabled: boolean
  /** 挂件尺寸（logic px） */
  size: number
  /** 挂件不透明度 0.4–1 */
  opacity: number
  /** 全局快捷键（Electron accelerator） */
  hotkey: string
  /** 默认绑定的员工 id（空 = 上次使用的员工） */
  employeeId: string
  /** 挂件形象 */
  character: SecretaryCharacterId
}

export interface SecretaryRuntimeState {
  panelOpen: boolean
  settings: SecretarySettings
  /** 快捷键是否注册成功（被系统或其他程序占用时为 false） */
  hotkeyRegistered: boolean
  /** 挂件当前靠屏幕哪一侧：决定窗口内挂件位置与气泡展开方向 */
  side: SecretarySide
  /** 当前贴边位置；null 表示自由浮动的挂件 */
  dockEdge: SecretaryDockEdge | null
  /** 主窗口正在查看的任务会话（主窗口隐藏/最小化时为 null），小秘书据此避免重复提示 */
  mainActiveTaskId: string | null
}

export type SecretarySide = 'left' | 'right'

/** 可贴边的屏幕边缘：把挂件推进任意一条边都会进入贴边模式 */
export const SECRETARY_DOCK_EDGES = ['left', 'right', 'top', 'bottom'] as const

export type SecretaryDockEdge = (typeof SECRETARY_DOCK_EDGES)[number]

export function isSecretaryDockEdge(value: unknown): value is SecretaryDockEdge {
  return typeof value === 'string' && (SECRETARY_DOCK_EDGES as readonly string[]).includes(value)
}

/** 贴边条收起态尺寸（与主进程命中区、渲染端布局共用） */
export const SECRETARY_DOCK_STRIP_THICKNESS = 8
export const SECRETARY_DOCK_STRIP_LENGTH = 56
/** 贴边条展开后的灵动岛尺寸（单行状态文案） */
export const SECRETARY_DOCK_ISLAND_WIDTH = 176
export const SECRETARY_DOCK_ISLAND_HEIGHT = 36
/** 收起态向屏幕内侧扩出的悬停热区，避免必须精准命中细条 */
export const SECRETARY_DOCK_HOVER_PADDING = 8

export const DEFAULT_SECRETARY_SETTINGS: SecretarySettings = {
  enabled: false,
  size: 128,
  opacity: 1,
  hotkey: 'Control+Alt+Space',
  employeeId: '',
  character: 'robot',
}
