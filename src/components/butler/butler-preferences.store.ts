import { create } from 'zustand'

export interface ButlerAvatarConfig {
  /** 管家标识，最多 2 个字符 */
  char: string
  /** 主色，空字符串表示使用主题强调色 */
  color: string
}

interface ButlerPreferencesState {
  initialized: boolean
  avatar: ButlerAvatarConfig
  initialize: () => Promise<void>
  setAvatar: (avatar: ButlerAvatarConfig) => void
}

/** 与旧管家共用同一个 settings key，升级后保留用户已设置的形象 */
const SETTINGS_KEY = 'oneavatar_preferences'
const DEFAULT_AVATAR: ButlerAvatarConfig = { char: 'O', color: '' }

function normalizeAvatar(raw: any): ButlerAvatarConfig {
  const char = typeof raw?.char === 'string' && raw.char.trim() ? raw.char.trim().slice(0, 2) : DEFAULT_AVATAR.char
  const color = typeof raw?.color === 'string' ? raw.color : ''
  return { char, color }
}

export const useButlerPreferencesStore = create<ButlerPreferencesState>()((set) => ({
  initialized: false,
  avatar: DEFAULT_AVATAR,
  initialize: async () => {
    try {
      const raw = await window.electronAPI.settings.get({ key: SETTINGS_KEY })
      if (typeof raw === 'string' && raw) {
        const parsed = JSON.parse(raw)
        set({ avatar: normalizeAvatar(parsed?.avatar), initialized: true })
        return
      }
    } catch { /* 读取失败使用默认值 */ }
    set({ initialized: true })
  },
  setAvatar: (avatar) => set(() => {
    const next = normalizeAvatar(avatar)
    void window.electronAPI.settings.set({
      key: SETTINGS_KEY,
      value: JSON.stringify({ avatar: next }),
    }).catch(() => {})
    return { avatar: next }
  }),
}))
