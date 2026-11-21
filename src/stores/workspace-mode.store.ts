import { create } from 'zustand'
import { immer } from 'zustand/middleware/immer'

/**
 * 工作区模式：
 * - pro：专业模式，保留左侧导航、任务栏与完整过程信息
 * - oneavatar：管家模式，整窗只有一个对话框，导航隐藏，能力由管家代为调度
 *
 * 两种模式共享同一批任务 / 员工 / 记忆 / 权限，仅呈现密度不同。
 */

export type WorkspaceMode = 'pro' | 'oneavatar'

const SETTINGS_KEY = 'workspace_mode'

interface WorkspaceModeState {
  mode: WorkspaceMode
  initialized: boolean
  /** 进入管家模式前所在路由：切回专业模式时回到原处 */
  lastProPath: string
  setMode: (mode: WorkspaceMode) => void
  toggle: () => void
  setLastProPath: (path: string) => void
  initialize: () => Promise<void>
}

function persist(mode: WorkspaceMode): void {
  try {
    const result = window.electronAPI.settings.set({ key: SETTINGS_KEY, value: mode })
    void Promise.resolve(result).catch(() => { /* 写盘失败不影响界面状态 */ })
  } catch { /* ignore */ }
}

export const useWorkspaceModeStore = create<WorkspaceModeState>()(
  immer((set, get) => ({
    mode: 'pro',
    initialized: false,
    lastProPath: '/tasks',

    setMode: (mode) => {
      if (get().mode === mode) return
      set((state) => { state.mode = mode })
      persist(mode)
    },

    toggle: () => {
      const next: WorkspaceMode = get().mode === 'pro' ? 'oneavatar' : 'pro'
      set((state) => { state.mode = next })
      persist(next)
    },

    setLastProPath: (path) => {
      if (!path || path === '/oneavatar') return
      set((state) => { state.lastProPath = path })
    },

    initialize: async () => {
      if (get().initialized) return
      let saved: string | null = null
      try {
        const value = await window.electronAPI.settings.get({ key: SETTINGS_KEY })
        saved = typeof value === 'string' ? value : null
      } catch { /* 读取失败按专业模式处理 */ }
      set((state) => {
        state.mode = saved === 'oneavatar' ? 'oneavatar' : 'pro'
        state.initialized = true
      })
    },
  }))
)
