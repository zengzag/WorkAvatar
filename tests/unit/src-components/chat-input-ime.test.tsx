// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { ConfigProvider, App as AntApp } from 'antd'

import '../../../src/i18n'
import ChatInput from '../../../src/components/workbench/ChatInput'

/**
 * 输入法组合输入：中文输入法输入英文后按回车确认候选时，
 * 该回车只应把英文提交到输入框，不能误触发发送消息。
 */

beforeAll(() => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  ;(globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})

const pendings: Array<() => Promise<void>> = []
afterEach(async () => {
  while (pendings.length) await pendings.pop()!()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

async function renderInput() {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const onSend = vi.fn()
  await act(async () => {
    root.render(
      <ConfigProvider>
        <AntApp>
          <ChatInput
            onSend={onSend}
            onStop={vi.fn()}
            isStreaming={false}
            placeholder="test"
            providers={[]}
            attachedImages={[]}
            onImagesChange={vi.fn()}
            selectedModels={[]}
            onModelsChange={vi.fn()}
            selectedCollectionIds={[]}
            onSelectedCollectionIdsChange={vi.fn()}
            allCollections={[]}
            minimalMode={false}
            onMinimalModeChange={vi.fn()}
            canToggleMinimalMode
          />
        </AntApp>
      </ConfigProvider>
    )
  })
  pendings.push(async () => {
    await act(async () => { root.unmount() })
    container.remove()
  })
  const editor = container.querySelector('.workbench-input') as HTMLElement
  expect(editor).toBeTruthy()
  return { editor, onSend }
}

function pressEnter(editor: HTMLElement, init: { isComposing?: boolean; keyCode?: number } = {}) {
  const event = new KeyboardEvent('keydown', {
    key: 'Enter',
    bubbles: true,
    cancelable: true,
    isComposing: !!init.isComposing,
  })
  if (init.keyCode !== undefined) {
    Object.defineProperty(event, 'keyCode', { value: init.keyCode })
  }
  act(() => { editor.dispatchEvent(event) })
  return event
}

describe('ChatInput 输入法组合输入', () => {
  it('组合态（isComposing=true）下回车确认候选，不发送消息且不拦截默认行为', async () => {
    const { editor, onSend } = await renderInput()
    act(() => {
      editor.innerHTML = 'hello'
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const event = pressEnter(editor, { isComposing: true })

    expect(event.defaultPrevented).toBe(false)
    expect(onSend).not.toHaveBeenCalled()
    expect(editor.textContent).toBe('hello')
  })

  it('Safari 风格组合确认回车（isComposing=false 但 keyCode=229）不发送消息', async () => {
    const { editor, onSend } = await renderInput()
    act(() => {
      editor.innerHTML = 'world'
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const event = pressEnter(editor, { keyCode: 229 })

    expect(event.defaultPrevented).toBe(false)
    expect(onSend).not.toHaveBeenCalled()
    expect(editor.textContent).toBe('world')
  })

  it('非组合态的普通回车仍正常发送', async () => {
    const { editor, onSend } = await renderInput()
    act(() => {
      editor.innerHTML = 'hello'
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })

    pressEnter(editor)

    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend).toHaveBeenCalledWith('hello', [], [], { highPermission: false })
  })
})
