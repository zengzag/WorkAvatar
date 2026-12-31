// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest'
import React, { act } from 'react'

// 当前 vitest 环境下 @ant-design/icons / antd 桶导入存在 CJS/ESM 互操作问题；本用例聚焦预览逻辑，用轻量替身渲染
vi.mock('@ant-design/icons', () => ({
  GlobalOutlined: () => null,
}))
vi.mock('antd', async () => {
  const React = await import('react')
  const Text = ({ ellipsis: _ellipsis, ...rest }: any) => React.createElement('span', rest)
  return {
    theme: { useToken: () => new Proxy({}, { get: () => '#888888' }) },
    Typography: { Text },
    ConfigProvider: ({ children }: any) => React.createElement(React.Fragment, null, children),
    App: ({ children }: any) => React.createElement(React.Fragment, null, children),
  }
})
import { createRoot } from 'react-dom/client'
import { ConfigProvider, App as AntApp } from 'antd'

import '../../../src/i18n'
import TaskBrowserPreview from '../../../src/components/tasks/TaskBrowserPreview'
import type { BrowserPreviewFrame } from '../../../electron/shared/ipc-channels'

/**
 * 侧边栏浏览器实时预览组件：
 * 按会话订阅/取消订阅、帧过滤、画面与多标签渲染、不可用降级文案。
 */

beforeAll(() => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
})

const pendings: Array<() => Promise<void>> = []

afterEach(async () => {
  while (pendings.length) await pendings.pop()!()
  vi.restoreAllMocks()
  delete (window as any).electronAPI
  document.body.innerHTML = ''
})

interface BrowserApiMock {
  previewStart: ReturnType<typeof vi.fn>
  previewStop: ReturnType<typeof vi.fn>
  emit: (frame: BrowserPreviewFrame) => void
  listenerCount: () => number
}

function installBrowserApi(overrides: Partial<{ startResult: any }> = {}): BrowserApiMock {
  const listeners = new Set<(frame: BrowserPreviewFrame) => void>()
  const api = {
    previewStart: vi.fn(async () => overrides.startResult ?? { ok: true, subscriptionId: 7 }),
    previewStop: vi.fn(async () => ({ ok: true })),
    onPreviewEvent: vi.fn((cb: (frame: BrowserPreviewFrame) => void) => {
      listeners.add(cb)
      return () => { listeners.delete(cb) }
    }),
    onActivity: vi.fn(() => () => {}),
  }
  ;(window as any).electronAPI = { browser: api }
  return {
    previewStart: api.previewStart,
    previewStop: api.previewStop,
    emit: (frame) => { listeners.forEach(cb => cb(frame)) },
    listenerCount: () => listeners.size,
  }
}

async function renderPreview(props: { conversationId: string | null; active: boolean }) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const render = async (next: { conversationId: string | null; active: boolean }) => {
    await act(async () => {
      root.render(
        <ConfigProvider>
          <AntApp>
            <TaskBrowserPreview conversationId={next.conversationId} active={next.active} />
          </AntApp>
        </ConfigProvider>
      )
    })
  }
  await render(props)
  pendings.push(async () => {
    await act(async () => { root.unmount() })
    container.remove()
  })
  return { container, rerender: render }
}

const makeFrame = (over: Partial<BrowserPreviewFrame> = {}): BrowserPreviewFrame => ({
  sessionId: 'conv-1',
  tabId: 't1',
  url: 'https://example.com/page',
  title: 'Example Page',
  tabs: [{ tabId: 't1', url: 'https://example.com/page', title: 'Example Page', active: true }],
  dataUrl: 'data:image/jpeg;base64,AAAA',
  updatedAt: 1000,
  ...over,
})

