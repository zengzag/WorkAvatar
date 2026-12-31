/**
 * browser 工具 + BrowserService 单元测试。
 * 用 FakeWindow 替代 Electron BrowserWindow，验证导航、快照、交互事件、截图、脚本执行与会话隔离。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const h = vi.hoisted(() => {
  const windows: any[] = []
  const state = {
    executeJavaScriptImpl: null as null | ((script: string) => any),
    jpeg: Buffer.from('fake-jpeg'),
  }

  class FakeWindow {
    destroyed = false
    options: any
    url = 'about:blank'
    title = ''
    listeners: Record<string, any[]> = {}
    webContents: any

    constructor(options?: any) {
      this.options = options
      const listeners: Record<string, any[]> = {}
      const wc: any = {
        session: {
          setPermissionRequestHandler: vi.fn(),
          setPermissionCheckHandler: vi.fn(),
          on: vi.fn(),
        },
        on(ev: string, cb: any) { (listeners[ev] ||= []).push(cb); return wc },
        once(ev: string, cb: any) {
          const wrap = (...a: any[]) => { wc.removeListener(ev, wrap); cb(...a) }
          ;(listeners[ev] ||= []).push(wrap)
          return wc
        },
        removeListener(ev: string, cb: any) {
          listeners[ev] = (listeners[ev] || []).filter(x => x !== cb)
          return wc
        },
        emit(ev: string, ...a: any[]) { (listeners[ev] || []).slice().forEach(cb => cb(...a)) },
        setAudioMuted: vi.fn(),
        setWindowOpenHandler: vi.fn(),
        getURL: vi.fn(() => this.url),
        getTitle: vi.fn(() => this.title),
        canGoBack: vi.fn(() => false),
        canGoForward: vi.fn(() => false),
        goBack: vi.fn(),
        goForward: vi.fn(),
        reload: vi.fn(),
        executeJavaScript: vi.fn(async (script: string) => {
          if (state.executeJavaScriptImpl) return state.executeJavaScriptImpl(script)
          return null
        }),
        sendInputEvent: vi.fn(),
        debugger: {
          isAttached: vi.fn(() => false),
          attach: vi.fn(async () => {}),
          sendCommand: vi.fn(async () => ({})),
        },
        insertText: vi.fn(async () => {}),
        capturePage: vi.fn(async () => ({
          isEmpty: () => false,
          getSize: () => ({ width: 1280, height: 800 }),
          resize: () => ({
            toJPEG: () => state.jpeg,
            toPNG: () => Buffer.from('fake-png'),
          }),
          toJPEG: () => state.jpeg,
          toPNG: () => Buffer.from('fake-png'),
        })),
      }
      this.webContents = wc
      windows.push(this)
    }

    loadURL = vi.fn(async (url: string) => {
      this.url = url
      this.title = 'Example'
      this.webContents.emit('did-finish-load')
    })

    isDestroyed() { return this.destroyed }
    destroy = vi.fn(() => {
      this.destroyed = true
      this.emit('closed')
    })
    on(ev: string, cb: any) { (this.listeners[ev] ||= []).push(cb); return this }
    emit(ev: string, ...a: any[]) { (this.listeners[ev] || []).slice().forEach(cb => cb(...a)) }
  }

  return { FakeWindow, windows, state }
})

vi.mock('electron', () => ({ BrowserWindow: h.FakeWindow }))

vi.mock('../../../electron/main/services/attachment.service', () => ({
  default: {
    getInstance: () => ({
      saveDataUrlWithLlmVariant: vi.fn(async () => 'wa-attachment://local/deadbeef.png'),
    }),
  },
}))

const { browserTool } = await import('../../../electron/main/services/agent/tools/browser.tool')
const {
  BrowserService,
  isAllowedBrowserUrl,
  buildSnapshotScript,
  buildResolvePointScript,
  buildFocusScript,
  buildWaitScript,
  buildEvaluateScript,
} = await import('../../../electron/main/services/browser.service')

const run = (args: any, sessionId = 'conv-1') => browserTool.handler!(args, { sessionId }) as Promise<any>

beforeEach(() => {
  h.windows.length = 0
  h.state.executeJavaScriptImpl = null
  h.state.jpeg = Buffer.from('fake-jpeg')
  ;(BrowserService as any).instance = null
})

afterEach(() => {
  const instance = (BrowserService as any).instance as BrowserService | null
  instance?.dispose()
  ;(BrowserService as any).instance = null
})

describe('browser 工具 / URL 白名单', () => {
  it('仅允许 http/https 与 about:blank', () => {
    expect(isAllowedBrowserUrl('https://example.com')).toBe(true)
    expect(isAllowedBrowserUrl('http://localhost:3000/app')).toBe(true)
    expect(isAllowedBrowserUrl('about:blank')).toBe(true)
    expect(isAllowedBrowserUrl('file:///C:/Windows/win.ini')).toBe(false)
    expect(isAllowedBrowserUrl('javascript:alert(1)')).toBe(false)
    expect(isAllowedBrowserUrl('ftp://example.com')).toBe(false)
    expect(isAllowedBrowserUrl('not a url')).toBe(false)
  })

  it('拒绝非法 URL 且不创建窗口', async () => {
    const res = await run({ action: 'navigate', url: 'file:///etc/passwd' })
    expect(res.success).toBe(false)
    expect(res.error).toContain('http/https')
    expect(h.windows).toHaveLength(0)
  })

  it('未知动作返回可用动作列表', async () => {
    const res = await run({ action: 'teleport' })
    expect(res.success).toBe(false)
    expect(res.error).toContain('可用动作')
  })
})

describe('browser 工具 / 页面脚本生成', () => {
  it('生成的注入脚本语法有效', () => {
    expect(() => new Function(buildSnapshotScript(20, false))).not.toThrow()
    expect(() => new Function(buildResolvePointScript('e1'))).not.toThrow()
    expect(() => new Function(buildFocusScript(undefined, '#q', true))).not.toThrow()
    expect(() => new Function(buildWaitScript('#done'))).not.toThrow()
    expect(() => new Function(buildWaitScript(undefined, 'hello'))).not.toThrow()
    expect(() => new Function(buildEvaluateScript('document.title'))).not.toThrow()
    expect(buildSnapshotScript(20, false)).toContain('__waBrowserRefs')
  })
})

describe('browser 工具 / 导航与会话', () => {
  it('open 创建隐藏的沙箱窗口并返回页面状态', async () => {
    const res = await run({ action: 'open', url: 'https://example.com/page' })
    expect(res.success).toBe(true)
    expect(res.output).toContain('URL: https://example.com/page')
    expect(res.output).toContain('Title: Example')
    expect(h.windows).toHaveLength(1)
    expect(h.windows[0].options.show).toBe(false)
    expect(h.windows[0].options.webPreferences).toMatchObject({
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    })
    expect(h.windows[0].loadURL).toHaveBeenCalledWith('https://example.com/page')
  })

  it('navigate 缺少 url 时报错', async () => {
    const res = await run({ action: 'navigate' })
    expect(res.success).toBe(false)
    expect(res.error).toContain('url')
  })

  it('不同会话的标签页互相隔离', async () => {
    await run({ action: 'open', url: 'https://a.example.com' }, 'conv-1')
    await run({ action: 'open', url: 'https://b.example.com' }, 'conv-2')
    expect(h.windows).toHaveLength(2)

    const tabs1 = await run({ action: 'tabs' }, 'conv-1')
    expect(tabs1.output).toContain('https://a.example.com')
    expect(tabs1.output).not.toContain('https://b.example.com')

    const tabs2 = await run({ action: 'tabs' }, 'conv-2')
    expect(tabs2.output).toContain('https://b.example.com')
    expect(tabs2.output).not.toContain('https://a.example.com')
  })

  it('navigate 无标签页时自动创建标签页', async () => {
    const res = await run({ action: 'navigate', url: 'https://example.com/x' })
    expect(res.success).toBe(true)
    expect(h.windows).toHaveLength(1)
    expect(h.windows[0].loadURL).toHaveBeenCalledWith('https://example.com/x')
  })
})

describe('browser 工具 / 快照与交互', () => {
  it('snapshot 格式化可交互元素与语义 DOM', async () => {
    h.state.executeJavaScriptImpl = (script) => {
      if (script.includes('__waBrowserRefs')) {
        return {
          url: 'https://example.com/',
          title: 'Example',
          elements: [
            { ref: 'e1', tag: 'a', role: 'link', name: 'More', href: 'https://iana.org' },
            { ref: 'e2', tag: 'input', role: 'textbox', placeholder: 'Search' },
          ],
          dom: [{ tag: 'h1', depth: 1, text: 'Example Domain' }],
          truncated: false,
          domTruncated: false,
        }
      }
      return null
    }
    await run({ action: 'open', url: 'https://example.com/' })
    const res = await run({ action: 'snapshot' })
    expect(res.success).toBe(true)
    expect(res.output).toContain('Interactive elements (2)')
    expect(res.output).toContain('[e1] link "More" href="https://iana.org"')
    expect(res.output).toContain('[e2] textbox placeholder="Search"')
    expect(res.output).toContain('h1: Example Domain')
  })

  it('click 按 ref 解析坐标并发送鼠标事件', async () => {
    await run({ action: 'open', url: 'https://example.com/' })
    h.state.executeJavaScriptImpl = (script) => {
      if (script.includes('scrollIntoView')) return { cx: 120, cy: 80, width: 60, height: 20 }
      return null
    }
    const res = await run({ action: 'click', ref: 'e1' })
    expect(res.success).toBe(true)
    expect(res.output).toContain('Clicked [e1] at (120,80)')
    const events = h.windows[0].webContents.debugger.sendCommand.mock.calls
      .filter((c: any[]) => c[0] === 'Input.dispatchMouseEvent')
      .map((c: any[]) => c[1])
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'mousePressed', x: 120, y: 80, button: 'left', clickCount: 1 }),
      expect.objectContaining({ type: 'mouseReleased', x: 120, y: 80, button: 'left', clickCount: 1 }),
    ]))
  })

  it('click 双击使用 clickCount=2', async () => {
    await run({ action: 'open', url: 'https://example.com/' })
    const res = await run({ action: 'click', x: 10, y: 20, double: true })
    expect(res.success).toBe(true)
    const events = h.windows[0].webContents.debugger.sendCommand.mock.calls
      .filter((c: any[]) => c[0] === 'Input.dispatchMouseEvent')
      .map((c: any[]) => c[1])
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'mousePressed', x: 10, y: 20, clickCount: 2 }),
    ]))
  })

  it('CDP 不可用时回退 Electron 原生输入事件', async () => {
    await run({ action: 'open', url: 'https://example.com/' })
    const wc = h.windows[0].webContents
    wc.debugger.attach.mockRejectedValueOnce(new Error('attach failed'))
    wc.sendInputEvent.mockClear()
    const res = await run({ action: 'click', x: 30, y: 40 })
    expect(res.success).toBe(true)
    const types = wc.sendInputEvent.mock.calls.map((c: any[]) => c[0].type)
    expect(types).toEqual(expect.arrayContaining(['mouseDown', 'mouseUp']))
  })

  it('click 找不到 ref 时返回恢复提示', async () => {
    await run({ action: 'open', url: 'https://example.com/' })
    h.state.executeJavaScriptImpl = () => ({ error: 'not_found' })
    const res = await run({ action: 'click', ref: 'e9' })
    expect(res.success).toBe(false)
    expect(res.error).toContain('未找到目标元素')
    expect(res.error).toContain('snapshot')
  })

  it('type 聚焦、清空并插入文本', async () => {
    await run({ action: 'open', url: 'https://example.com/' })
    let seenScript = ''
    h.state.executeJavaScriptImpl = (script) => {
      seenScript = script
      return { ok: true, editable: true, tag: 'input' }
    }
    const res = await run({ action: 'type', ref: 'e2', text: 'hello', clear: true })
    expect(res.success).toBe(true)
    expect(seenScript).toContain('HTMLInputElement')
    expect(h.windows[0].webContents.insertText).toHaveBeenCalledWith('hello')
  })

  it('type 目标不可编辑时报错', async () => {
    await run({ action: 'open', url: 'https://example.com/' })
    h.state.executeJavaScriptImpl = () => ({ ok: true, editable: false, tag: 'div' })
    const res = await run({ action: 'type', ref: 'e1', text: 'x' })
    expect(res.success).toBe(false)
    expect(res.error).toContain('不可编辑')
  })

  it('press 映射按键与修饰键', async () => {
    await run({ action: 'open', url: 'https://example.com/' })
    const wc = h.windows[0].webContents
    const keyEvents = () => wc.debugger.sendCommand.mock.calls
      .filter((c: any[]) => c[0] === 'Input.dispatchKeyEvent')
      .map((c: any[]) => c[1])

    let res = await run({ action: 'press', key: 'Enter' })
    expect(res.success).toBe(true)
    let events = keyEvents()
    expect(events).toEqual([
      expect.objectContaining({ type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }),
      expect.objectContaining({ type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }),
    ])

    wc.debugger.sendCommand.mockClear()
    res = await run({ action: 'press', key: 'a', modifiers: ['ctrl'] })
    expect(res.success).toBe(true)
    events = keyEvents()
    expect(events.map((e: any) => e.type)).toEqual(['keyDown', 'keyUp'])
    expect(events[0]).toMatchObject({ key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 })
    expect(events[0].text).toBeUndefined()
  })

  it('scroll 发送滚轮事件', async () => {
    await run({ action: 'open', url: 'https://example.com/' })
    const wc = h.windows[0].webContents
    const res = await run({ action: 'scroll', delta_y: 400 })
    expect(res.success).toBe(true)
    const wheel = wc.debugger.sendCommand.mock.calls
      .filter((c: any[]) => c[0] === 'Input.dispatchMouseEvent')
      .map((c: any[]) => c[1])
      .find((p: any) => p.type === 'mouseWheel')
    expect(wheel).toMatchObject({ x: 640, y: 400, deltaX: 0, deltaY: 400 })
  })
})

describe('browser 工具 / 截图、脚本、等待与关闭', () => {
  it('screenshot 返回附件引用与图片数据', async () => {
    await run({ action: 'open', url: 'https://example.com/' })
    const res = await run({ action: 'screenshot' })
    expect(res.success).toBe(true)
    expect(res.output).toContain('Screenshot captured')
    expect(res.images).toEqual(['wa-attachment://local/deadbeef.png'])
    expect(h.windows[0].webContents.capturePage).toHaveBeenCalled()
  })

  it('eval 执行页面表达式并返回结果', async () => {
    await run({ action: 'open', url: 'https://example.com/' })
    let seenScript = ''
    h.state.executeJavaScriptImpl = (script) => {
      seenScript = script
      return { ok: true, kind: 'json', data: '"Example Domain"' }
    }
    const res = await run({ action: 'eval', expression: 'document.title' })
    expect(res.success).toBe(true)
    expect(res.output).toContain('"Example Domain"')
    expect(seenScript).toContain('document.title')
  })

  it('eval 页面脚本异常时返回失败', async () => {
    await run({ action: 'open', url: 'https://example.com/' })
    h.state.executeJavaScriptImpl = () => ({ ok: false, message: 'boom' })
    const res = await run({ action: 'eval', expression: 'bad()' })
    expect(res.success).toBe(false)
    expect(res.error).toContain('boom')
  })

  it('wait 轮询条件直到满足', async () => {
    await run({ action: 'open', url: 'https://example.com/' })
    let polls = 0
    h.state.executeJavaScriptImpl = (script) => {
      if (script.includes('querySelector')) {
        polls++
        return { met: polls >= 2 }
      }
      return null
    }
    const res = await run({ action: 'wait', selector: '#done', timeout_ms: 2000 })
    expect(res.success).toBe(true)
    expect(polls).toBeGreaterThanOrEqual(2)
  })

  it('tabs 与 close 管理多个标签页', async () => {
    await run({ action: 'open', url: 'https://a.example.com' })
    await run({ action: 'open', url: 'https://b.example.com' })

    let res = await run({ action: 'tabs' })
    expect(res.output).toContain('t1')
    expect(res.output).toContain('t2 (active)')

    res = await run({ action: 'close' })
    expect(res.success).toBe(true)
    expect(res.output).toContain('Closed tab t2')
    expect(h.windows[1].destroy).toHaveBeenCalled()

    res = await run({ action: 'tabs' })
    expect(res.output).toContain('t1 (active)')
    expect(res.output).not.toContain('t2')
  })
})

describe('browser 工具 / 实时预览与活动通知', () => {
  const tick = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms))

  it('subscribePreview 立即推送预览帧，取消订阅后不再推送', async () => {
    const svc = BrowserService.getInstance()
    const frames: any[] = []
    svc.setPreviewFrameListener((sessionId, frame) => frames.push({ sessionId, frame }))
    await run({ action: 'open', url: 'https://example.com/preview' })

    const unsubscribe = svc.subscribePreview('conv-1')
    await tick()
    expect(frames.length).toBeGreaterThanOrEqual(1)
    const first = frames[frames.length - 1]
    expect(first.sessionId).toBe('conv-1')
    expect(first.frame.url).toBe('https://example.com/preview')
    expect(first.frame.title).toBe('Example')
    expect(first.frame.tabId).toBe('t1')
    expect(first.frame.tabs).toEqual([
      { tabId: 't1', url: 'https://example.com/preview', title: 'Example', active: true },
    ])
    expect(first.frame.dataUrl.startsWith('data:image/jpeg;base64,')).toBe(true)

    const countAfterStart = frames.length
    unsubscribe()
    h.state.jpeg = Buffer.from('after-unsubscribe')
    await tick(520)
    expect(frames.length).toBe(countAfterStart)
  })

  it('相同画面不重复推送，页面状态或画面变化时推送新帧', async () => {
    const svc = BrowserService.getInstance()
    const frames: any[] = []
    svc.setPreviewFrameListener((_sid, frame) => frames.push(frame))
    await run({ action: 'open', url: 'https://example.com/' })
    const unsubscribe = svc.subscribePreview('conv-1')
    await tick()
    const initialCount = frames.length
    expect(initialCount).toBe(1)

    await (svc as any).capturePreviewFrame('conv-1')
    expect(frames.length).toBe(initialCount)

    h.state.jpeg = Buffer.from('frame-2')
    await (svc as any).capturePreviewFrame('conv-1')
    expect(frames.length).toBe(initialCount + 1)
    expect(frames[frames.length - 1].dataUrl).toContain(Buffer.from('frame-2').toString('base64'))

    h.windows[0].title = 'Changed'
    await (svc as any).capturePreviewFrame('conv-1')
    expect(frames[frames.length - 1].title).toBe('Changed')
    unsubscribe()
  })

  it('未打开页面时推送空预览帧，打开后推送真实画面', async () => {
    const svc = BrowserService.getInstance()
    const frames: any[] = []
    svc.setPreviewFrameListener((_sid, frame) => frames.push(frame))

    const unsubscribe = svc.subscribePreview('conv-empty')
    await tick()
    expect(frames[0]).toMatchObject({ sessionId: 'conv-empty', tabId: null, url: '', tabs: [], dataUrl: '' })

    await svc.openTab('conv-empty', 'https://example.com/later', 5000)
    await (svc as any).capturePreviewFrame('conv-empty')
    const last = frames[frames.length - 1]
    expect(last.url).toBe('https://example.com/later')
    expect(last.dataUrl.startsWith('data:image/jpeg;base64,')).toBe(true)
    unsubscribe()
  })

  it('多个订阅共享会话截帧，全部取消后停止', async () => {
    const svc = BrowserService.getInstance()
    const frames: any[] = []
    svc.setPreviewFrameListener((_sid, frame) => frames.push(frame))
    await run({ action: 'open', url: 'https://example.com/' })

    const off1 = svc.subscribePreview('conv-1')
    const off2 = svc.subscribePreview('conv-1')
    await tick()
    expect(frames.length).toBeGreaterThanOrEqual(1)
    const before = frames.length
    off1()
    h.state.jpeg = Buffer.from('frame-shared')
    await (svc as any).capturePreviewFrame('conv-1')
    expect(frames.length).toBe(before + 1)
    const afterOff1 = frames.length
    off2()
    h.state.jpeg = Buffer.from('frame-after-all-off')
    await tick(520)
    expect(frames.length).toBe(afterOff1)
  })

  it('浏览器动作触发活动事件与页面信息', async () => {
    const svc = BrowserService.getInstance()
    const activities: any[] = []
    svc.setActivityListener((event) => activities.push(event))

    await run({ action: 'open', url: 'https://example.com/act' })
    await run({ action: 'click', x: 10, y: 20 })

    expect(activities[0]).toMatchObject({
      sessionId: 'conv-1',
      action: 'open',
      url: 'https://example.com/act',
      title: 'Example',
    })
    expect(activities.some(a => a.action === 'click')).toBe(true)
  })

  it('关闭最后一个标签页后推送空预览帧', async () => {
    const svc = BrowserService.getInstance()
    const frames: any[] = []
    svc.setPreviewFrameListener((_sid, frame) => frames.push(frame))
    await run({ action: 'open', url: 'https://example.com/' })
    const unsubscribe = svc.subscribePreview('conv-1')
    await tick()
    expect(frames[frames.length - 1].dataUrl).not.toBe('')

    svc.closeTab('conv-1')
    await (svc as any).capturePreviewFrame('conv-1')
    expect(frames[frames.length - 1]).toMatchObject({ tabId: null, url: '', tabs: [], dataUrl: '' })
    unsubscribe()
  })
})
