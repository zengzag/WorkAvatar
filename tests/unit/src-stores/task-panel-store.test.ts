// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest'

/**
 * 任务右侧工作区面板 store：浏览器预览标签的自动唤起/手动收起抑制与既有标签行为。
 */
const { useTaskPanelStore } = await import('../../../src/stores/task-panel.store')

beforeEach(() => {
  try { localStorage.clear() } catch { /* ignore */ }
  useTaskPanelStore.getState().reset()
  useTaskPanelStore.setState({ open: false, expanded: false, browserHidden: false, tabs: [], activeTabId: null })
})

describe('task-panel.store / 浏览器预览', () => {
  it('openView(browser) 打开面板并创建浏览器标签', () => {
    useTaskPanelStore.getState().openView('browser')
    const s = useTaskPanelStore.getState()
    expect(s.open).toBe(true)
    expect(s.tabs).toHaveLength(1)
    expect(s.tabs[0].kind).toBe('browser')
    expect(s.activeTabId).toBe(s.tabs[0].id)
  })

  it('showBrowserPreview 在面板关闭时自动打开浏览器标签', () => {
    useTaskPanelStore.getState().showBrowserPreview()
    const s = useTaskPanelStore.getState()
    expect(s.open).toBe(true)
    expect(s.tabs.some(tab => tab.kind === 'browser')).toBe(true)
    expect(s.activeTabId).toBe(s.tabs.find(tab => tab.kind === 'browser')!.id)
  })

  it('用户关闭浏览器标签后本次会话不再自动唤起，手动打开可恢复', () => {
    useTaskPanelStore.getState().showBrowserPreview()
    const browserTab = useTaskPanelStore.getState().tabs.find(tab => tab.kind === 'browser')!
    useTaskPanelStore.getState().closeTab(browserTab.id)
    expect(useTaskPanelStore.getState().tabs).toHaveLength(0)
    expect(useTaskPanelStore.getState().browserHidden).toBe(true)

    useTaskPanelStore.getState().showBrowserPreview()
    expect(useTaskPanelStore.getState().tabs).toHaveLength(0)

    useTaskPanelStore.getState().openView('browser')
    expect(useTaskPanelStore.getState().browserHidden).toBe(false)
    expect(useTaskPanelStore.getState().tabs.some(tab => tab.kind === 'browser')).toBe(true)

    // 手动重新打开后，再次自动唤起正常
    useTaskPanelStore.getState().closePanel()
    useTaskPanelStore.getState().showBrowserPreview()
    expect(useTaskPanelStore.getState().open).toBe(false)
    useTaskPanelStore.getState().openPanel()
    expect(useTaskPanelStore.getState().open).toBe(true)
    expect(useTaskPanelStore.getState().browserHidden).toBe(false)
  })

  it('用户关闭整个面板后不自动唤起，手动展开后恢复', () => {
    useTaskPanelStore.getState().showBrowserPreview()
    useTaskPanelStore.getState().closePanel()
    expect(useTaskPanelStore.getState().open).toBe(false)
    expect(useTaskPanelStore.getState().browserHidden).toBe(true)

    useTaskPanelStore.getState().showBrowserPreview()
    expect(useTaskPanelStore.getState().open).toBe(false)

    useTaskPanelStore.getState().openPanel()
    expect(useTaskPanelStore.getState().browserHidden).toBe(false)
    useTaskPanelStore.getState().showBrowserPreview()
    expect(useTaskPanelStore.getState().open).toBe(true)
  })

  it('reset（切换任务）清空标签并解除手动收起标记', () => {
    useTaskPanelStore.getState().showBrowserPreview()
    const browserTab = useTaskPanelStore.getState().tabs.find(tab => tab.kind === 'browser')!
    useTaskPanelStore.getState().closeTab(browserTab.id)
    expect(useTaskPanelStore.getState().browserHidden).toBe(true)

    useTaskPanelStore.getState().reset()
    expect(useTaskPanelStore.getState().tabs).toHaveLength(0)
    expect(useTaskPanelStore.getState().activeTabId).toBeNull()
    expect(useTaskPanelStore.getState().browserHidden).toBe(false)

    useTaskPanelStore.getState().showBrowserPreview()
    expect(useTaskPanelStore.getState().tabs.some(tab => tab.kind === 'browser')).toBe(true)
  })

  it('普通标签（文件/终端/预览）仍按原有逻辑激活与切换', () => {
    const store = useTaskPanelStore.getState()
    store.openView('files')
    store.openView('terminal')
    const s1 = useTaskPanelStore.getState()
    expect(s1.tabs.map(tab => tab.kind)).toEqual(['files', 'terminal'])
    expect(s1.tabs.find(tab => tab.id === s1.activeTabId)?.kind).toBe('terminal')

    const filesTab = s1.tabs[0]
    useTaskPanelStore.getState().setActiveTab(filesTab.id)
    expect(useTaskPanelStore.getState().activeTabId).toBe(filesTab.id)

    useTaskPanelStore.getState().closeTab(filesTab.id)
    const s2 = useTaskPanelStore.getState()
    expect(s2.tabs.map(tab => tab.kind)).toEqual(['terminal'])
    expect(s2.activeTabId).toBe(s2.tabs[0].id)
    expect(s2.browserHidden).toBe(false)
  })
})
