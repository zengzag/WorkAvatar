// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { ConfigProvider, App as AntApp } from 'antd'

import '../../../src/i18n'
import GeneratedFilesBar from '../../../src/components/workbench/GeneratedFilesBar'
import WorkspaceFileTree from '../../../src/components/tasks/WorkspaceFileTree'
import type { MessageSegment } from '../../../src/components/workbench/types'

/**
 * 远程（浏览器直连）模式下任务产物与侧边栏文件下载：
 * 仅在浏览器运行时出现下载入口并走 /api/blob/file?download=1，桌面端保持原行为。
 */

beforeAll(() => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
})

const pendings: Array<() => Promise<void>> = []

const makeFetchMock = () => vi.fn(async (_input: any, init?: any) => {
  if (init?.method === 'HEAD') {
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
    } as any
  }
  return {
    ok: true,
    status: 200,
    headers: {
      get: (key: string) => (key.toLowerCase() === 'content-disposition' ? "attachment; filename*=UTF-8''a.txt" : null),
    },
    blob: async () => new Blob(['hello']),
  } as any
})

let fetchMock: ReturnType<typeof makeFetchMock>

beforeEach(() => {
  fetchMock = makeFetchMock()
  vi.stubGlobal('fetch', fetchMock)
  ;(URL as any).createObjectURL = vi.fn(() => 'blob:mock')
  ;(URL as any).revokeObjectURL = vi.fn()
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
})

afterEach(async () => {
  while (pendings.length) await pendings.pop()!()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  delete (window as any).electronAPI
  document.body.innerHTML = ''
})

async function render(node: React.ReactElement) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(
      <ConfigProvider>
        <AntApp>{node}</AntApp>
      </ConfigProvider>
    )
  })
  pendings.push(async () => {
    await act(async () => { root.unmount() })
    container.remove()
  })
  return container
}

const artifactSegment = (): MessageSegment => ({
  type: 'tool_call',
  id: 'seg_artifact',
  toolName: 'file_write',
  isToolComplete: true,
  generatedFiles: [{ path: 'C:\\work\\a.txt', name: 'a.txt', ext: 'txt', size: 12, mtime: 1 }],
} as MessageSegment)

describe('远程模式产物与侧边栏文件下载', () => {
  it('浏览器模式下对话产物显示下载按钮并触发单文件下载', async () => {
    ;(window as any).electronAPI = { remote: { isBrowser: true }, kms: { openFile: vi.fn(), openFileDir: vi.fn() } }
    const container = await render(<GeneratedFilesBar segments={[artifactSegment()]} />)
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="generated-file-download"]')).toBeTruthy()
    })
    const downloadIcon = container.querySelector('[data-testid="generated-file-download"]') as HTMLElement
    act(() => {
      downloadIcon.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    // 单文件下载改为 HEAD 预检 + 交给浏览器原生流式下载（不再整文件 fetch 进内存）
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/blob/file?path=${encodeURIComponent('C:\\work\\a.txt')}&download=1`,
        expect.objectContaining({ method: 'HEAD' }),
      )
    })
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalled()
  })

  it('非浏览器模式不显示产物下载按钮', async () => {
    ;(window as any).electronAPI = { remote: { isBrowser: false }, kms: { openFile: vi.fn(), openFileDir: vi.fn() } }
    const container = await render(<GeneratedFilesBar segments={[artifactSegment()]} />)
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="generated-file-download"]')).toBeNull()
    })
  })

  it('浏览器模式下侧边栏文件树显示下载按钮且不触发预览', async () => {
    ;(window as any).electronAPI = {
      remote: { isBrowser: true },
      workspace: {
        listFiles: vi.fn(async () => ({
          success: true,
          entries: [{ name: 'a.txt', path: 'C:\\work\\a.txt', isDirectory: false, ext: 'txt', size: 3, mtime: 1 }],
        })),
      },
    }
    const onOpenFile = vi.fn()
    const container = await render(
      <WorkspaceFileTree rootPath="C:\\work" refreshKey={0} onOpenFile={onOpenFile} />
    )
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="workspace-file-download"]')).toBeTruthy()
    })
    const downloadBtn = container.querySelector('[data-testid="workspace-file-download"]') as HTMLElement
    act(() => {
      downloadBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/blob/file?path=${encodeURIComponent('C:\\work\\a.txt')}&download=1`,
        expect.objectContaining({ method: 'HEAD' }),
      )
    })
    expect(onOpenFile).not.toHaveBeenCalled()
  })

  it('非浏览器模式侧边栏文件树不显示下载按钮', async () => {
    ;(window as any).electronAPI = {
      remote: { isBrowser: false },
      workspace: {
        listFiles: vi.fn(async () => ({
          success: true,
          entries: [{ name: 'a.txt', path: 'C:\\work\\a.txt', isDirectory: false, ext: 'txt', size: 3, mtime: 1 }],
        })),
      },
    }
    const container = await render(
      <WorkspaceFileTree rootPath="C:\\work" refreshKey={0} onOpenFile={vi.fn()} />
    )
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="workspace-file"]')).toBeTruthy()
    })
    expect(container.querySelector('[data-testid="workspace-file-download"]')).toBeNull()
  })
})
