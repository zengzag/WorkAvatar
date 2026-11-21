import { useMemo, useCallback, useEffect, useState, useRef, useLayoutEffect, startTransition } from 'react'
import { Layout, Menu, Dropdown, theme } from 'antd'
import type { MenuProps } from 'antd'
import { PluginViewSlot } from './plugins/view-slot'
import {
  SettingOutlined,
  SearchOutlined,
  MessageOutlined,
  TeamOutlined,
  ArrowUpOutlined,
  ArrowDownOutlined,
  ExpandAltOutlined,
  HomeOutlined,
  AppstoreOutlined,
  MoreOutlined,
} from '@ant-design/icons'
import { useTranslation } from 'react-i18next'
import { useNavigate, useLocation } from 'react-router-dom'
import UnifiedInteractionModal from './components/common/UnifiedInteractionModal'
import KeepAliveOutlet from './components/common/KeepAliveOutlet'
import TitleBar from './components/common/TitleBar'
import { useAppearanceStore, getEffectiveTheme } from './stores/appearance.store'
import { useNavConfigStore, getVisibleNavItems, type NavItemKey } from './stores/nav.store'
import { useWorkspaceModeStore } from './stores/workspace-mode.store'
import { getPluginNavIcon } from './plugins/loader'
import { sanitizePluginIconHtml } from './utils/sanitize-icon'
import { useNotification, useNotificationClick } from './hooks/useNotification'
import { requestPendingTaskJump } from './utils/pending-task-jump'

const { Sider, Content } = Layout

