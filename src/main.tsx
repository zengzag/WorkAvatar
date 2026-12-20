import React, { useEffect, useMemo } from 'react'
import ReactDOM from 'react-dom/client'
import { RouterProvider } from 'react-router-dom'
import { ConfigProvider, theme as antdTheme, App as AntApp } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import enUS from 'antd/locale/en_US'
import { buildRouter } from './router'
import './i18n'
import './styles/index.css'
import './styles/theme.css'
import './styles/responsive.css'
import { installViewportHeightSync } from './utils/viewport'
import {
  useAppearanceStore,
  getEffectiveTheme,
  FONT_SIZE_MAP,
  FONT_SIZE_SM_MAP,
  FONT_SIZE_LG_MAP,
  listenSystemThemeChange,
} from './stores/appearance.store'
import { useNavConfigStore } from './stores/nav.store'
import { installConsoleForwarder } from './utils/logger'
import { startupMark } from './utils/startup-timer'
import { injectHostGlobals, loadPlugins } from './plugins/loader'

// 尽早挂载 console 转发，把渲染进程日志写入主进程日志文件
installConsoleForwarder()
startupMark('渲染进程入口执行', '含 preload 与入口模块加载执行')

// 共享库单例注入（插件经 __WA_HOST__ 复用宿主 React/antd/i18n，防止双实例）
injectHostGlobals()

const ANT_LOCALE_MAP: Record<string, any> = {
  'zh-CN': zhCN,
  'en-US': enUS,
}

/** 淡出启动骨架（index.html 内的静态节点，不属于 React 树） */
function hideBootSplash(): void {
  const splash = document.getElementById('boot-splash')
  if (!splash) return
  splash.classList.add('is-hidden')
  setTimeout(() => splash.remove(), 200)
}

