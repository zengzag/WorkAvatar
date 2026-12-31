// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest'
import React, { act, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { ConfigProvider, App as AntApp } from 'antd'

import MessageList from '../../../src/components/workbench/MessageList'
import type { MessageWithThought } from '../../../src/components/workbench/types'

/**
 * 任务页消息窗口化回归：
 * 会话历史被展开（可见窗口覆盖全部消息）后，再发送新消息不能让旧消息
 * 重新折叠进顶部「查看更早」分隔线；未展开时仍保持窗口化。
 */

;(globalThis as any).window.electronAPI = {
  plugin: { listMessageActions: () => Promise.resolve([]) },
}

const LOAD_OLDER_TEXT = '查看更早'

const makeUserMessages = (count: number): MessageWithThought[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `msg_u_${i}`,
    role: 'user' as const,
    content: `消息 ${i}`,
    timestamp: 1700000000000 + i,
  }))

const noop = () => { /* noop */ }

interface HarnessProps {
  messages: MessageWithThought[]
  hasOlderMessages?: boolean
  loadingOlderMessages?: boolean
  onLoadOlderMessages?: () => void
  totalMessageCount?: number
}

const Harness: React.FC<HarnessProps> = ({
  messages,
  hasOlderMessages = false,
  loadingOlderMessages = false,
  onLoadOlderMessages,
  totalMessageCount,
}) => {
  const chatContainerRef = useRef<HTMLDivElement | null>(null)
  return (
    <div ref={chatContainerRef} data-testid="chat-scroll">
      <MessageList
        messages={messages}
        loadingConversationId={null}
        activeConversationId="conv_1"
        chatContainerRef={chatContainerRef}
        onCopy={async () => { /* noop */ }}
        onDeleteMessage={noop}
        onRegenerate={noop}
        onSwitchModelRegenerate={noop}
        onEditAndResubmit={noop}
        onToggleSegment={noop}
        onSwitchBranch={noop}
        onOpenComparison={noop}
        getToolDisplayName={(name) => name}
        providers={[]}
        hasOlderMessages={hasOlderMessages}
        loadingOlderMessages={loadingOlderMessages}
        onLoadOlderMessages={onLoadOlderMessages}
        totalMessageCount={totalMessageCount}
      />
    </div>
  )
}

const pendings: Array<() => Promise<void>> = []
afterEach(async () => {
  while (pendings.length) await pendings.pop()!()
  vi.restoreAllMocks()
})

async function renderList(messages: MessageWithThought[], initialOpts: Omit<HarnessProps, 'messages'> = {}) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  let opts = { ...initialOpts }
  const rerender = async (next: MessageWithThought[], nextOpts?: Omit<HarnessProps, 'messages'>) => {
    if (nextOpts) opts = { ...opts, ...nextOpts }
    await act(async () => {
      root.render(
        <ConfigProvider>
          <AntApp>
            <Harness messages={next} {...opts} />
          </AntApp>
        </ConfigProvider>
      )
    })
  }
  await rerender(messages)
  pendings.push(async () => {
    await act(async () => { root.unmount() })
    container.remove()
  })
  return { container, rerender }
}

const bubbleCount = (container: HTMLElement) =>
  container.querySelectorAll('[data-testid="message-bubble"]').length

const hasLoadOlder = (container: HTMLElement) =>
  (container.textContent || '').includes(LOAD_OLDER_TEXT)

beforeAll(() => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
})

describe('MessageList 历史展开后追加新消息', () => {
  it('已展开全部历史时，追加消息不再把旧消息折叠到「查看更早」之后', async () => {
    const { container, rerender } = await renderList(makeUserMessages(10))
    // 初始窗口 8 条：较早的 2 条折叠在「查看更早」之后
    expect(bubbleCount(container)).toBe(8)
    expect(hasLoadOlder(container)).toBe(true)

    // 用户点击「查看更早」展开全部历史
    const button = Array.from(container.querySelectorAll('button'))
      .find((el) => (el.textContent || '').includes(LOAD_OLDER_TEXT))
    expect(button).toBeTruthy()
    await act(async () => { button!.click() })
    expect(bubbleCount(container)).toBe(10)

    // 发送新消息（用户消息 + 助手占位，共追加 2 条）
    await rerender(makeUserMessages(12))
    expect(bubbleCount(container)).toBe(12)
    expect(hasLoadOlder(container)).toBe(false)
  })

  it('未展开历史时，追加消息仍保持窗口化', async () => {
    const { container, rerender } = await renderList(makeUserMessages(10))
    expect(bubbleCount(container)).toBe(8)

    await rerender(makeUserMessages(12))
    expect(bubbleCount(container)).toBe(8)
    expect(hasLoadOlder(container)).toBe(true)
  })
})

describe('MessageList 分页补载更早历史', () => {
  it('先展开本地已加载消息，全部展示后才请求更早一页，且补载后不裁出新空洞', async () => {
    const onLoadOlderMessages = vi.fn()
    const page = makeUserMessages(10)
    const { container, rerender } = await renderList(page, {
      hasOlderMessages: true,
      onLoadOlderMessages,
      totalMessageCount: 13,
    })
    const getLoadOlderButton = () => Array.from(container.querySelectorAll('button'))
      .find((el) => (el.textContent || '').includes(LOAD_OLDER_TEXT))!
    expect(bubbleCount(container)).toBe(8)

    // 第一次：展开本地被窗口折叠的 2 条，不触发后端补载
    await act(async () => { getLoadOlderButton().click() })
    expect(bubbleCount(container)).toBe(10)
    expect(onLoadOlderMessages).not.toHaveBeenCalled()

    // 本地已全部展示后，才向后端补载更早一页
    await act(async () => { getLoadOlderButton().click() })
    expect(onLoadOlderMessages).toHaveBeenCalledTimes(1)

    // 模拟补载返回 3 条更早消息并前置插入：应完整展示全部 13 条
    const older: MessageWithThought[] = [2, 1, 0].map(i => ({
      id: `msg_old_${i}`,
      role: 'user' as const,
      content: `更早消息 ${i}`,
      timestamp: 1699990000000 + i,
    }))
    await rerender([...older, ...page], { totalMessageCount: 13 })
    expect(bubbleCount(container)).toBe(13)
  })
})
