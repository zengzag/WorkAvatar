import { useEffect, useState } from 'react'
import { Button, Tooltip } from 'antd'
import {
  MinusOutlined,
  BorderOutlined,
  BlockOutlined,
  CloseOutlined,
  SunOutlined,
  MoonOutlined,
  ExpandAltOutlined,
} from '@ant-design/icons'
import { useTranslation } from 'react-i18next'
import { useLocation } from 'react-router-dom'
import { useAppearanceStore, getEffectiveTheme } from '../../stores/appearance.store'
import { useNavConfigStore } from '../../stores/nav.store'
import { useWorkspaceModeStore } from '../../stores/workspace-mode.store'
import { useNavigate } from 'react-router-dom'

/** 可分离为独立窗口的内置 tab key（与后端 DETACHABLE_TABS 对齐，排除 settings；插件 tab 走 nav.store 的 detachable） */
const DETACHABLE_TABS = ['tasks', 'employees', 'kms']

/**
 * 自定义窗口标题栏：
 * - 左侧可拖拽区域（WebkitAppRegion: drag）
 * - 右侧窗口控制按钮 + 分离当前 tab + 明暗主题切换（no-drag 区域）
 * - 双击标题栏切换最大化
 */
const TitleBar: React.FC = () => {
  const { t } = useTranslation()
  const location = useLocation()
  const navigate = useNavigate()
  const [isMaximized, setIsMaximized] = useState(false)

  const themeMode = useAppearanceStore((s) => s.themeMode)
  const setThemeMode = useAppearanceStore((s) => s.setThemeMode)
  const workspaceMode = useWorkspaceModeStore((s) => s.mode)
  const setWorkspaceMode = useWorkspaceModeStore((s) => s.setMode)
  const setLastProPath = useWorkspaceModeStore((s) => s.setLastProPath)
  // system 模式下按系统偏好判定，否则图标展示与 toggle 行为都会错
  const isDark = getEffectiveTheme(themeMode) === 'dark'

  const toggleWorkspaceMode = () => {
    if (workspaceMode === 'oneavatar') {
      setWorkspaceMode('pro')
      navigate(useWorkspaceModeStore.getState().lastProPath || '/tasks')
    } else {
      setLastProPath(location.pathname)
      setWorkspaceMode('oneavatar')
      navigate('/oneavatar')
    }
  }

  // 当前已分离为独立窗口的 tab 列表
  const [detachedTabs, setDetachedTabs] = useState<string[]>([])

  useEffect(() => {
    window.electronAPI.window.isMaximized().then(setIsMaximized)
    const dispose = window.electronAPI.window.onMaximizedChange(setIsMaximized)
    window.electronAPI.tabWindow.list().then((tabs) => setDetachedTabs(tabs))
    const disposeDetach = window.electronAPI.tabWindow.onDetachedChanged((tabs) => setDetachedTabs(tabs))
    return () => { dispose(); disposeDetach() }
  }, [])

  // 从当前路由解析 tabKey：内置页 /tasks → tasks；插件页 /plugin/notes → notes
  const isPluginTab = location.pathname.startsWith('/plugin/')
  const currentTabKey = (() => {
    const m = location.pathname.match(/^\/(?:plugin\/([a-z][a-z0-9-]*)|([a-z]+))/)
    return m ? (m[1] || m[2]) : ''
  })()

  // 插件 tab 的可分离性由插件 manifest.nav.detachable 决定（nav.store 启动时注入）
  const pluginItems = useNavConfigStore((s) => s.pluginItems)
  const canDetach = (isPluginTab
    ? pluginItems.some((p) => p.key === currentTabKey && p.detachable)
    : DETACHABLE_TABS.includes(currentTabKey))
    && !detachedTabs.includes(currentTabKey)

  const handleToggleMaximize = async () => {
    const next = await window.electronAPI.window.toggleMaximize()
    setIsMaximized(next)
  }

  const toggleTheme = () => {
    setThemeMode(isDark ? 'light' : 'dark')
  }

  const handleDetach = async () => {
    if (canDetach) {
      await window.electronAPI.tabWindow.open(currentTabKey)
    }
  }

  const btnStyle: React.CSSProperties = {
    width: 34,
    height: 30,
    minWidth: 34,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    border: 'none',
    background: 'transparent',
  }

  const dragStyle: React.CSSProperties = {
    height: 34,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexShrink: 0,
    userSelect: 'none',
    ...({ WebkitAppRegion: 'drag' } as React.CSSProperties),
  }

  return (
    <div
      className="wa-titlebar"
      style={dragStyle}
      onDoubleClick={handleToggleMaximize}
    >
      {/* 左侧：品牌标识 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          paddingLeft: 12,
        }}
      >
        <span className="wa-brand-mark">W</span>
        <span className="wa-brand-name">WorkAvatar</span>
      </div>

      {/* 右侧：分离当前 tab + 主题切换 + 窗口控制（no-drag 区域）*/}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          height: '100%',
          ...({ WebkitAppRegion: 'no-drag' } as React.CSSProperties),
        }}
      >
        {canDetach && (
          <Tooltip title={t('tabWindow.detach')} placement="bottom">
            <Button
              type="text"
              size="small"
              className="wa-titlebar-btn"
              icon={<ExpandAltOutlined />}
              onClick={handleDetach}
              style={btnStyle}
            />
          </Tooltip>
        )}
        <Tooltip title={isDark ? t('settings.light') : t('settings.dark')} placement="bottom">
          <Button
            type="text"
            size="small"
            className="wa-titlebar-btn"
            icon={isDark ? <SunOutlined /> : <MoonOutlined />}
            onClick={toggleTheme}
            style={btnStyle}
          />
        </Tooltip>
        <Tooltip title={workspaceMode === 'oneavatar' ? t('butler.switchToPro') : t('butler.switchToButler')} placement="bottom">
          <button
            type="button"
            className={`wa-mode-toggle${workspaceMode === 'oneavatar' ? ' is-active' : ''}`}
            data-testid="workspace-mode-toggle"
            aria-pressed={workspaceMode === 'oneavatar'}
            onClick={toggleWorkspaceMode}
          >
            <span className="wa-mode-toggle-glyph">O</span>
            <span className="wa-mode-toggle-label">OneAvatar</span>
            <span className="wa-mode-toggle-knob" aria-hidden />
          </button>
        </Tooltip>
        <Button
          type="text"
          size="small"
          className="wa-titlebar-btn"
          icon={<MinusOutlined />}
          onClick={() => window.electronAPI.window.minimize()}
          style={btnStyle}
        />
        <Button
          type="text"
          size="small"
          className="wa-titlebar-btn"
          icon={isMaximized ? <BlockOutlined /> : <BorderOutlined />}
          onClick={handleToggleMaximize}
          style={btnStyle}
        />
        <Button
          type="text"
          size="small"
          className="wa-titlebar-btn wa-titlebar-close"
          icon={<CloseOutlined />}
          onClick={() => window.electronAPI.window.close()}
          style={btnStyle}
        />
      </div>
    </div>
  )
}

export default TitleBar