const AppWithTheme: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const themeMode = useAppearanceStore((s) => s.themeMode)
  const fontSizeLevel = useAppearanceStore((s) => s.fontSizeLevel)
  const locale = useAppearanceStore((s) => s.locale)
  const initialize = useAppearanceStore((s) => s.initialize)
  const initializeNav = useNavConfigStore((s) => s.initialize)

  useEffect(() => {
    initialize()
    initializeNav()
    const cleanup = listenSystemThemeChange()
    return cleanup
  }, [initialize, initializeNav])

  // React 首次提交后再淡出启动骨架，避免骨架消失时露出一片空白
  useEffect(() => {
    const raf = requestAnimationFrame(() => requestAnimationFrame(hideBootSplash))
    return () => cancelAnimationFrame(raf)
  }, [])

  const effectiveTheme = useMemo(() => getEffectiveTheme(themeMode), [themeMode])

  const antLocale = useMemo(() => ANT_LOCALE_MAP[locale] || zhCN, [locale])

  const themeConfig = useMemo(
    () => {
      const isDark = effectiveTheme === 'dark'
      const accent = isDark ? '#6c8cff' : '#3b5bdb'
      return {
        algorithm: isDark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
        token: {
          fontSize: FONT_SIZE_MAP[fontSizeLevel],
          fontSizeSM: FONT_SIZE_SM_MAP[fontSizeLevel],
          fontSizeLG: FONT_SIZE_LG_MAP[fontSizeLevel],
          fontFamily:
            '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", "Helvetica Neue", sans-serif',
          borderRadius: 8,
          borderRadiusLG: 12,
          borderRadiusSM: 6,
          borderRadiusXS: 4,
          wireframe: false,
          controlHeight: 32,
          controlHeightSM: 28,
          controlHeightLG: 38,
          borderWidth: 1,

          colorPrimary: accent,
          colorInfo: isDark ? '#8aa4ff' : accent,
          colorLink: accent,
          colorTextLightSolid: '#ffffff',
          colorSuccess: isDark ? '#56d364' : '#1a7f37',
          colorWarning: isDark ? '#e3b341' : '#9a6700',
          colorError: isDark ? '#ff7b72' : '#cf222e',
          // 自定义的语义色为低饱和深色，antd 据此推导出的浅色底/边框会发灰发脏，
          // 亮色下需显式给回干净的浅色底（Tag、Alert 等状态色容器共用）
          ...(isDark ? {
            // 暗色下选中项底色若偏亮，叠在上面的主色文字对比度不足，压低底色透明度
            colorPrimaryBg: 'rgba(108, 140, 255, 0.14)',
            colorPrimaryBgHover: 'rgba(108, 140, 255, 0.2)',
          } : {
            colorSuccessBg: '#e8f5ec',
            colorSuccessBorder: '#b7dfc3',
            colorWarningBg: '#fdf4e3',
            colorWarningBorder: '#efd8ab',
            colorErrorBg: '#fdecea',
            colorErrorBorder: '#f6c9c6',
          }),

          colorBgLayout: isDark ? '#07090d' : '#eaedf6',
          colorBgContainer: isDark ? '#0f1218' : '#ffffff',
          colorBgElevated: isDark ? '#141925' : '#ffffff',
          colorBorder: isDark ? '#2a3342' : '#dfe6f0',
          colorBorderSecondary: isDark ? '#1e2533' : '#e8edf6',
          colorText: isDark ? '#e9eef8' : '#101828',
          colorTextSecondary: isDark ? '#b9c3d4' : '#4a5568',
          colorTextTertiary: isDark ? '#9aa5b8' : '#5b6779',
          colorTextQuaternary: isDark ? '#8791a4' : '#667085',
          colorFillQuaternary: isDark ? 'rgba(255,255,255,.03)' : 'rgba(16,24,40,.03)',
          colorFillTertiary: isDark ? 'rgba(255,255,255,.055)' : 'rgba(16,24,40,.05)',
          colorFillSecondary: isDark ? 'rgba(255,255,255,.08)' : 'rgba(16,24,40,.07)',
          colorBgTextHover: isDark ? 'rgba(255,255,255,.06)' : 'rgba(16,24,40,.05)',
          boxShadowTertiary: isDark
            ? '0 1px 2px 0 rgba(0,0,0,.5)'
            : '0 1px 2px 0 rgba(16,24,40,.04), 0 8px 24px -20px rgba(16,24,40,.4)',
        },
        components: {
          Layout: {
            headerBg: 'transparent',
            siderBg: 'transparent',
            bodyBg: 'transparent',
            headerHeight: 40,
            headerPadding: '0 14px',
          },
          Menu: {
            itemBg: 'transparent',
            darkItemBg: 'transparent',
            itemHeight: 38,
            itemMarginInline: 8,
            itemBorderRadius: 7,
            iconSize: 16,
            itemSelectedBg: 'transparent',
            darkItemSelectedBg: 'transparent',
            darkSubMenuItemBg: 'transparent',
            popupBg: isDark ? '#141925' : '#ffffff',
            darkPopupBg: '#141925',
            itemHoverBg: 'transparent',
            darkItemHoverBg: 'transparent',
          },
          Table: {
            stickyScrollBarBg: isDark ? 'rgba(255,255,255,.15)' : 'rgba(0,0,0,.15)',
            cellPaddingBlock: 9,
            cellPaddingInline: 12,
            headerBg: isDark ? '#12161f' : '#fafcff',
            headerColor: isDark ? '#9aa5b8' : '#667085',
            headerSplitColor: 'transparent',
            rowHoverBg: isDark ? 'rgba(255,255,255,.04)' : 'rgba(16,24,40,.03)',
          },
          Card: {
            headerFontSize: 13,
            headerHeight: 42,
            paddingLG: 16,
          },
          Tabs: {
            horizontalItemPadding: '9px 12px',
            titleTextSize: 13,
            inkBarColor: accent,
            itemSelectedColor: accent,
          },
          Button: {
            controlHeight: 32,
            controlHeightSM: 28,
            controlHeightLG: 38,
            paddingInline: 12,
            fontWeight: 500,
          },
          Input: {
            controlHeight: 32,
            controlHeightSM: 28,
          },
          Select: {
            controlHeight: 32,
            controlHeightSM: 28,
          },
          Segmented: {
            itemSelectedBg: isDark ? '#1a2130' : '#ffffff',
            borderRadius: 8,
            borderRadiusSM: 6,
          },
          Tooltip: {
            colorBgSpotlight: isDark ? '#262d3a' : '#1d2128',
          },
          Drawer: {
            colorBgElevated: isDark ? '#0f1218' : '#ffffff',
          },
          Modal: {
            contentBg: isDark ? '#0f1218' : '#ffffff',
            headerBg: 'transparent',
          },
          Tag: {
            defaultBg: isDark ? 'rgba(255,255,255,.055)' : 'rgba(16,24,40,.05)',
          },
        },
      }
    },
    [effectiveTheme, fontSizeLevel]
  )

  // antd 静态 API（notification.open / message.xxx / Modal.confirm）渲染在独立 root，不消费 React 树的
  // ConfigProvider 主题（插件侧提醒、提示均为静态调用），把同一份 theme 注入全局配置，暗色下弹窗才是暗色
  useEffect(() => {
    ConfigProvider.config({ theme: themeConfig })
  }, [themeConfig])

  return (
    <ConfigProvider locale={antLocale} theme={themeConfig}>
      <AntApp>
        {children}
      </AntApp>
    </ConfigProvider>
  )
}

// 启动时序：读取导航配置 → 共享库注入 → 加载插件（locale/路由/导航贡献）→ 装配静态路由（插件路由为占位动态分发）→ 挂载
async function bootstrap() {
  startupMark('bootstrap 开始')
  installViewportHeightSync()
  // 必须先读完持久化导航配置再加载插件：插件注入导航项时才能保留用户已保存的排序/显隐
  await useNavConfigStore.getState().initialize()
  startupMark('导航配置加载完成')
  // 小秘书浮窗不需要插件页面：跳过插件渲染端加载，避免两个常驻小窗各跑一份插件 bundle
  const isLightWindow = window.location.hash.startsWith('#/secretary/')
  if (!isLightWindow) {
    await loadPlugins()
  }
  startupMark('插件渲染端加载完成')
  const router = buildRouter()
  startupMark('路由构建完成')

  // 插件集合变更订阅：主进程导入/启停/删除/重新扫描后广播变更，
  // 渲染端重新拉取清单并增量加载/卸载（导航/路由/视图），免整页 reload，不影响进行中的对话。
  // 重新拉取而非直接用广播载荷：需同时拿到安装清单（含停用插件），停用插件的导航排序才能保留
  window.electronAPI.plugin.onPluginsChanged(() => {
    void loadPlugins()
  })

  ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
    <React.StrictMode>
      <AppWithTheme>
        <RouterProvider router={router} />
      </AppWithTheme>
    </React.StrictMode>
  )
  startupMark('React render 调用完成')
  // 双 rAF ≈ 首次绘制完成（窗口 ready-to-show 以此为前置）
  requestAnimationFrame(() => {
    requestAnimationFrame(() => startupMark('首帧绘制完成'))
  })
}

bootstrap()
