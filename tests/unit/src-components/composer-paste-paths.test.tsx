// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { ConfigProvider, App as AntApp } from 'antd'

import '../../../src/i18n'
import ChatInput from '../../../src/components/workbench/ChatInput'
import SecretaryComposer from '../../../src/components/secretary/SecretaryComposer'
import { buildUserMessageCopyText, splitMessageMarkers } from '../../../src/utils/message-markers'

/**
 * 复制消息时保留 <path> 标记，粘贴回输入框时按标记精确还原成文件令牌；
 * 没有标记的纯路径不做猜测。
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
const PASTED_TEXT = `看下 <path>${FILE_PATH}</path> 这个文件`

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
  })
}

function findCall(command: string): any[] | undefined {
  return execCommand.mock.calls.find((args) => args[0] === command)
}

async function mountChatInput(onImagesChange: (images: any[]) => void = vi.fn()) {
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
            onImagesChange={onImagesChange}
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
  return container.querySelector('.workbench-input') as HTMLElement
}

describe('ChatInput 粘贴 <path> 标记', () => {
  it('把标记还原成令牌，其余文字保持原样', async () => {
    const editor = await mountChatInput()
    expect(editor).toBeTruthy()

    await pasteText(editor, PASTED_TEXT)

    const call = findCall('insertHTML')
    expect(call).toBeTruthy()
    const html = call![2] as string
    expect(html).toContain('chat-input-file-token')
    expect(html).toContain(`data-path="${FILE_PATH}"`)
    expect(html).toContain('看下 ')
    expect(html).toContain(' 这个文件')
    expect(html).not.toContain('<path>')
  })

  it('没有 <path> 标记的纯路径按普通文本粘贴', async () => {
    const editor = await mountChatInput()
    await pasteText(editor, `看下 ${FILE_PATH} 这个文件`)

    const call = findCall('insertText')
    expect(call).toBeTruthy()
    expect(call![2]).toContain(FILE_PATH)
    expect(execCommand.mock.calls.some((args) => args[0] === 'insertHTML')).toBe(false)
  })

  it('把 <image> 标记还原成图片附件', async () => {
    const onImagesChange = vi.fn()
    const editor = await mountChatInput(onImagesChange)
    const imageRef = 'wa-attachment://local/pasted.png'

    await pasteText(editor, `看图<image>${imageRef}</image>`)

    expect(onImagesChange).toHaveBeenCalledTimes(1)
    const images = onImagesChange.mock.calls[0][0]
    expect(images).toHaveLength(1)
    expect(images[0].dataUrl).toBe(imageRef)
    expect(images[0].name).toBe('pasted.png')
    const html = findCall('insertHTML')![2] as string
    expect(html).not.toContain('<image>')
  })
})

describe('消息标记复制/解析', () => {
  it('复制内容保留 <path> 并追加 <image> 标记', () => {
    const imageRef = 'wa-attachment://local/x.png'
    expect(buildUserMessageCopyText(`看下 <path>${FILE_PATH}</path>`, [imageRef]))
      .toBe(`看下 <path>${FILE_PATH}</path><image>${imageRef}</image>`)
  })

  it('按出现顺序解析 <path> 与 <image> 标记', () => {
    const imageRef = 'wa-attachment://local/x.png'
    expect(splitMessageMarkers(`a<path>${FILE_PATH}</path>b<image>${imageRef}</image>c`)).toEqual([
      { type: 'text', value: 'a' },
      { type: 'path', value: FILE_PATH },
      { type: 'text', value: 'b' },
      { type: 'image', value: imageRef },
      { type: 'text', value: 'c' },
    ])
  })
})

describe('SecretaryComposer 粘贴 <path> 标记', () => {
  it('把标记还原成令牌，其余文字保持原样', async () => {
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

    const call = findCall('insertHTML')
    expect(call).toBeTruthy()
    const html = call![2] as string
    expect(html).toContain('secretary-token')
    expect(html).toContain(`data-path="${FILE_PATH}"`)
    expect(html).toContain('看下 ')
    expect(html).toContain(' 这个文件')
    expect(html).not.toContain('<path>')
  })
})
