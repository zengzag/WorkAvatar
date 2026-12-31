import { create } from 'zustand'
import type { GeneratedFileInfo } from '../types'

export type TaskPanelTabKind = 'files' | 'terminal' | 'preview' | 'browser'

export interface TaskPanelTab {
  id: string
  kind: TaskPanelTabKind
  /** 预览标签的文件（kind==='preview' 时存在） */
  file?: GeneratedFileInfo
}

interface TaskPanelState {
  open: boolean
  /** 全屏模式：隐藏任务列表与对话栏，侧边栏占满任务页 */
  expanded: boolean
  tabs: TaskPanelTab[]
  /** 当前激活标签；null = 开始页 */
  activeTabId: string | null
  /** 用户主动关闭浏览器预览标签/面板后，本次会话内不再被智能体操作自动唤起，避免打扰 */
  browserHidden: boolean
  openPreview: (file: GeneratedFileInfo) => void
  openView: (kind: 'files' | 'terminal' | 'browser') => void
  /** 智能体开始操作当前会话浏览器时自动打开浏览器预览（用户手动收起后跳过） */
  showBrowserPreview: () => void
  /** 回到开始页（不关闭标签） */
  goStart: () => void
  setActiveTab: (id: string) => void
  closeTab: (id: string) => void
  toggleExpanded: () => void
  openPanel: () => void
  closePanel: () => void
  /** 切换任务时清空标签，避免跨任务展示旧文件/旧终端 */
  reset: () => void
  /** 已展开目录（按绝对路径记录，任务切换/面板开关/重启后仍保留） */
  expandedDirs: Record<string, true>
  toggleDirExpanded: (dirPath: string) => void
}

let tabSeq = 0
const nextTabId = () => `tab_${Date.now().toString(36)}_${(tabSeq++).toString(36)}`

const EXPANDED_DIRS_KEY = 'tasks:workspaceExpandedDirs'
const EXPANDED_KEY = 'tasks:workspacePanelExpanded'

function loadExpanded(): boolean {
  try {
    return localStorage.getItem(EXPANDED_KEY) === '1'
  } catch {
    return false
  }
}

function saveExpanded(expanded: boolean) {
  try { localStorage.setItem(EXPANDED_KEY, expanded ? '1' : '0') } catch {}
}

function loadExpandedDirs(): Record<string, true> {
  try {
    const parsed = JSON.parse(localStorage.getItem(EXPANDED_DIRS_KEY) || 'null')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export const useTaskPanelStore = create<TaskPanelState>((set, get) => ({
  open: false,
  expanded: loadExpanded(),
  tabs: [],
  activeTabId: null,
  browserHidden: false,
  openPreview: (file) => {
    const existing = get().tabs.find((tab) => tab.kind === 'preview' && tab.file?.path === file.path)
    if (existing) {
      set((s) => ({
        open: true,
        activeTabId: existing.id,
        tabs: s.tabs.map((tab) => (tab.id === existing.id ? { ...tab, file } : tab)),
      }))
      return
    }
    const tab: TaskPanelTab = { id: nextTabId(), kind: 'preview', file }
    set((s) => ({ open: true, tabs: [...s.tabs, tab], activeTabId: tab.id }))
  },
  openView: (kind) => {
    const existing = get().tabs.find((tab) => tab.kind === kind)
    if (existing) {
      set({ open: true, activeTabId: existing.id, ...(kind === 'browser' ? { browserHidden: false } : {}) })
      return
    }
    const tab: TaskPanelTab = { id: nextTabId(), kind }
    set((s) => ({
      open: true,
      tabs: [...s.tabs, tab],
      activeTabId: tab.id,
      ...(kind === 'browser' ? { browserHidden: false } : {}),
    }))
  },
  showBrowserPreview: () => {
    if (get().browserHidden) return
    get().openView('browser')
  },
  goStart: () => set({ activeTabId: null }),
  setActiveTab: (id) => set({ activeTabId: id }),
  closeTab: (id) => {
    set((s) => {
      const index = s.tabs.findIndex((tab) => tab.id === id)
      const closing = s.tabs[index]
      const tabs = s.tabs.filter((tab) => tab.id !== id)
      let activeTabId = s.activeTabId
      if (s.activeTabId === id) {
        // 关闭激活标签后激活右侧，无右侧则最左侧；全部关闭回到开始页
        activeTabId = tabs[Math.min(index, tabs.length - 1)]?.id ?? null
      }
      return {
        tabs,
        activeTabId,
        ...(closing?.kind === 'browser' ? { browserHidden: true } : {}),
      }
    })
  },
  toggleExpanded: () => set((s) => {
    saveExpanded(!s.expanded)
    return { expanded: !s.expanded }
  }),
  // 全屏状态跨开关保留：关闭后再次打开侧边栏/点击文件仍按上次的全屏模式展示
  openPanel: () => set({ open: true, browserHidden: false }),
  closePanel: () => set({ open: false, browserHidden: true }),
  reset: () => set({ tabs: [], activeTabId: null, browserHidden: false }),
  expandedDirs: loadExpandedDirs(),
  toggleDirExpanded: (dirPath) => set((s) => {
    const next = { ...s.expandedDirs }
    if (next[dirPath]) delete next[dirPath]
    else next[dirPath] = true
    try { localStorage.setItem(EXPANDED_DIRS_KEY, JSON.stringify(next)) } catch {}
    return { expandedDirs: next }
  }),
}))