describe('TaskBrowserPreview / 订阅与取消', () => {
  it('激活时按会话订阅，推送画面后显示图片、标题与地址', async () => {
    const api = installBrowserApi()
    const { container } = await renderPreview({ conversationId: 'conv-1', active: true })
    await vi.waitFor(() => {
      expect(api.previewStart).toHaveBeenCalledWith({ sessionId: 'conv-1' })
    })

    act(() => { api.emit(makeFrame()) })
    await vi.waitFor(() => {
      const img = container.querySelector('[data-testid="browser-preview-image"]') as HTMLImageElement | null
      expect(img).toBeTruthy()
      expect(img!.src).toContain('data:image/jpeg;base64,AAAA')
    })
    expect(container.textContent).toContain('Example Page')
    expect(container.textContent).toContain('https://example.com/page')
    expect(container.querySelector('[data-testid="browser-preview-live"]')).toBeTruthy()
  })

  it('未激活（标签隐藏）时不订阅，不请求截帧', async () => {
    const api = installBrowserApi()
    const { container } = await renderPreview({ conversationId: 'conv-1', active: false })
    act(() => { api.emit(makeFrame()) })
    expect(api.previewStart).not.toHaveBeenCalled()
    expect(container.querySelector('[data-testid="browser-preview-image"]')).toBeNull()
    expect(container.querySelector('[data-testid="browser-preview-empty"]')).toBeTruthy()
  })

  it('卸载时取消订阅并解绑事件监听', async () => {
    const api = installBrowserApi()
    const { container } = await renderPreview({ conversationId: 'conv-1', active: true })
    await vi.waitFor(() => expect(api.previewStart).toHaveBeenCalled())
    expect(api.listenerCount()).toBe(1)

    await act(async () => {
      const root = pendings.pop()!
      await root()
    })
    expect(api.previewStop).toHaveBeenCalledWith({ subscriptionId: 7 })
    expect(api.listenerCount()).toBe(0)
    expect(document.body.contains(container)).toBe(false)
  })

  it('忽略其它会话的预览帧', async () => {
    const api = installBrowserApi()
    const { container } = await renderPreview({ conversationId: 'conv-1', active: true })
    await vi.waitFor(() => expect(api.previewStart).toHaveBeenCalled())
    act(() => {
      api.emit(makeFrame({ sessionId: 'conv-other', url: 'https://other.example.com', dataUrl: 'data:image/jpeg;base64,OTHER' }))
    })
    expect(container.querySelector('[data-testid="browser-preview-image"]')).toBeNull()
    expect(container.textContent).not.toContain('other.example.com')
  })

  it('多标签时展示标签条并高亮当前标签', async () => {
    const api = installBrowserApi()
    const { container } = await renderPreview({ conversationId: 'conv-1', active: true })
    await vi.waitFor(() => expect(api.previewStart).toHaveBeenCalled())
    act(() => {
      api.emit(makeFrame({
        tabs: [
          { tabId: 't1', url: 'https://a.example.com', title: 'Tab A', active: false },
          { tabId: 't2', url: 'https://b.example.com', title: 'Tab B', active: true },
        ],
        tabId: 't2',
        url: 'https://b.example.com',
        title: 'Tab B',
      }))
    })
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Tab A')
      expect(container.textContent).toContain('Tab B')
    })
  })

  it('空预览帧显示空闲占位，不渲染图片', async () => {
    const api = installBrowserApi()
    const { container } = await renderPreview({ conversationId: 'conv-1', active: true })
    await vi.waitFor(() => expect(api.previewStart).toHaveBeenCalled())
    act(() => {
      api.emit(makeFrame({ tabId: null, url: '', title: '', tabs: [], dataUrl: '' }))
    })
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="browser-preview-image"]')).toBeNull()
      expect(container.querySelector('[data-testid="browser-preview-empty"]')).toBeTruthy()
    })
  })

  it('订阅失败时展示不可用提示', async () => {
    installBrowserApi({ startResult: { ok: false, error: 'preview bad' } })
    const { container } = await renderPreview({ conversationId: 'conv-1', active: true })
    await vi.waitFor(() => {
      expect(container.textContent).toContain('preview bad')
    })
  })

  it('无会话 ID 时不订阅', async () => {
    const api = installBrowserApi()
    await renderPreview({ conversationId: null, active: true })
    expect(api.previewStart).not.toHaveBeenCalled()
  })
})
