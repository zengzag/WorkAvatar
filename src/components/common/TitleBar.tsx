import { useEffect, useState } from 'react'
import { Button, Tag, Tooltip } from 'antd'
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
import { isMacDesktop } from '../../utils/platform'
import MacTrafficLights from './MacTrafficLights'
import type { RemoteWindowContext } from '../../../electron/shared/ipc-channels'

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
  const [isMaximized, setIsMaximized] = useState(false)

  const themeMode = useAppearanceStore((s) => s.themeMode)
  const setThemeMode = useAppearanceStore((s) => s.setThemeMode)
  // system 模式下按系统偏好判定，否则图标展示与 toggle 行为都会错
  const isDark = getEffectiveTheme(themeMode) === 'dark'

  const isBrowserWindow = window.electronAPI.remote?.isBrowser === true
  // macOS 本地窗口：使用系统惯例的左侧红/黄/绿交通灯，替代右侧 Windows 风格控件
  const isMac = isMacDesktop()
  const [remoteCtx, setRemoteCtx] = useState<RemoteWindowContext | null>(null)
  useEffect(() => {
    if (!isBrowserWindow) return
    let alive = true
    window.electronAPI.remote.getWindowContext().then((ctx) => {
      if (alive && ctx) setRemoteCtx(ctx)
    }).catch(() => { /* ignore */ })
    const off = window.electronAPI.remote.onConnectionState((ctx) => setRemoteCtx(ctx))
    return () => {
      alive = false
      off()
    }
  }, [isBrowserWindow])

  const remoteStateLabel = (() => {
    switch (remoteCtx?.state) {
      case 'connected': return t('remoteWindow.connected')
      case 'connecting': return t('remoteWindow.connecting')
      case 'reconnecting': return t('remoteWindow.reconnecting')
      case 'error': return t('remoteWindow.error')
      default: return t('remoteWindow.disconnected')
    }
  })()
  const remoteTagColor = remoteCtx?.state === 'connected'
    ? 'success'
    : remoteCtx?.state === 'error'
      ? 'error'
      : remoteCtx?.state === 'reconnecting' || remoteCtx?.state === 'connecting'
        ? 'processing'
        : 'default'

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
    height: 38,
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
      {/* 左侧：macOS 交通灯 + 品牌标识 */}
      <div
        className="wa-titlebar-left"
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          paddingLeft: isMac ? 0 : 12,
          minWidth: 0,
        }}
      >
        {!isBrowserWindow && isMac && (
          <MacTrafficLights
            onClose={() => window.electronAPI.window.close()}
            onMinimize={() => window.electronAPI.window.minimize()}
            onZoom={handleToggleMaximize}
            isMaximized={isMaximized}
          />
        )}
        <span className="wa-brand-mark">W</span>
        <span className="wa-brand-name">WorkAvatar</span>
        {isBrowserWindow && (
          <Tooltip title={remoteCtx?.error || remoteCtx?.address || ''}>
            <Tag color={remoteTagColor} className="wa-titlebar-remote-badge" style={{ marginInlineStart: 4, minWidth: 0 }} data-testid="remote-window-badge">
              {t('remoteWindow.badgeBrowser')}
              <span className="wa-titlebar-remote-host">
                {' '}· {remoteCtx?.hostName || remoteCtx?.name || remoteCtx?.address || '...'}
              </span>
              {' '}· {remoteStateLabel}
            </Tag>
          </Tooltip>
        )}
        {isBrowserWindow && (
          <Button
            type="text"
            size="small"
            className="wa-titlebar-logout"
            style={{ marginInlineStart: 4, fontSize: 12 }}
            data-testid="remote-web-logout"
            onClick={() => {
              void fetch('/api/logout', { method: 'POST' }).finally(() => window.location.reload())
            }}
          >
            {t('remoteWindow.signOut')}
          </Button>
        )}
      </div>

      {/* 右侧：分离当前 tab + 主题切换 + 窗口控制（no-drag 区域）*/}
      <div
        className="wa-titlebar-right"
        style={{
          display: 'flex',
          alignItems: 'center',
          height: '100%',
          // macOS / 浏览器模式没有右侧窗口控制按钮，留出右边距避免悬停底块贴边被裁
          paddingRight: isMac || isBrowserWindow ? 8 : 0,
          ...({ WebkitAppRegion: 'no-drag' } as React.CSSProperties),
        }}
      >
        {canDetach && !isBrowserWindow && (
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
        {!isBrowserWindow && !isMac && (
          <>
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
          </>
        )}
      </div>
    </div>
  )
}

export default TitleBar
