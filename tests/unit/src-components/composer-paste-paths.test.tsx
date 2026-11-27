// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { ConfigProvider, App as AntApp } from 'antd'

import '../../../src/i18n'
import ChatInput from '../../../src/components/workbench/ChatInput'
import SecretaryComposer from '../../../src/components/secretary/SecretaryComposer'

/**
 * 粘贴文本中的文件/文件夹路径：应还原成与手动拖入/粘贴文件一致的行内令牌，
 * 其余文字保持纯文本。
 */

const execCommand = vi.fn(() => true)

beforeAll(() => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  ;(globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true, writable: true })
})

const pendings: Array<() => Promise<void>> = []
afterEach(async () => {
  while (pendings.length) await pendings.pop()!()
  vi.restoreAllMocks()
  execCommand.mockClear()
  delete (window as any).electronAPI
  document.body.innerHTML = ''
})

const FILE_PATH = 'C:\\tmp\\a.pdf'
const PASTED_TEXT = `看下 ${FILE_PATH} 这个文件`

function mockDetectResult() {
  const detectFilePaths = vi.fn(async () => [{
    start: PASTED_TEXT.indexOf(FILE_PATH),
    end: PASTED_TEXT.indexOf(FILE_PATH) + FILE_PATH.length,
    path: FILE_PATH,
    name: 'a.pdf',
    isDirectory: false,
  }])
  ;(window as any).electronAPI = { app: { detectFilePaths } }
  return detectFilePaths
}

function pasteText(editor: HTMLElement, text: string) {
  const event = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', {
    value: {
      items: [],
      files: [],
      getData: (type: string) => (type === 'text/plain' ? text : ''),
    },
  })
  return act(async () => {
    editor.dispatchEvent(event)
    await Promise.resolve()
    await Promise.resolve()
  })
}

function insertedHtml(): string {
  const call = execCommand.mock.calls.find((args) => args[0] === 'insertHTML')
  return (call?.[2] as string) || ''
}

describe('ChatInput 粘贴路径', () => {
  it('把文本中的文件路径转成令牌，其余文字保持原样', async () => {
    const detectFilePaths = mockDetectResult()
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(
        <ConfigProvider>
          <AntApp>
            <ChatInput
              onSend={vi.fn()}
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

    await pasteText(editor, PASTED_TEXT)

    expect(detectFilePaths).toHaveBeenCalledWith(PASTED_TEXT)
    const html = insertedHtml()
    expect(html).toContain('chat-input-file-token')
    expect(html).toContain(`data-path="${FILE_PATH}"`)
    expect(html).toContain('看下 ')
    expect(html).toContain(' 这个文件')
  })
})

describe('SecretaryComposer 粘贴路径', () => {
  it('把文本中的文件路径转成令牌，其余文字保持原样', async () => {
    const detectFilePaths = mockDetectResult()
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(<SecretaryComposer placeholder="test" onSend={vi.fn()} />)
    })
    pendings.push(async () => {
      await act(async () => { root.unmount() })
      container.remove()
    })

    const editor = container.querySelector('.secretary-editor') as HTMLElement
    expect(editor).toBeTruthy()

    await pasteText(editor, PASTED_TEXT)

    expect(detectFilePaths).toHaveBeenCalledWith(PASTED_TEXT)
    const html = insertedHtml()
    expect(html).toContain('secretary-token')
    expect(html).toContain(`data-path="${FILE_PATH}"`)
    expect(html).toContain('看下 ')
    expect(html).toContain(' 这个文件')
  })
})