const App: React.FC = () => {
  const navigate = useNavigate()
  const location = useLocation()
  const { t } = useTranslation()
  const { token } = theme.useToken()
  const themeMode = useAppearanceStore((s) => s.themeMode)
  const effectiveTheme = getEffectiveTheme(themeMode)
  const setThemeMode = useAppearanceStore((s) => s.setThemeMode)
  const workspaceMode = useWorkspaceModeStore((s) => s.mode)
  const setWorkspaceMode = useWorkspaceModeStore((s) => s.setMode)
  const setLastProPath = useWorkspaceModeStore((s) => s.setLastProPath)

  // 当前已分离为独立窗口的 tab key 列表（主进程推送 + 主动查询）
  const [detachedTabs, setDetachedTabs] = useState<string[]>([])
  useEffect(() => {
    window.electronAPI.tabWindow.list().then((tabs) => setDetachedTabs(tabs))
    const dispose = window.electronAPI.tabWindow.onDetachedChanged((tabs) => setDetachedTabs(tabs))
    return () => { dispose() }
  }, [])

  // 小秘书点击任务行：主进程唤起主窗口后，切到任务页并定位对话
  useEffect(() => {
    const off = window.electronAPI.secretary.onOpenTask(({ employeeId, conversationId }) => {
      navigate('/tasks')
      requestPendingTaskJump(employeeId, conversationId)
    })
    return () => { off() }
  }, [navigate])

  // 小秘书右键菜单 →「小秘书设置」
  useEffect(() => {
    const off = window.electronAPI.secretary.onOpenSettings(() => {
      navigate('/settings?tab=secretary')
    })
    return () => { off() }
  }, [navigate])

  // 管家模式：非管家页面自动回到单对话框（引导页不劫持）
  useEffect(() => {
    if (workspaceMode !== 'oneavatar') return
    if (location.pathname.startsWith('/oneavatar')) return
    if (location.pathname.startsWith('/onboarding')) return
    navigate('/oneavatar')
  }, [workspaceMode, location.pathname, navigate])

  // 记录专业模式停留位置：从管家切回时回到原处
  useEffect(() => {
    if (workspaceMode === 'pro') setLastProPath(location.pathname)
  }, [workspaceMode, location.pathname, setLastProPath])

  // 管家 Agent 发起的界面操作（导航 / 设置 / 任务定位 / 主题 / 语言）
  useEffect(() => {
    const off = window.electronAPI.butler.onUiCommand((command) => {
      switch (command.kind) {
        case 'navigate':
          // 管家单对话框之外的真实页面需要完整外壳：导航即退出管家模式
          if (command.path.startsWith('/oneavatar')) {
            navigate(command.path)
          } else {
            setWorkspaceMode('pro')
            navigate(command.path)
          }
          break
        case 'open-settings':
          setWorkspaceMode('pro')
          navigate(command.tab ? `/settings?tab=${command.tab}` : '/settings')
          break
        case 'open-task':
          setWorkspaceMode('pro')
          navigate('/tasks')
          if (command.employeeId) requestPendingTaskJump(command.employeeId, command.conversationId)
          break
        case 'new-task':
          setWorkspaceMode('pro')
          navigate('/tasks')
          break
        case 'new-employee':
          setWorkspaceMode('pro')
          navigate('/wizard')
          break
        case 'theme':
          setThemeMode(command.theme)
          break
        case 'language':
          // 走外观 store：同时持久化语言并刷新 html[data-locale]
          useAppearanceStore.getState().setLocale(command.language)
          break
        case 'search-kms':
          setWorkspaceMode('pro')
          navigate('/kms')
          break
      }
    })
    return () => { off() }
  }, [navigate, setWorkspaceMode, setThemeMode])

  // 监听系统右键"打开方式"或启动参数传入的外部文件：按扩展名路由到声明了该文件关联的插件页
  // 文件消费由插件经 loader 的 subscribeExternalFiles 能力订阅，这里只负责路由/窗口
  useEffect(() => {
    const unsub = window.electronAPI.app.onOpenExternalFile((absPath) => {
      const ext = absPath.includes('.') ? absPath.slice(absPath.lastIndexOf('.') + 1).toLowerCase() : ''
      window.electronAPI.plugin.resolveFileOwner(ext).then((owner) => {
        if (!owner) return
        // 若该插件已分离为独立窗口，聚焦独立窗口；否则在主窗口导航到插件页
        if (detachedTabs.includes(owner)) {
          window.electronAPI.tabWindow.focus(owner)
        } else {
          navigate(`/plugin/${owner}`)
        }
      })
    })
    return () => { unsub() }
  }, [navigate, detachedTabs])

  const getSelectedKey = useCallback((): string => {
    const path = location.pathname
    // 插件页：/plugin/<id>/... → 选中对应插件导航项
    if (path.startsWith('/plugin/')) return path.split('/')[2] || 'tasks'
    if (path.startsWith('/employees') || path === '/wizard') return 'employees'
    if (path === '/' || path.startsWith('/tasks')) return 'tasks'
    if (path.startsWith('/settings')) return 'settings'
    if (path.startsWith('/kms')) return 'kms'
    return 'tasks'
  }, [location.pathname])

  // 若主窗口当前路由对应的 tab 被分离了，自动跳转到第一个未分离的 tab（避免主窗口与独立窗口同时渲染同一 tab）
  useEffect(() => {
    // 新用户引导页不参与 tab 分离回退，避免把用户从引导页踢走
    if (location.pathname === '/onboarding') return
    const currentKey = getSelectedKey()
    if (!detachedTabs.includes(currentKey)) return
    // 按默认顺序找第一个未分离、可见的 tab（排除 settings，它不适合作为回退目标）
    const fallbackOrder: NavItemKey[] = ['tasks', 'kms', 'employees']
    const fallback = fallbackOrder.find((k) => !detachedTabs.includes(k))
    if (fallback) {
      navigate(`/${fallback}`)
    }
  }, [detachedTabs, navigate, getSelectedKey])

  // 导航菜单配置（从 nav.store 读取显隐与排序）
  const navConfig = useNavConfigStore((s) => s.config)
  const pluginNavItems = useNavConfigStore((s) => s.pluginItems)
  const moveUp = useNavConfigStore((s) => s.moveUp)
  const moveDown = useNavConfigStore((s) => s.moveDown)

  /**
   * 通知点击跳转：按来源功能进入对应页面。
   * - automation / tasks：clickId 为 {conversationId, employeeId} 时跳到 /tasks 并定位会话
   * - ask_user：不跳转，主窗口聚焦后 UnifiedInteractionModal 会自动弹出
   * - 命中已加载插件 id：跳对应插件页（通用插件能力，不再写死 calendar）
   */
  const handleNotifyClick = useCallback((target?: string, id?: string) => {
    if ((target === 'automation' || target === 'tasks') && id) {
      try {
        const { conversationId, employeeId } = JSON.parse(id)
        if (employeeId && conversationId) {
          requestPendingTaskJump(employeeId, conversationId)
          navigate('/tasks')
          return
        }
      } catch { /* ignore parse error */ }
    }
    if (target === 'ask_user') return
    if (target && pluginNavItems.some((p) => p.key === target)) {
      navigate(`/plugin/${target}`)
    }
  }, [navigate, pluginNavItems])

  // 全局监听宿主通用通知（自动化完成 / ask_user 交互等）：主窗口激活时由主进程推送，antd notification 显示
  useNotification((payload) => {
    handleNotifyClick(payload.clickTarget, payload.clickId)
  })
  // 系统通知点击后由主进程推送 → 按目标跳转
  useNotificationClick((payload) => {
    handleNotifyClick(payload.target, payload.id)
  })

  // 已分离 tab 的图标用半透明 + 右上角小圆点标记，提示用户"已弹窗，点击聚焦"
  // label 保持纯文本，让 antd collapsed Menu 自动生成 tooltip
  const wrapDetachedIcon = (icon: React.ReactNode, detached: boolean): React.ReactNode => {
    if (!detached) return icon
    return (
      <span style={{ position: 'relative', display: 'inline-flex', opacity: 0.5 }}>
        {icon}
        <span
          style={{
            position: 'absolute',
            top: -2,
            right: -4,
            width: 6,
            height: 6,
            borderRadius: '50%',
            background: token.colorSuccess,
            border: `1px solid ${token.colorBgContainer}`,
          }}
        />
      </span>
    )
  }

  // 点击导航项：若该 tab 已分离为独立窗口，则聚焦独立窗口；否则在主窗口内导航
  const handleNavClick = useCallback((key: string) => {
    // 插件 tab 分离时记录的是原始插件 id（如 notes），点导航传入的是 plugin/notes
    const detachedId = key.startsWith('plugin/') ? key.slice('plugin/'.length) : key
    if (detachedTabs.includes(detachedId)) {
      window.electronAPI.tabWindow.focus(detachedId)
      return
    }
    // 内置页直接 /<key>，插件页挂 /plugin/<key> 命名空间
    // 导航作为低优先级更新：新页面挂载/首屏较重时，旧页面保持可交互（点击、悬停不冻结），
    // 视觉切换晚一点完成也比整段主线程被占满更符合体感预期
    startTransition(() => {
      navigate(key.includes('/') ? key : `/${key}`)
    })
  }, [navigate, detachedTabs])

  // 折叠图标栏单个菜单项的高度（留余量，宁少勿溢）
  const MENU_ITEM_HEIGHT = 48

  // 测量主菜单可用高度，超出时把多余插件收进"更多"子菜单
  // 引导页隐藏 Sider 时不渲染菜单，需在 Sider 重新出现后重新测量
  const mainMenuRef = useRef<HTMLDivElement>(null)
  const [mainMenuHeight, setMainMenuHeight] = useState(0)
  const siderVisible = location.pathname !== '/onboarding' && workspaceMode !== 'oneavatar'
  useLayoutEffect(() => {
    const el = mainMenuRef.current
    if (!el) return
    const update = () => setMainMenuHeight(el.clientHeight)
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [siderVisible])

  // 所有导航项的定义（icon + label + onClick）；已分离的 tab 图标视觉降级
  // icon 外层包 data-nav-key，供侧边栏右键菜单识别目标 tab
  const navItemDefs = useMemo(() => {
    const build = (key: NavItemKey, icon: React.ReactNode, label: string) => ({
      icon: <span data-nav-key={key}>{wrapDetachedIcon(icon, detachedTabs.includes(key))}</span>,
      label,
      onClick: () => handleNavClick(key),
    })
    return {
      'tasks': build('tasks', <MessageOutlined />, t('nav.tasks')),
      'employees': build('employees', <TeamOutlined />, t('nav.employees')),
      'kms': build('kms', <SearchOutlined />, t('nav.kms')),
      'settings': {
        icon: <span data-nav-key="settings"><SettingOutlined /></span>,
        label: t('nav.settings'),
        onClick: () => startTransition(() => navigate('/settings')),
      },
    }
  }, [t, navigate, handleNavClick, detachedTabs])

  // 按统一配置（config 已含插件项）的完整顺序构建菜单（内置 + 插件混合排序）
  // 内置项始终在插件之前，中间用分隔线隔开；折叠图标栏高度有限，插件超出时收进"更多"
  const allMenuItems = useMemo<NonNullable<MenuProps['items']>>(() => {
    // 过滤已停用插件保留的排序条目（不在 pluginItems 中），避免占用"更多"折叠预算
    const visibleConfig = getVisibleNavItems(navConfig).filter(
      (c) => navItemDefs[c.key as NavItemKey] || pluginNavItems.some((p) => p.key === c.key),
    )
    // settings 固定在底部，不参与"更多"折叠
    const rootConfig = visibleConfig.filter((c) => c.key !== 'settings')
    const builtinConfig = rootConfig.filter((c) => navItemDefs[c.key as NavItemKey])
    const pluginConfig = rootConfig.filter((c) => !navItemDefs[c.key as NavItemKey])
    const builtinCount = builtinConfig.length
    const pluginCount = pluginConfig.length
    // 分隔线占位（约 14px），需要从根级可用高度中扣除
    const divider = pluginCount > 0 ? 1 : 0
    const rootBudget = Math.max(builtinCount, Math.floor((mainMenuHeight - divider * 14) / MENU_ITEM_HEIGHT))
    const pluginInlineCap = pluginCount > rootBudget - builtinCount
      ? Math.max(0, rootBudget - builtinCount - 1)
      : rootBudget - builtinCount

    const items: NonNullable<MenuProps['items']> = []
    for (const item of builtinConfig) {
      items.push({ key: item.key, ...navItemDefs[item.key as NavItemKey] })
    }

    const moreChildren: NonNullable<MenuProps['items']> = []
    let placedPlugins = 0
    if (pluginCount > 0) items.push({ type: 'divider' })
    for (const item of pluginConfig) {
      const plugin = pluginNavItems.find((p) => p.key === item.key)
      if (!plugin) continue
      const NavIconComp = getPluginNavIcon(plugin.key)
      const active = location.pathname.startsWith(`/plugin/${plugin.key}`)
      const baseIcon = NavIconComp
        ? <NavIconComp active={active} />
        : plugin.icon
          ? <span style={{ display: 'inline-flex', width: 16, height: 16 }} dangerouslySetInnerHTML={{ __html: sanitizePluginIconHtml(plugin.icon) }} />
          : <AppstoreOutlined />
      const menuItem: NonNullable<MenuProps['items']>[number] = {
        key: plugin.key,
        icon: <span data-nav-key={plugin.key}>{wrapDetachedIcon(baseIcon, detachedTabs.includes(plugin.key))}</span>,
        label: t(plugin.label, { ns: plugin.key }),
        onClick: () => handleNavClick(`plugin/${plugin.key}`),
      }
      if (placedPlugins < pluginInlineCap) {
        items.push(menuItem)
        placedPlugins++
      } else {
        moreChildren.push(menuItem)
      }
    }
    if (moreChildren.length > 0) {
      items.push({
        key: 'more',
        icon: <span data-nav-key="more"><MoreOutlined /></span>,
        label: t('nav.more'),
        // 弹层最大高度 + 内部滚动（.nav-more-popup 样式见 index.css）
        popupClassName: 'nav-more-popup',
        children: moreChildren,
      })
    }
    // settings 固定在底部：不参与"更多"折叠，但仍在 items 中供 mainMenu/settings 拆分
    const settingsDef = navItemDefs['settings']
    if (settingsDef && visibleConfig.some((c) => c.key === 'settings')) {
      items.push({ key: 'settings', ...settingsDef })
    }
    return items
  }, [navConfig, pluginNavItems, navItemDefs, t, location.pathname, handleNavClick, detachedTabs, mainMenuHeight])

  // 分离 settings 到最底部，其余保持统一配置的排序
  const mainMenuItems = useMemo(
    () => allMenuItems.filter((item: any) => item.key !== 'settings'),
    [allMenuItems]
  )
  const settingsMenuItem = useMemo(() => allMenuItems.filter((item: any) => item.key === 'settings'), [allMenuItems])

  // 侧边栏右键菜单：独立窗口打开/回到主窗口 + 上移/下移 tab 顺序（含插件 tab）
  const [navContextMenu, setNavContextMenu] = useState<{ x: number; y: number; key: string } | null>(null)

  // 导航选中态的滑动玻璃块：跟随当前选中项，路由切换时只移动滑块
  const navThumbRef = useRef<HTMLSpanElement>(null)
  const [navThumbReady, setNavThumbReady] = useState(false)
  useLayoutEffect(() => {
    if (!siderVisible) return
    const sider = document.querySelector<HTMLElement>('.app-sider')
    const thumb = navThumbRef.current
    if (!sider || !thumb) return
    const measure = () => {
      const activeItem = sider.querySelector<HTMLElement>('.ant-menu-item-selected')
      if (!activeItem) return
      const siderRect = sider.getBoundingClientRect()
      const rect = activeItem.getBoundingClientRect()
      thumb.style.height = `${Math.round(rect.height)}px`
      thumb.style.transform = `translateY(${Math.round(rect.top - siderRect.top)}px)`
      setNavThumbReady(true)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(sider)
    return () => ro.disconnect()
  }, [location.pathname, siderVisible, mainMenuHeight, navConfig, detachedTabs])

  const handleNavContextMenu = useCallback((e: React.MouseEvent) => {
    const target = (e.target as HTMLElement).closest('[data-nav-key]') as HTMLElement | null
    const navKey = target?.getAttribute('data-nav-key')
    if (!navKey) return
    e.preventDefault()
    setNavContextMenu({ x: e.clientX, y: e.clientY, key: navKey })
  }, [])

  // 菜单打开时，任意点击/滚轮/再次右键都关闭菜单（trigger={[]} 受控模式下 Dropdown 不会自动关闭）
  useEffect(() => {
    if (!navContextMenu) return
    const close = () => setNavContextMenu(null)
    const opts = { capture: true } as AddEventListenerOptions
    document.addEventListener('click', close, opts)
    document.addEventListener('contextmenu', close, opts)
    document.addEventListener('wheel', close, opts)
    return () => {
      document.removeEventListener('click', close, opts)
      document.removeEventListener('contextmenu', close, opts)
      document.removeEventListener('wheel', close, opts)
    }
  }, [navContextMenu])

  // 排序后的可见 nav key（用于判断上移/下移是否可用，与 NavSettings 逻辑一致）
  const sortedVisibleKeys = useMemo(
    () => getVisibleNavItems(navConfig).map((c) => c.key),
    [navConfig],
  )

  const navContextItems = useMemo<MenuProps['items']>(() => {
    if (!navContextMenu) return []
    const key = navContextMenu.key
    const idx = sortedVisibleKeys.indexOf(key)
    const isPluginKey = pluginNavItems.some((p) => p.key === key)
    const sameGroup = (k?: string) =>
      !!k && pluginNavItems.some((p) => p.key === k) === isPluginKey
    // 内置项与插件项之间不允许交叉排序；settings 锁定不可移动
    const isLocked = key === 'settings'
    const isFirst = idx <= 0 || !sameGroup(sortedVisibleKeys[idx - 1])
    const isLast = idx < 0 || idx >= sortedVisibleKeys.length - 1 || !sameGroup(sortedVisibleKeys[idx + 1])
    const isDetached = detachedTabs.includes(key)
    // settings 不可分离（无独立窗口）
    const canDetach = key !== 'settings' && !isDetached
    const items: NonNullable<MenuProps['items']>[number][] = []
    if (canDetach) {
      items.push({
        key: 'detach',
        icon: <ExpandAltOutlined />,
        label: t('tabWindow.detach'),
        onClick: () => { window.electronAPI.tabWindow.open(key); setNavContextMenu(null) },
      })
    } else if (isDetached) {
      items.push({
        key: 'return',
        icon: <HomeOutlined />,
        label: t('tabWindow.returnToMain'),
        onClick: () => { window.electronAPI.tabWindow.focus(key); setNavContextMenu(null) },
      })
    }
    if (items.length > 0) items.push({ type: 'divider' })
    items.push({
      key: 'moveUp',
      icon: <ArrowUpOutlined />,
      label: t('tabWindow.moveUp'),
      disabled: isLocked || isFirst,
      onClick: () => { moveUp(key as NavItemKey); setNavContextMenu(null) },
    })
    items.push({
      key: 'moveDown',
      icon: <ArrowDownOutlined />,
      label: t('tabWindow.moveDown'),
      disabled: isLocked || isLast,
      onClick: () => { moveDown(key as NavItemKey); setNavContextMenu(null) },
    })
    return items
  }, [navContextMenu, sortedVisibleKeys, detachedTabs, pluginNavItems, t, moveUp, moveDown])

  return (
    <Layout style={{ height: '100vh', flexDirection: 'column' }}>
      <TitleBar />
      <Layout style={{ flex: 1, minHeight: 0 }}>
        {/* 新用户引导页隐藏侧边栏，提供沉浸式全屏体验 */}
        {siderVisible && (
          <Sider
          theme={effectiveTheme === 'dark' ? 'dark' : 'light'}
          width={52}
          collapsedWidth={52}
          collapsed={true}
          collapsible={false}
          trigger={null}
          className="app-sider"
        >
          <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
            <span ref={navThumbRef} className={`wa-nav-thumb${navThumbReady ? ' is-ready' : ''}`} aria-hidden />
            <div ref={mainMenuRef} style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
              <Menu
                mode="inline"
                selectedKeys={[getSelectedKey()]}
                items={mainMenuItems}
                inlineCollapsed={true}
                onContextMenu={handleNavContextMenu}
                style={{
                  borderRight: 'none',
                  marginTop: 4,
                  flex: 1,
                  background: 'transparent',
                }}
                theme={effectiveTheme === 'dark' ? 'dark' : 'light'}
              />
            </div>
            {settingsMenuItem.length > 0 && (
              <Menu
                mode="inline"
                selectedKeys={[getSelectedKey()]}
                items={settingsMenuItem}
                inlineCollapsed={true}
                onContextMenu={handleNavContextMenu}
                style={{
                  borderRight: 'none',
                  marginBottom: 10,
                  background: 'transparent',
                }}
                theme={effectiveTheme === 'dark' ? 'dark' : 'light'}
              />
            )}
            {/* 插件视图注入点：底部导航栏底部 */}
            <PluginViewSlot view="sidebar.footer" />
          </div>
        </Sider>
        )}
        <Layout>
          <Content
            style={{
              overflow: 'hidden',
            }}
          >
            <KeepAliveOutlet clearKeys={detachedTabs} />
          </Content>
        </Layout>
      </Layout>
      <UnifiedInteractionModal />
      {/* 侧边栏右键菜单浮层：1x1 定位点 + Dropdown 受控 */}
      <Dropdown
        menu={{ items: navContextItems ?? [] }}
        open={!!navContextMenu}
        onOpenChange={(open) => { if (!open) setNavContextMenu(null) }}
        trigger={[]}
      >
        <div style={{
          position: 'fixed',
          left: navContextMenu?.x ?? -100,
          top: navContextMenu?.y ?? -100,
          width: 1,
          height: 1,
          pointerEvents: 'none',
        }} />
      </Dropdown>
    </Layout>
  )
}

export default App
