// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import {
  MOBILE_MEDIA_QUERY,
  isMobileViewport,
  useIsMobile,
  useMediaQuery,
} from '../../../src/hooks/useResponsive'
import { installViewportHeightSync } from '../../../src/utils/viewport'

/**
 * 响应式基础能力验证：
 * - useMediaQuery / useIsMobile 随 matchMedia 变化实时更新
 * - installViewportHeightSync 同步 visualViewport 高度、聚焦输入控件时标记 wa-editing
 */

type Listener = () => void

const mediaState = new Map<string, { matches: boolean; listeners: Set<Listener> }>()

function ensureMedia(query: string, matches = false) {
  let entry = mediaState.get(query)
  if (!entry) {
    entry = { matches, listeners: new Set() }
    mediaState.set(query, entry)
  }
  return entry
}

function setMedia(query: string, matches: boolean) {
  const entry = ensureMedia(query)
  entry.matches = matches
  entry.listeners.forEach((fn) => fn())
}

function installMatchMediaMock() {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) => {
      const entry = ensureMedia(query)
      return {
        media: query,
        get matches() { return entry.matches },
        onchange: null,
        addEventListener: (_type: string, fn: Listener) => { entry.listeners.add(fn) },
        removeEventListener: (_type: string, fn: Listener) => { entry.listeners.delete(fn) },
        addListener: (fn: Listener) => { entry.listeners.add(fn) },
        removeListener: (fn: Listener) => { entry.listeners.delete(fn) },
        dispatchEvent: () => true,
      }
    },
  })
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let currentMobile: boolean | null = null
let currentCoarse: boolean | null = null

const Harness: React.FC = () => {
  currentMobile = useIsMobile()
  currentCoarse = useMediaQuery('(pointer: coarse)')
  return <div>{String(currentMobile)}</div>
}

beforeAll(() => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  mediaState.clear()
  installMatchMediaMock()
  currentMobile = null
  currentCoarse = null
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  mediaState.clear()
  document.documentElement.removeAttribute('style')
  document.documentElement.classList.remove('wa-keyboard-open')
  delete (window as any).visualViewport
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 768 })
})

describe('useResponsive', () => {
  it('初始值来自 matchMedia，并在媒体查询变化时更新', () => {
    act(() => { root.render(<Harness />) })
    expect(currentMobile).toBe(false)
    expect(isMobileViewport()).toBe(false)

    act(() => {
      setMedia(MOBILE_MEDIA_QUERY, true)
      setMedia('(pointer: coarse)', true)
    })
    expect(currentMobile).toBe(true)
    expect(currentCoarse).toBe(true)
    expect(isMobileViewport()).toBe(true)

    act(() => { setMedia(MOBILE_MEDIA_QUERY, false) })
    expect(currentMobile).toBe(false)
  })
})

describe('installViewportHeightSync', () => {
  it('写入 visualViewport 高度并跟随 resize 更新', () => {
    const listeners = new Map<string, Set<Listener>>()
    const vv = {
      height: 720,
      addEventListener: (type: string, fn: Listener) => {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(fn)
      },
      removeEventListener: (type: string, fn: Listener) => {
        listeners.get(type)?.delete(fn)
      },
    }
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: vv })

    const dispose = installViewportHeightSync()
    expect(document.documentElement.style.getPropertyValue('--wa-vv-height')).toBe('720px')

    vv.height = 412.4
    listeners.get('resize')?.forEach((fn) => fn())
    expect(document.documentElement.style.getPropertyValue('--wa-vv-height')).toBe('412px')

    dispose()
  })

  it('软键盘弹起（布局视口与 visualViewport 高度差显著）时标记 wa-keyboard-open', () => {
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 })
    const listeners = new Map<string, Set<Listener>>()
    const vv = {
      height: 844,
      addEventListener: (type: string, fn: Listener) => {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(fn)
      },
      removeEventListener: (type: string, fn: Listener) => {
        listeners.get(type)?.delete(fn)
      },
    }
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: vv })

    const dispose = installViewportHeightSync()
    expect(document.documentElement.classList.contains('wa-keyboard-open')).toBe(false)

    vv.height = 500
    listeners.get('resize')?.forEach((fn) => fn())
    expect(document.documentElement.style.getPropertyValue('--wa-vv-height')).toBe('500px')
    expect(document.documentElement.classList.contains('wa-keyboard-open')).toBe(true)

    vv.height = 844
    listeners.get('resize')?.forEach((fn) => fn())
    expect(document.documentElement.classList.contains('wa-keyboard-open')).toBe(false)

    dispose()
  })
})
