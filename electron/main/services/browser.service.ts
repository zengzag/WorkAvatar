import { BrowserWindow } from 'electron'
import crypto from 'crypto'
import { createLogger } from './logger'
import type {
  BrowserActivityEvent,
  BrowserPreviewFrame,
  BrowserPreviewTabInfo,
} from '../../shared/channels/browser'

const logger = createLogger('Browser')

const BROWSER_PARTITION = 'persist:workavatar-browser'
const VIEWPORT = { width: 1280, height: 800 }
const DEFAULT_NAV_TIMEOUT_MS = 15000
const DEFAULT_SNAPSHOT_MAX_ELEMENTS = 150
const SNAPSHOT_MAX_ELEMENTS_LIMIT = 400
const SNAPSHOT_MAX_DOM_NODES = 300
const MAX_TABS_PER_SESSION = 8
const SESSION_IDLE_MS = 30 * 60 * 1000
const CLEANUP_INTERVAL_MS = 60 * 1000
const MAX_EVAL_OUTPUT_CHARS = 20000
const DEFAULT_WAIT_MS = 500
const MAX_WAIT_MS = 15000
/** 实时预览截帧间隔（毫秒） */
const PREVIEW_INTERVAL_MS = 450
/** 预览图最长边像素：面板宽度有限，缩放后显著减小 IPC 负载 */
const PREVIEW_MAX_WIDTH = 720
const PREVIEW_JPEG_QUALITY = 68

export type BrowserTabState = BrowserPreviewTabInfo

export interface BrowserPageState {
  tabId: string | null
  url: string
  title: string
  canGoBack: boolean
  canGoForward: boolean
  tabs: BrowserTabState[]
}

export interface BrowserSnapshotElement {
  ref: string
  tag: string
  role?: string
  name?: string
  text?: string
  value?: string
  placeholder?: string
  href?: string
  type?: string
  disabled?: boolean
  checked?: boolean
}

export interface BrowserSnapshotDomNode {
  tag: string
  depth: number
  ref?: string
  role?: string
  name?: string
  text?: string
}

export interface BrowserSnapshotResult {
  url: string
  title: string
  elements: BrowserSnapshotElement[]
  dom: BrowserSnapshotDomNode[]
  truncated: boolean
  domTruncated: boolean
}

export interface BrowserClickOptions {
  tabId?: string
  ref?: string
  selector?: string
  x?: number
  y?: number
  button?: 'left' | 'right' | 'middle'
  double?: boolean
}

export interface BrowserTypeOptions {
  tabId?: string
  ref?: string
  selector?: string
  text: string
  clear?: boolean
}

export interface BrowserScrollOptions {
  tabId?: string
  ref?: string
  selector?: string
  deltaX?: number
  deltaY?: number
  x?: number
  y?: number
}

interface BrowserTab {
  id: string
  window: BrowserWindow
}

interface BrowserSession {
  key: string
  tabs: Map<string, BrowserTab>
  activeTabId: string | null
  nextTabSeq: number
  lastUsedAt: number
}

