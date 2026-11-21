import { describe, expect, it } from 'vitest'
import {
  extractConversationEntries,
  formatHistoryEntry,
  parseRelativeTime,
  type ButlerHistoryTaskEntry,
} from '../../../electron/main/services/butler/butler-history.service'

describe('butler / 历史任务', () => {
  it('抽取历史任务正文时剥离思考与工具过程', () => {
    const entries = extractConversationEntries([
      { role: 'user', content: '整理周报', timestamp: 1700000000000 },
      {
        role: 'assistant',
        content: '周报已完成',
        segments: [
          { type: 'thinking', content: '先读取资料' },
          { type: 'tool_call', content: 'file_read' },
          { type: 'answer', content: '周报已完成' },
        ],
      },
      { role: 'system', content: '忽略' },
    ])
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({ role: 'user', text: '整理周报' })
    expect(entries[1].text).toBe('周报已完成')
  })

  it('任务记录包含 id、员工、摘要与片段，便于模型继续读取详情', () => {
    const entry: ButlerHistoryTaskEntry = {
      type: 'task',
      conversationId: 'conv-1',
      title: 'E2E 历史周报任务',
      summary: '整理上周周报',
      snippet: '周报包含三部分',
      employeeId: 'e1',
      employeeName: 'E2E 执行者',
      messageCount: 4,
      updatedAt: 1700000000,
    }
    const text = formatHistoryEntry(entry)
    expect(text).toContain('[task]')
    expect(text).toContain('conversationId: conv-1')
    expect(text).toContain('E2E 执行者')
    expect(text).toContain('E2E 历史周报任务')
    expect(text).toContain('周报包含三部分')
  })

  it('相对时间按开始/结束边界解析', () => {
    const todayStart = parseRelativeTime('今天', 'start')!
    const todayEnd = parseRelativeTime('今天', 'end')!
    expect(todayEnd).toBeGreaterThan(todayStart)
    const yesterdayStart = parseRelativeTime('昨天', 'start')!
    expect(yesterdayStart).toBeLessThan(todayStart)
    const lastWeekStart = parseRelativeTime('上周', 'start')!
    const lastWeekEnd = parseRelativeTime('上周', 'end')!
    expect(lastWeekEnd - lastWeekStart).toBeGreaterThan(6 * 24 * 3600 - 10)
    expect(parseRelativeTime('最近7天', 'start')).toBeDefined()
    expect(parseRelativeTime('last 14 days', 'start')).toBeDefined()
    expect(parseRelativeTime('不存在的日期', 'start')).toBeUndefined()
  })
})
