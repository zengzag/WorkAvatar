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

const Harness: React.FC<{ messages: MessageWithThought[] }> = ({ messages }) => {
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
        hasOlderMessages={false}
      />
    </div>
  )
}

const pendings: Array<() => Promise<void>> = []
afterEach(async () => {
  while (pendings.length) await pendings.pop()!()
  vi.restoreAllMocks()
})

async function renderList(messages: MessageWithThought[]) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const rerender = async (next: MessageWithThought[]) => {
    await act(async () => {
      root.render(
        <ConfigProvider>
          <AntApp>
            <Harness messages={next} />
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