/** 浏览器导航白名单：仅 http/https 与精确的 about:blank */
export function isAllowedBrowserUrl(rawUrl: string): boolean {
  if (rawUrl === 'about:blank') return true
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function buildElementLookup(ref?: string, selector?: string): string | null {
  if (ref) {
    return `(window.__waBrowserRefs && window.__waBrowserRefs.get(${JSON.stringify(ref)}))`
  }
  if (selector) {
    return `document.querySelector(${JSON.stringify(selector)})`
  }
  return null
}

/** 页面内快照脚本：可交互元素分配 ref（e1、e2…）并挂到 window.__waBrowserRefs，同时返回有界语义 DOM */
export function buildSnapshotScript(maxElements?: number, includeHidden?: boolean): string {
  const max = Math.max(1, Math.min(Math.floor(maxElements || DEFAULT_SNAPSHOT_MAX_ELEMENTS), SNAPSHOT_MAX_ELEMENTS_LIMIT))
  const hidden = includeHidden === true
  return (
    '(function(){' +
    'var MAX=' + String(max) + ';var DOM_MAX=' + String(SNAPSHOT_MAX_DOM_NODES) + ';var INCLUDE_HIDDEN=' + String(hidden) + ';' +
    "var ACTION_SEL='a[href],button,input,textarea,select,[role],[onclick],[tabindex],summary,label,[contenteditable]';" +
    "var DOM_SEL='h1,h2,h3,h4,h5,h6,p,li,blockquote,pre,table,th,td,caption,img[alt],article,nav,header,footer,main,aside,form,figcaption,dt,dd';" +
    'function isHidden(el){try{var st=window.getComputedStyle(el);if(!st)return false;if(st.display==="none"||st.visibility==="hidden"||st.opacity==="0")return true;var r=el.getBoundingClientRect();if(r.width<=0&&r.height<=0)return true;return false;}catch(e){return false;}}' +
    'function clean(v,n){return String(v==null?"":v).replace(/\\s+/g," ").trim().slice(0,n);}' +
    'function accName(el){var n=el.getAttribute("aria-label")||el.getAttribute("alt")||el.getAttribute("title")||el.getAttribute("placeholder")||"";if(!n){n=el.innerText||el.textContent||"";}return clean(n,100);}' +
    'function implicitRole(el,tag){if(tag==="a"&&el.getAttribute("href")!=null)return "link";if(tag==="button")return "button";if(tag==="select")return "combobox";if(tag==="textarea")return "textbox";if(tag==="summary")return "button";if(tag==="input"){var ty=(el.getAttribute("type")||"text").toLowerCase();if(ty==="checkbox")return "checkbox";if(ty==="radio")return "radio";if(ty==="button"||ty==="submit"||ty==="reset")return "button";if(ty==="search")return "searchbox";return "textbox";}return "";}' +
    'function semanticText(el,tag){if(!/^(h[1-6]|p|li|dt|dd|blockquote|pre|caption|th|td|figcaption)$/.test(tag))return "";return clean(el.innerText||el.textContent||"",200);}' +
    'function depthOf(el){var d=0;var p=el.parentElement;while(p&&p!==document.body){d++;p=p.parentElement;}return d;}' +
    'try{window.__waBrowserRefs=new Map();}catch(e){window.__waBrowserRefs=null;}' +
    'var refOf=(typeof WeakMap!=="undefined")?new WeakMap():null;' +
    'var nodes=document.querySelectorAll(ACTION_SEL);var elements=[];var truncated=false;var count=0;' +
    'for(var i=0;i<nodes.length;i++){var el=nodes[i];if(!INCLUDE_HIDDEN&&isHidden(el))continue;if(count>=MAX){truncated=true;break;}count++;var ref="e"+count;if(window.__waBrowserRefs)window.__waBrowserRefs.set(ref,el);if(refOf)refOf.set(el,ref);' +
    'var tag=el.tagName.toLowerCase();var out={ref:ref,tag:tag};var role=el.getAttribute("role")||implicitRole(el,tag);if(role)out.role=role;' +
    'var name=accName(el);if(name)out.name=name;var text=clean(el.innerText||"",100);if(text&&text!==name)out.text=text;' +
    'if((tag==="input"||tag==="textarea"||tag==="select")&&el.value!=null&&el.value!=="")out.value=clean(el.value,100);' +
    'var ph=el.getAttribute("placeholder");if(ph)out.placeholder=clean(ph,80);' +
    'if(tag==="a"&&el.href)out.href=String(el.href).slice(0,240);' +
    'var ty=el.getAttribute("type");if(ty)out.type=clean(ty,20);' +
    'if(el.disabled===true)out.disabled=true;if(tag==="input"&&(el.type==="checkbox"||el.type==="radio"))out.checked=el.checked===true;' +
    'elements.push(out);}' +
    'var domNodes=document.querySelectorAll(DOM_SEL);var dom=[];var domTruncated=false;' +
    'for(var di=0;di<domNodes.length;di++){var de=domNodes[di];if(!INCLUDE_HIDDEN&&isHidden(de))continue;if(dom.length>=DOM_MAX){domTruncated=true;break;}' +
    'var dtag=de.tagName.toLowerCase();var dn={tag:dtag,depth:depthOf(de)};if(refOf){var dref=refOf.get(de);if(dref)dn.ref=dref;}' +
    'var drole=de.getAttribute("role")||implicitRole(de,dtag);if(drole)dn.role=drole;' +
    'var dname=clean(de.getAttribute("aria-label")||de.getAttribute("alt")||de.getAttribute("title")||"",120);if(dname)dn.name=dname;' +
    'var dtext=semanticText(de,dtag);if(dtext)dn.text=dtext;dom.push(dn);}' +
    'return {url:location.href,title:document.title,elements:elements,dom:dom,truncated:truncated,domTruncated:domTruncated};' +
    '})()'
  )
}

/** 解析 ref/selector 到元素并滚动进视口，返回中心点坐标（视口 CSS px） */
export function buildResolvePointScript(ref?: string, selector?: string): string {
  const lookup = buildElementLookup(ref, selector)
  if (!lookup) return ''
  return (
    '(function(){var el=' + lookup + ';if(!el)return {error:"not_found"};if(!el.isConnected)return {error:"stale"};' +
    'try{el.scrollIntoView({block:"center",inline:"center"});}catch(e){}' +
    'var r=el.getBoundingClientRect();return {cx:Math.round(r.left+r.width/2),cy:Math.round(r.top+r.height/2),width:Math.round(r.width),height:Math.round(r.height)};})()'
  )
}

/** 聚焦输入目标并按需清空内容 */
export function buildFocusScript(ref?: string, selector?: string, clear?: boolean): string {
  const lookup = buildElementLookup(ref, selector)
  if (!lookup) return ''
  return (
    '(function(){var el=' + lookup + ';if(!el)return {error:"not_found"};if(!el.isConnected)return {error:"stale"};' +
    'try{el.scrollIntoView({block:"center",inline:"center"});}catch(e){}try{el.focus();}catch(e){}' +
    'var tag=(el.tagName||"").toLowerCase();var editable=(tag==="input"||tag==="textarea"||el.isContentEditable===true);' +
    (clear === true
      ? 'if(tag==="input"||tag==="textarea"){var proto=tag==="input"?window.HTMLInputElement.prototype:window.HTMLTextAreaElement.prototype;var d=Object.getOwnPropertyDescriptor(proto,"value");if(d&&d.set)d.set.call(el,"");else el.value="";}else if(el.isContentEditable){el.textContent="";}try{el.dispatchEvent(new Event("input",{bubbles:true}));}catch(e){}'
      : '') +
    'return {ok:true,editable:editable,tag:tag};})()'
  )
}

/** 等待条件脚本：selector 可见或页面文本包含指定字符串 */
export function buildWaitScript(selector?: string, text?: string): string {
  if (selector) {
    return (
      '(function(){var el=document.querySelector(' + JSON.stringify(selector) + ');if(!el)return {met:false};' +
      'var r=el.getBoundingClientRect();var st=window.getComputedStyle(el);' +
      'return {met:st.display!=="none"&&st.visibility!=="hidden"&&(r.width>0||r.height>0)};})()'
    )
  }
  return (
    '(function(){var t=(document.body&&document.body.innerText)||"";return {met:t.indexOf(' + JSON.stringify(text || '') + ')!==-1};})()'
  )
}

/** 在页面上下文执行表达式并安全序列化结果 */
export function buildEvaluateScript(expression: string): string {
  return (
    '(function(){try{var v=(function(){return (' + expression + ');})();' +
    'if(v===undefined)return {ok:true,kind:"undefined"};' +
    'var s;try{s=JSON.stringify(v);}catch(e){return {ok:true,kind:"str",data:String(v)};}' +
    'if(s===undefined)return {ok:true,kind:"str",data:String(v)};return {ok:true,kind:"json",data:s};' +
    '}catch(e){return {ok:false,message:String((e&&e.message)||e)};}})()'
  )
}

const KEY_CODE_MAP: Record<string, string> = {
  enter: 'Enter',
  return: 'Enter',
  tab: 'Tab',
  esc: 'Escape',
  escape: 'Escape',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  arrowup: 'Up',
  up: 'Up',
  arrowdown: 'Down',
  down: 'Down',
  arrowleft: 'Left',
  left: 'Left',
  arrowright: 'Right',
  right: 'Right',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  space: 'Space',
}

const MODIFIER_MAP: Record<string, 'shift' | 'control' | 'alt' | 'meta'> = {
  ctrl: 'control',
  control: 'control',
  shift: 'shift',
  alt: 'alt',
  option: 'alt',
  meta: 'meta',
  cmd: 'meta',
  command: 'meta',
}

function normalizeKeyCode(key: string): string {
  const trimmed = String(key || '').trim()
  if (!trimmed) return ''
  const mapped = KEY_CODE_MAP[trimmed.toLowerCase()]
  if (mapped) return mapped
  return trimmed.length === 1 ? trimmed : trimmed.charAt(0).toUpperCase() + trimmed.slice(1)
}

interface CdpKeyDef {
  key: string
  code: string
  vk: number
  text?: string
}

const CDP_KEY_MAP: Record<string, CdpKeyDef> = {
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  del: { key: 'Delete', code: 'Delete', vk: 46 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  up: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  down: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  right: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
}

function resolveCdpKey(raw: string, modifiers: Array<'shift' | 'control' | 'alt' | 'meta'>): CdpKeyDef {
  const trimmed = String(raw || '').trim()
  const mapped = CDP_KEY_MAP[trimmed.toLowerCase()]
  if (mapped) return mapped
  if (trimmed.length === 1) {
    const upper = trimmed.toUpperCase()
    if (/[A-Z]/.test(upper)) {
      const shifted = modifiers.includes('shift')
      const char = shifted ? upper : trimmed.toLowerCase()
      return { key: char, code: `Key${upper}`, vk: upper.charCodeAt(0), text: char }
    }
    if (/[0-9]/.test(upper)) {
      return { key: trimmed, code: `Digit${trimmed}`, vk: upper.charCodeAt(0), text: trimmed }
    }
    return { key: trimmed, code: '', vk: upper.charCodeAt(0), text: trimmed }
  }
  const fallback = trimmed.charAt(0).toUpperCase() + trimmed.slice(1)
  return { key: fallback, code: fallback, vk: 0 }
}

function modifierBitmask(modifiers?: Array<'shift' | 'control' | 'alt' | 'meta'>): number {
  if (!modifiers) return 0
  let mask = 0
  if (modifiers.includes('alt')) mask |= 1
  if (modifiers.includes('control')) mask |= 2
  if (modifiers.includes('meta')) mask |= 4
  if (modifiers.includes('shift')) mask |= 8
  return mask
}

function normalizeModifiers(modifiers?: unknown): Array<'shift' | 'control' | 'alt' | 'meta'> | undefined {
  if (!Array.isArray(modifiers)) return undefined
  const result: Array<'shift' | 'control' | 'alt' | 'meta'> = []
  for (const raw of modifiers) {
    const mapped = MODIFIER_MAP[String(raw || '').trim().toLowerCase()]
    if (mapped && !result.includes(mapped)) result.push(mapped)
  }
  return result.length > 0 ? result : undefined
}

export class BrowserService {
  private static instance: BrowserService | null = null
  private sessions = new Map<string, BrowserSession>()
  private cleanupTimer: NodeJS.Timeout | null = null
  private configuredSessions = new WeakSet<object>()
  private activityListener?: (event: BrowserActivityEvent) => void
  private previewFrameListener?: (sessionId: string, frame: BrowserPreviewFrame) => void
  /** 预览订阅计数：sessionId → 订阅数（为 0 时停止该会话截帧） */
  private previewSubscriptions = new Map<string, number>()
  private previewTimers = new Map<string, NodeJS.Timeout>()
  private previewKickTimers = new Map<string, NodeJS.Timeout>()
  private previewCapturing = new Set<string>()
  private previewLastHash = new Map<string, string>()
  private previewLastFrame = new Map<string, BrowserPreviewFrame>()

  public static getInstance(): BrowserService {
    if (!BrowserService.instance) {
      BrowserService.instance = new BrowserService()
    }
    return BrowserService.instance
  }

  setActivityListener(listener: (event: BrowserActivityEvent) => void): void {
    this.activityListener = listener
  }

  setPreviewFrameListener(listener: (sessionId: string, frame: BrowserPreviewFrame) => void): void {
    this.previewFrameListener = listener
  }

  private emitActivity(sessionKey: string, action: string): void {
    const listener = this.activityListener
    if (!listener) return
    const session = this.sessions.get(sessionKey || 'default')
    const tab = session?.activeTabId ? session.tabs.get(session.activeTabId) : undefined
    const activeTab = tab && !tab.window.isDestroyed() ? tab : undefined
    try {
      listener({
        sessionId: sessionKey || 'default',
        action,
        ...(activeTab ? {
          url: (() => { try { return activeTab.window.webContents.getURL?.() || '' } catch { return '' } })(),
          title: (() => { try { return activeTab.window.webContents.getTitle?.() || '' } catch { return '' } })(),
        } : {}),
      })
    } catch { /* 监听回调异常不影响浏览器动作 */ }
    this.schedulePreviewCapture(sessionKey || 'default')
  }

  /** 订阅某会话的浏览器实时预览；返回取消订阅函数。重复订阅共享同一截帧循环 */
  subscribePreview(sessionKey: string): () => void {
    const key = sessionKey || 'default'
    const count = this.previewSubscriptions.get(key) ?? 0
    this.previewSubscriptions.set(key, count + 1)
    if (count === 0) {
      // 首个订阅：启动截帧循环会立即产出首帧（或空帧）
      this.startPreviewLoop(key)
    } else {
      // 已有订阅在跑：新订阅者立即补发最近一帧，避免等待下一次变化
      const cached = this.previewLastFrame.get(key)
      if (cached) {
        try { this.previewFrameListener?.(key, cached) } catch { /* ignore */ }
      }
    }
    let released = false
    return () => {
      if (released) return
      released = true
      const current = this.previewSubscriptions.get(key) ?? 0
      if (current <= 1) {
        this.previewSubscriptions.delete(key)
        this.stopPreviewLoop(key)
      } else {
        this.previewSubscriptions.set(key, current - 1)
      }
    }
  }

  private startPreviewLoop(sessionKey: string): void {
    if (this.previewTimers.has(sessionKey)) return
    const timer = setInterval(() => { void this.capturePreviewFrame(sessionKey) }, PREVIEW_INTERVAL_MS)
    timer.unref?.()
    this.previewTimers.set(sessionKey, timer)
    void this.capturePreviewFrame(sessionKey)
  }

  private stopPreviewLoop(sessionKey: string): void {
    const timer = this.previewTimers.get(sessionKey)
    if (timer) clearInterval(timer)
    this.previewTimers.delete(sessionKey)
    const kick = this.previewKickTimers.get(sessionKey)
    if (kick) clearTimeout(kick)
    this.previewKickTimers.delete(sessionKey)
    this.previewLastHash.delete(sessionKey)
    this.previewLastFrame.delete(sessionKey)
  }

  /** 动作发生后尽快刷新一帧预览（合并 120ms 内的连续动作） */
  private schedulePreviewCapture(sessionKey: string): void {
    if (!this.previewTimers.has(sessionKey)) return
    if (this.previewKickTimers.has(sessionKey)) return
    const timer = setTimeout(() => {
      this.previewKickTimers.delete(sessionKey)
      void this.capturePreviewFrame(sessionKey)
    }, 120)
    timer.unref?.()
    this.previewKickTimers.set(sessionKey, timer)
  }

  private emitPreviewFrame(sessionKey: string, frame: BrowserPreviewFrame, hash: string): void {
    this.previewLastHash.set(sessionKey, hash)
    this.previewLastFrame.set(sessionKey, frame)
    try { this.previewFrameListener?.(sessionKey, frame) } catch { /* ignore */ }
  }

  private emitEmptyPreviewFrame(sessionKey: string): void {
    if (this.previewLastHash.get(sessionKey) === 'empty') return
    this.emitPreviewFrame(sessionKey, {
      sessionId: sessionKey,
      tabId: null,
      url: '',
      title: '',
      tabs: [],
      dataUrl: '',
      updatedAt: Date.now(),
    }, 'empty')
  }

  private async capturePreviewFrame(sessionKey: string): Promise<void> {
    if (this.previewCapturing.has(sessionKey)) return
    const session = this.sessions.get(sessionKey)
    if (!session) {
      this.emitEmptyPreviewFrame(sessionKey)
      return
    }
    let tab = session.activeTabId ? session.tabs.get(session.activeTabId) : undefined
    if (!tab || tab.window.isDestroyed()) {
      tab = Array.from(session.tabs.values()).find(t => !t.window.isDestroyed())
      if (tab) session.activeTabId = tab.id
    }
    if (!tab) {
      this.emitEmptyPreviewFrame(sessionKey)
      return
    }
    this.previewCapturing.add(sessionKey)
    try {
      const image = await tab.window.webContents.capturePage()
      if (!image || (typeof image.isEmpty === 'function' && image.isEmpty())) return
      const size = typeof image.getSize === 'function' ? image.getSize() : { width: PREVIEW_MAX_WIDTH, height: 0 }
      const resized = size.width > PREVIEW_MAX_WIDTH && typeof image.resize === 'function'
        ? image.resize({ width: PREVIEW_MAX_WIDTH, quality: 'good' })
        : image
      const jpeg = resized.toJPEG(PREVIEW_JPEG_QUALITY)
      if (!jpeg || jpeg.length === 0) return
      const state = this.buildState(session, tab)
      const meta = [
        state.tabId ?? '',
        state.url,
        state.title,
        state.tabs.map(t => `${t.tabId}:${t.active ? 1 : 0}:${t.url}:${t.title}`).join('|'),
      ].join('\n')
      const hash = crypto.createHash('sha1').update(meta).update(jpeg).digest('hex')
      if (this.previewLastHash.get(sessionKey) === hash) return
      const frame: BrowserPreviewFrame = {
        sessionId: sessionKey,
        tabId: state.tabId,
        url: state.url,
        title: state.title,
        tabs: state.tabs,
        dataUrl: `data:image/jpeg;base64,${jpeg.toString('base64')}`,
        updatedAt: Date.now(),
      }
      this.emitPreviewFrame(sessionKey, frame, hash)
    } catch {
      // 截图与页面导航/销毁竞态：忽略，下一轮重试
    } finally {
      this.previewCapturing.delete(sessionKey)
    }
  }

  private getSession(key: string): BrowserSession {
    const normalized = key || 'default'
    let session = this.sessions.get(normalized)
    if (!session) {
      session = {
        key: normalized,
        tabs: new Map(),
        activeTabId: null,
        nextTabSeq: 0,
        lastUsedAt: Date.now(),
      }
      this.sessions.set(normalized, session)
      this.ensureCleanupTimer()
    }
    session.lastUsedAt = Date.now()
    return session
  }

  private ensureCleanupTimer(): void {
    if (this.cleanupTimer) return
    this.cleanupTimer = setInterval(() => this.cleanupIdleSessions(), CLEANUP_INTERVAL_MS)
    this.cleanupTimer.unref?.()
  }

  private cleanupIdleSessions(): void {
    const now = Date.now()
    for (const [key, session] of this.sessions) {
      if (now - session.lastUsedAt > SESSION_IDLE_MS) {
        logger.info(`Closing idle browser session: ${key}`)
        this.closeSession(key)
      }
    }
  }

  private configureSession(win: BrowserWindow): void {
    try {
      const ses = win.webContents.session
      if (!ses || this.configuredSessions.has(ses as any)) return
      this.configuredSessions.add(ses as any)
      ses.setPermissionRequestHandler?.((_wc: any, _permission: string, callback: (allowed: boolean) => void) => callback(false))
      ses.setPermissionCheckHandler?.(() => false)
      ses.on?.('will-download' as any, (event: any) => {
        event.preventDefault?.()
      })
    } catch { /* 测试环境或会话不可用 */ }
  }

  private createTab(session: BrowserSession): BrowserTab {
    if (session.tabs.size >= MAX_TABS_PER_SESSION) {
      throw new Error(`标签页数量已达上限（${MAX_TABS_PER_SESSION}），请先关闭不用的标签页`)
    }
    const tabId = `t${++session.nextTabSeq}`
    const win = new BrowserWindow({
      width: VIEWPORT.width,
      height: VIEWPORT.height,
      show: false,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        partition: BROWSER_PARTITION,
        backgroundThrottling: false,
      },
    })
    const tab: BrowserTab = { id: tabId, window: win }
    session.tabs.set(tabId, tab)
    session.activeTabId = tabId
    this.configureSession(win)

    try {
      const wc = win.webContents
      wc.setAudioMuted?.(true)
      wc.setWindowOpenHandler?.(({ url }: any) => {
        if (typeof url === 'string' && isAllowedBrowserUrl(url)) {
          this.openTab(session.key, url).catch((err: any) => {
            logger.warn(`Open popup tab failed: ${err?.message || err}`)
          })
        }
        return { action: 'deny' }
      })
      wc.on?.('will-navigate', (event: any, url: string) => {
        if (!isAllowedBrowserUrl(url)) {
          event.preventDefault?.()
        }
      })
    } catch { /* ignore */ }

    win.on?.('closed', () => {
      session.tabs.delete(tabId)
      if (session.activeTabId === tabId) {
        const remaining = Array.from(session.tabs.keys())
        session.activeTabId = remaining.length > 0 ? remaining[remaining.length - 1] : null
      }
      if (session.tabs.size === 0) {
        this.sessions.delete(session.key)
      }
    })
    return tab
  }

  private getTab(session: BrowserSession, tabId?: string, createIfMissing = false): BrowserTab {
    if (tabId) {
      const tab = session.tabs.get(tabId)
      if (!tab) throw new Error(`标签页不存在: ${tabId}（可用 action=tabs 查看当前标签页）`)
      if (tab.window.isDestroyed()) throw new Error(`标签页已关闭: ${tabId}`)
      session.activeTabId = tabId
      return tab
    }
    if (session.activeTabId) {
      const active = session.tabs.get(session.activeTabId)
      if (active && !active.window.isDestroyed()) return active
    }
    if (createIfMissing || session.tabs.size === 0) {
      return this.createTab(session)
    }
    const fallbackId = Array.from(session.tabs.keys())[session.tabs.size - 1]
    const fallback = session.tabs.get(fallbackId)!
    session.activeTabId = fallbackId
    return fallback
  }

  private async loadUrl(win: BrowserWindow, url: string, timeoutMs: number): Promise<void> {
    const wc = win.webContents
    const previousUrl = (() => {
      try { return wc.getURL?.() || '' } catch { return '' }
    })()
    await new Promise<void>((resolve, reject) => {
      let settled = false
      let timer: NodeJS.Timeout | undefined
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        wc.removeListener?.('did-finish-load', onFinish)
        wc.removeListener?.('did-fail-load', onFail)
      }
      const finish = (err?: Error) => {
        if (settled) return
        settled = true
        cleanup()
        if (err) reject(err)
        else resolve()
      }
      const onFinish = () => finish()
      const onFail = (
        _event: unknown,
        errorCode: number,
        errorDescription: string,
        _validatedURL: string,
        isMainFrame?: boolean
      ) => {
        if (isMainFrame === false) return
        // ERR_ABORTED 常见于重定向或 SPA 接管：文档已提交到新地址时按成功处理
        if (errorCode === -3) {
          const current = (() => { try { return wc.getURL?.() || '' } catch { return '' } })()
          if (current && current !== previousUrl) return finish()
        }
        finish(new Error(`页面加载失败: ${errorDescription || `错误码 ${errorCode}`}`))
      }
      timer = setTimeout(() => finish(new Error(`页面加载超时（${timeoutMs}ms）`)), timeoutMs)
      wc.once('did-finish-load', onFinish)
      wc.once('did-fail-load', onFail)
      Promise.resolve(win.loadURL(url)).catch((err: any) => {
        const message = String(err?.message || err || '')
        if (/ERR_ABORTED/i.test(message)) {
          const current = (() => { try { return wc.getURL?.() || '' } catch { return '' } })()
          if (current && current !== previousUrl) return finish()
        }
        finish(err instanceof Error ? err : new Error(message || '页面加载失败'))
      })
    })
  }

  /** 通过 CDP 向页面派发可信输入事件（隐藏窗口无法获得系统焦点，CDP 不依赖窗口焦点） */
  private async sendCdp(tab: BrowserTab, method: string, params: Record<string, any>): Promise<void> {
    const dbg = (tab.window.webContents as any).debugger
    if (!dbg || typeof dbg.sendCommand !== 'function') throw new Error('debugger unavailable')
    if (typeof dbg.isAttached === 'function' && !dbg.isAttached()) {
      await dbg.attach('1.3')
    }
    await dbg.sendCommand(method, params)
  }

  private readNavigationState(wc: any): { canGoBack: boolean; canGoForward: boolean } {
    try {
      const nav = wc?.navigationHistory
      if (nav && typeof nav.canGoBack === 'function') {
        return {
          canGoBack: !!nav.canGoBack(),
          canGoForward: typeof nav.canGoForward === 'function' ? !!nav.canGoForward() : false,
        }
      }
      return { canGoBack: !!wc?.canGoBack?.(), canGoForward: !!wc?.canGoForward?.() }
    } catch {
      return { canGoBack: false, canGoForward: false }
    }
  }

  private buildState(session: BrowserSession, tab: BrowserTab | null): BrowserPageState {
    const wc = tab?.window.webContents
    const tabs: BrowserTabState[] = []
    for (const t of session.tabs.values()) {
      if (t.window.isDestroyed()) continue
      tabs.push({
        tabId: t.id,
        url: (() => { try { return t.window.webContents.getURL?.() || 'about:blank' } catch { return 'about:blank' } })(),
        title: (() => { try { return t.window.webContents.getTitle?.() || '' } catch { return '' } })(),
        active: t.id === tab?.id,
      })
    }
    const navState = this.readNavigationState(wc)
    return {
      tabId: tab?.id ?? null,
      url: (() => { try { return wc?.getURL?.() || 'about:blank' } catch { return 'about:blank' } })(),
      title: (() => { try { return wc?.getTitle?.() || '' } catch { return '' } })(),
      canGoBack: navState.canGoBack,
      canGoForward: navState.canGoForward,
      tabs,
    }
  }

  private async readScrollPosition(tab: BrowserTab): Promise<{ x: number; y: number } | null> {
    try {
      const raw = await tab.window.webContents.executeJavaScript(
        '(function(){return [Math.round(window.scrollX||0),Math.round(window.scrollY||0)];})()',
        true
      ) as any
      if (Array.isArray(raw)) return { x: Number(raw[0]) || 0, y: Number(raw[1]) || 0 }
    } catch { /* ignore */ }
    return null
  }

  /** 隐藏窗口的平滑滚动落点会延迟生效：轮询滚动位置直到稳定，避免后续快照读到旧位置 */
  private async waitForScrollSettle(tab: BrowserTab, timeoutMs = 900): Promise<void> {
    const start = Date.now()
    let last = await this.readScrollPosition(tab)
    if (!last) return
    let moved = false
    let stableSince = start
    while (Date.now() - start < timeoutMs) {
      await delay(80)
      const current = await this.readScrollPosition(tab)
      if (!current) return
      if (current.x !== last.x || current.y !== last.y) {
        moved = true
        last = current
        stableSince = Date.now()
        continue
      }
      if (moved && Date.now() - stableSince >= 160) return
    }
  }

  async openTab(sessionKey: string, url?: string, timeoutMs?: number): Promise<BrowserPageState> {
    const session = this.getSession(sessionKey)
    const targetUrl = url && url.trim() ? url.trim() : 'about:blank'
    if (!isAllowedBrowserUrl(targetUrl)) {
      throw new Error('仅支持 http/https 网址（或 about:blank）')
    }
    const tab = this.createTab(session)
    try {
      await this.loadUrl(tab.window, targetUrl, timeoutMs || DEFAULT_NAV_TIMEOUT_MS)
    } catch (err) {
      this.closeTab(session.key, tab.id)
      throw err
    }
    this.emitActivity(session.key, 'open')
    return this.buildState(session, tab)
  }

  async navigate(sessionKey: string, url: string, opts?: { tabId?: string; timeoutMs?: number }): Promise<BrowserPageState> {
    const targetUrl = String(url || '').trim()
    if (!targetUrl) throw new Error('URL 不能为空')
    if (!isAllowedBrowserUrl(targetUrl)) {
      throw new Error('仅支持 http/https 网址（或 about:blank）')
    }
    const session = this.getSession(sessionKey)
    const tab = this.getTab(session, opts?.tabId, true)
    await this.loadUrl(tab.window, targetUrl, opts?.timeoutMs || DEFAULT_NAV_TIMEOUT_MS)
    this.emitActivity(session.key, 'navigate')
    return this.buildState(session, tab)
  }

  async goBack(sessionKey: string, tabId?: string): Promise<BrowserPageState> {
    const session = this.getSession(sessionKey)
    const tab = this.getTab(session, tabId)
    const wc = tab.window.webContents as any
    const nav = wc.navigationHistory
    if (nav?.canGoBack?.()) {
      if (nav.goBack) nav.goBack()
      else wc.goBack?.()
      await delay(300)
    }
    this.emitActivity(session.key, 'back')
    return this.buildState(session, tab)
  }

  async goForward(sessionKey: string, tabId?: string): Promise<BrowserPageState> {
    const session = this.getSession(sessionKey)
    const tab = this.getTab(session, tabId)
    const wc = tab.window.webContents as any
    const nav = wc.navigationHistory
    if (nav?.canGoForward?.()) {
      if (nav.goForward) nav.goForward()
      else wc.goForward?.()
      await delay(300)
    }
    this.emitActivity(session.key, 'forward')
    return this.buildState(session, tab)
  }

  async reload(sessionKey: string, tabId?: string): Promise<BrowserPageState> {
    const session = this.getSession(sessionKey)
    const tab = this.getTab(session, tabId)
    const wc = tab.window.webContents
    wc.reload?.()
    await delay(500)
    this.emitActivity(session.key, 'reload')
    return this.buildState(session, tab)
  }

  async snapshot(sessionKey: string, opts?: { tabId?: string; maxElements?: number; includeHidden?: boolean }): Promise<BrowserSnapshotResult> {
    const session = this.getSession(sessionKey)
    const tab = this.getTab(session, opts?.tabId)
    const raw = await tab.window.webContents.executeJavaScript(
      buildSnapshotScript(opts?.maxElements, opts?.includeHidden),
      true
    ) as Partial<BrowserSnapshotResult> | null
    if (!raw || typeof raw !== 'object') {
      throw new Error('页面快照失败：页面返回了无效结果')
    }
    this.emitActivity(session.key, 'snapshot')
    return {
      url: typeof raw.url === 'string' ? raw.url : '',
      title: typeof raw.title === 'string' ? raw.title : '',
      elements: Array.isArray(raw.elements) ? raw.elements : [],
      dom: Array.isArray(raw.dom) ? raw.dom : [],
      truncated: raw.truncated === true,
      domTruncated: raw.domTruncated === true,
    }
  }

  async click(sessionKey: string, opts: BrowserClickOptions): Promise<{ state: BrowserPageState; x: number; y: number; target: string }> {
    const session = this.getSession(sessionKey)
    const tab = this.getTab(session, opts.tabId)
    const wc = tab.window.webContents
    let x = opts.x
    let y = opts.y
    let target = ''
    if (typeof x !== 'number' || typeof y !== 'number') {
      if (!opts.ref && !opts.selector) {
        throw new Error('click 需要提供 ref、selector 或 x/y 坐标')
      }
      const resolved = await wc.executeJavaScript(buildResolvePointScript(opts.ref, opts.selector), true) as
        { cx?: number; cy?: number; error?: string } | null
      if (!resolved || resolved.error === 'not_found') {
        throw new Error(`未找到目标元素（ref=${opts.ref || ''} selector=${opts.selector || ''}），请先 snapshot 获取最新 ref`)
      }
      if (resolved.error === 'stale') {
        throw new Error('目标元素已失效（页面可能已变化），请重新 snapshot 获取最新 ref')
      }
      if (typeof resolved.cx !== 'number' || typeof resolved.cy !== 'number') {
        throw new Error('解析目标元素坐标失败')
      }
      x = resolved.cx
      y = resolved.cy
      target = opts.ref ? `[${opts.ref}]` : (opts.selector || '')
    } else {
      target = `(${Math.round(x)},${Math.round(y)})`
    }
    const button = opts.button === 'right' || opts.button === 'middle' ? opts.button : 'left'
    const clickCount = opts.double === true ? 2 : 1
    const rx = Math.round(x)
    const ry = Math.round(y)
    const buttonsMask = button === 'right' ? 2 : button === 'middle' ? 4 : 1
    try {
      await this.sendCdp(tab, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: rx, y: ry, button: 'none', buttons: 0 })
      await this.sendCdp(tab, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: rx, y: ry, button, buttons: buttonsMask, clickCount })
      await this.sendCdp(tab, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: rx, y: ry, button, buttons: 0, clickCount })
    } catch {
      // 回退 Electron 原生输入事件
      wc.sendInputEvent({ type: 'mouseMove', x: rx, y: ry })
      wc.sendInputEvent({ type: 'mouseDown', x: rx, y: ry, button, clickCount })
      wc.sendInputEvent({ type: 'mouseUp', x: rx, y: ry, button, clickCount })
    }
    await delay(150)
    this.emitActivity(session.key, 'click')
    return { state: this.buildState(session, tab), x: rx, y: ry, target }
  }

  async type(sessionKey: string, opts: BrowserTypeOptions): Promise<BrowserPageState> {
    const session = this.getSession(sessionKey)
    const tab = this.getTab(session, opts.tabId)
    const wc = tab.window.webContents
    if (opts.ref || opts.selector) {
      const focused = await wc.executeJavaScript(buildFocusScript(opts.ref, opts.selector, opts.clear), true) as
        { ok?: boolean; editable?: boolean; error?: string } | null
      if (!focused || focused.error === 'not_found') {
        throw new Error(`未找到输入目标（ref=${opts.ref || ''} selector=${opts.selector || ''}），请先 snapshot 获取最新 ref`)
      }
      if (focused.error === 'stale') {
        throw new Error('输入目标已失效（页面可能已变化），请重新 snapshot 获取最新 ref')
      }
      if (focused.ok !== true || focused.editable === false) {
        throw new Error('目标元素不可编辑（仅支持 input、textarea 或 contenteditable）')
      }
    } else if (opts.clear === true) {
      throw new Error('clear=true 需要同时提供 ref 或 selector')
    }
    if (opts.text) {
      await wc.insertText(opts.text)
    }
    await delay(80)
    this.emitActivity(session.key, 'type')
    return this.buildState(session, tab)
  }

  async press(sessionKey: string, opts: { tabId?: string; key: string; modifiers?: unknown }): Promise<BrowserPageState> {
    const session = this.getSession(sessionKey)
    const tab = this.getTab(session, opts.tabId)
    const wc = tab.window.webContents
    const keyCode = normalizeKeyCode(opts.key)
    if (!keyCode) throw new Error('key 不能为空')
    const modifiers = normalizeModifiers(opts.modifiers)
    const cdpKey = resolveCdpKey(opts.key, modifiers || [])
    const mask = modifierBitmask(modifiers)
    const isShortcut = !!modifiers && (modifiers.includes('control') || modifiers.includes('alt') || modifiers.includes('meta'))
    try {
      const base = {
        key: cdpKey.key,
        code: cdpKey.code,
        windowsVirtualKeyCode: cdpKey.vk,
        nativeVirtualKeyCode: cdpKey.vk,
        modifiers: mask,
      }
      await this.sendCdp(tab, 'Input.dispatchKeyEvent', {
        type: 'keyDown',
        ...base,
        ...(cdpKey.text && !isShortcut ? { text: cdpKey.text } : {}),
      })
      await this.sendCdp(tab, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base })
    } catch {
      const base = modifiers ? { modifiers } : {}
      wc.sendInputEvent({ type: 'keyDown', keyCode, ...base })
      if (keyCode.length === 1) {
        wc.sendInputEvent({ type: 'char', keyCode, ...base })
      }
      wc.sendInputEvent({ type: 'keyUp', keyCode, ...base })
    }
    await delay(80)
    this.emitActivity(session.key, 'press')
    return this.buildState(session, tab)
  }

  async scroll(sessionKey: string, opts: BrowserScrollOptions): Promise<BrowserPageState> {
    const session = this.getSession(sessionKey)
    const tab = this.getTab(session, opts.tabId)
    const wc = tab.window.webContents
    if (opts.ref || opts.selector) {
      const resolved = await wc.executeJavaScript(buildResolvePointScript(opts.ref, opts.selector), true) as
        { error?: string } | null
      if (!resolved || resolved.error === 'not_found') {
        throw new Error(`未找到目标元素（ref=${opts.ref || ''} selector=${opts.selector || ''}），请先 snapshot 获取最新 ref`)
      }
      if (resolved.error === 'stale') {
        throw new Error('目标元素已失效，请重新 snapshot 获取最新 ref')
      }
      await delay(100)
      this.emitActivity(session.key, 'scroll')
      return this.buildState(session, tab)
    }
    const deltaX = typeof opts.deltaX === 'number' ? opts.deltaX : 0
    const deltaY = typeof opts.deltaY === 'number' ? opts.deltaY : (deltaX === 0 ? 600 : 0)
    const x = typeof opts.x === 'number' ? Math.round(opts.x) : Math.round(VIEWPORT.width / 2)
    const y = typeof opts.y === 'number' ? Math.round(opts.y) : Math.round(VIEWPORT.height / 2)
    const before = await this.readScrollPosition(tab)
    try {
      await this.sendCdp(tab, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX, deltaY })
    } catch {
      wc.sendInputEvent({
        type: 'mouseWheel',
        x,
        y,
        deltaX,
        deltaY,
        wheelTicksX: Math.round(deltaX / 100) || (deltaX > 0 ? 1 : deltaX < 0 ? -1 : 0),
        wheelTicksY: Math.round(deltaY / 100) || (deltaY > 0 ? 1 : deltaY < 0 ? -1 : 0),
        canScroll: true,
      })
    }
    await this.waitForScrollSettle(tab, 500)
    // 隐藏窗口的滚轮事件可能延迟生效：位置未变化时退回页面滚动，保证后续快照位置准确
    if (before && (deltaX !== 0 || deltaY !== 0)) {
      const after = await this.readScrollPosition(tab)
      if (after && after.x === before.x && after.y === before.y) {
        await wc.executeJavaScript(
          `(function(){window.scrollBy(${Math.round(deltaX)},${Math.round(deltaY)});})()`,
          true
        ).catch(() => { /* ignore */ })
        await delay(80)
      }
    }
    this.emitActivity(session.key, 'scroll')
    return this.buildState(session, tab)
  }

  async screenshot(sessionKey: string, opts?: { tabId?: string }): Promise<{ dataUrl: string; state: BrowserPageState }> {
    const session = this.getSession(sessionKey)
    const tab = this.getTab(session, opts?.tabId)
    const image = await tab.window.webContents.capturePage()
    if (!image || (typeof image.isEmpty === 'function' && image.isEmpty())) {
      throw new Error('页面截图为空（页面可能尚未渲染）')
    }
    const png = image.toPNG()
    this.emitActivity(session.key, 'screenshot')
    return {
      dataUrl: `data:image/png;base64,${png.toString('base64')}`,
      state: this.buildState(session, tab),
    }
  }

  async evaluate(sessionKey: string, opts: { tabId?: string; expression: string }): Promise<{ result: string; state: BrowserPageState }> {
    const session = this.getSession(sessionKey)
    const tab = this.getTab(session, opts.tabId)
    const expression = String(opts.expression || '').trim()
    if (!expression) throw new Error('expression 不能为空')
    const raw = await tab.window.webContents.executeJavaScript(buildEvaluateScript(expression), true) as
      { ok?: boolean; kind?: string; data?: string; message?: string } | null
    if (!raw || typeof raw !== 'object') throw new Error('页面脚本返回了无效结果')
    if (raw.ok !== true) throw new Error(`页面脚本执行失败: ${raw.message || '未知错误'}`)
    const result = raw.kind === 'undefined' ? 'undefined' : String(raw.data ?? '')
    this.emitActivity(session.key, 'eval')
    return {
      result: result.length > MAX_EVAL_OUTPUT_CHARS ? `${result.slice(0, MAX_EVAL_OUTPUT_CHARS)}\n...(结果已截断)` : result,
      state: this.buildState(session, tab),
    }
  }

  async wait(sessionKey: string, opts: { tabId?: string; selector?: string; text?: string; ms?: number; timeoutMs?: number }): Promise<{ state: BrowserPageState; waitedMs: number }> {
    const session = this.getSession(sessionKey)
    const tab = this.getTab(session, opts.tabId)
    const wc = tab.window.webContents
    const started = Date.now()
    if (opts.selector || opts.text) {
      const timeout = Math.min(Math.max(opts.timeoutMs || DEFAULT_NAV_TIMEOUT_MS, 100), 60000)
      const script = buildWaitScript(opts.selector, opts.text)
      for (;;) {
        const raw = await wc.executeJavaScript(script, true).catch(() => null) as { met?: boolean } | null
        if (raw?.met === true) {
          this.emitActivity(session.key, 'wait')
          return { state: this.buildState(session, tab), waitedMs: Date.now() - started }
        }
        if (Date.now() - started >= timeout) {
          throw new Error(`等待超时（${timeout}ms）：${opts.selector ? `选择器 ${opts.selector}` : `文本 "${opts.text}"`} 未出现`)
        }
        await delay(200)
      }
    }
    const ms = Math.min(Math.max(opts.ms ?? DEFAULT_WAIT_MS, 0), MAX_WAIT_MS)
    if (ms > 0) await delay(ms)
    this.emitActivity(session.key, 'wait')
    return { state: this.buildState(session, tab), waitedMs: Date.now() - started }
  }

  listTabs(sessionKey: string): BrowserTabState[] {
    const session = this.sessions.get(sessionKey || 'default')
    if (!session) return []
    session.lastUsedAt = Date.now()
    const activeTab = session.activeTabId ? session.tabs.get(session.activeTabId) ?? null : null
    return this.buildState(session, activeTab).tabs
  }

  closeTab(sessionKey: string, tabId?: string): { closed: string | null; tabs: BrowserTabState[] } {
    const session = this.sessions.get(sessionKey || 'default')
    if (!session) return { closed: null, tabs: [] }
    const targetId = tabId || session.activeTabId
    if (!targetId) return { closed: null, tabs: [] }
    const tab = session.tabs.get(targetId)
    if (!tab) throw new Error(`标签页不存在: ${targetId}`)
    session.tabs.delete(targetId)
    if (session.activeTabId === targetId) {
      const remaining = Array.from(session.tabs.keys())
      session.activeTabId = remaining.length > 0 ? remaining[remaining.length - 1] : null
    }
    if (!tab.window.isDestroyed()) {
      try { tab.window.destroy() } catch { /* ignore */ }
    }
    if (session.tabs.size === 0) {
      this.sessions.delete(session.key)
    } else {
      session.lastUsedAt = Date.now()
    }
    this.emitActivity(session.key, 'close')
    return { closed: targetId, tabs: this.listTabs(sessionKey) }
  }

  closeSession(sessionKey: string): void {
    const key = sessionKey || 'default'
    const session = this.sessions.get(key)
    if (!session) return
    this.sessions.delete(key)
    if (!this.previewSubscriptions.has(key)) this.stopPreviewLoop(key)
    for (const tab of session.tabs.values()) {
      if (!tab.window.isDestroyed()) {
        try { tab.window.destroy() } catch { /* ignore */ }
      }
    }
    session.tabs.clear()
  }

  /** 释放全部浏览器会话（应用退出或测试清理） */
  dispose(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = null
    }
    for (const key of Array.from(this.sessions.keys())) {
      this.closeSession(key)
    }
    for (const key of Array.from(this.previewKickTimers.keys())) {
      const kick = this.previewKickTimers.get(key)
      if (kick) clearTimeout(kick)
    }
    this.previewKickTimers.clear()
    for (const key of Array.from(this.previewTimers.keys())) {
      this.stopPreviewLoop(key)
    }
    this.previewSubscriptions.clear()
    this.previewLastFrame.clear()
    this.previewLastHash.clear()
    this.activityListener = undefined
    this.previewFrameListener = undefined
  }
}

export default BrowserService
