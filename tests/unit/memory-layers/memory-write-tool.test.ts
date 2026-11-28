/**
 * 热路径记忆工具测试：memory_write / memory_forget。
 * 只验证工具契约与去重/歧义保护，不依赖真实数据库。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const state = vi.hoisted(() => ({
  searchResults: [] as any[],
  memory: undefined as any,
  created: [] as any[],
  deleted: [] as string[],
}))

vi.mock('../../../electron/main/services/employee-memory.service', () => ({
  default: {
    getInstance: () => ({
      searchMemoriesForAgent: vi.fn(() => state.searchResults),
      createMemory: vi.fn((params: any) => {
        state.created.push(params)
        return { id: 'm-new', ...params }
      }),
      getMemory: vi.fn((id: string) => (id === 'm1' ? { id: 'm1', content: 'x', deleted_at: null } : undefined)),
      deleteMemory: vi.fn((id: string) => { state.deleted.push(id); return true }),
    }),
  },
}))

import { createMemoryWriteTool } from '../../../electron/main/services/agent/tools/memory-write.tool'

const [writeTool, forgetTool] = createMemoryWriteTool('e1')

beforeEach(() => {
  state.searchResults = []
  state.created = []
  state.deleted = []
})

describe('memory-write tool', () => {
  it('空内容拒绝写入', () => {
    const result = writeTool.handler({ content: '   ' })
    expect(result.success).toBe(false)
  })

  it('相同内容已存在时不重复写入', () => {
    state.searchResults = [{ id: 'm1', content: '用户偏好简洁回复' }]
    const result = writeTool.handler({ content: '用户偏好简洁回复' })
    expect(result.success).toBe(true)
    expect(result.memory.id).toBe('m1')
    expect(state.created).toHaveLength(0)
  })

  it('写入时携带类型、重要性与来源', () => {
    const result = writeTool.handler({
      content: '对外邮件必须抄送经理',
      memory_type: 'constraint',
      importance: 'critical',
      scope: 'global',
    })
    expect(result.success).toBe(true)
    expect(state.created[0]).toMatchObject({
      scope: 'global',
      memory_type: 'constraint',
      importance: 'critical',
      source: 'manual',
      source_kind: 'chat',
    })
  })

  it('遗忘：无匹配、单条删除、多条返回候选', () => {
    expect(forgetTool.handler({ query: '不存在' }).success).toBe(true)

    state.searchResults = [{ id: 'm1', content: '旧偏好' }]
    const single = forgetTool.handler({ query: '旧偏好' })
    expect(single.success).toBe(true)
    expect(state.deleted).toEqual(['m1'])

    state.searchResults = [
      { id: 'm1', content: '旧偏好 A' },
      { id: 'm2', content: '旧偏好 B' },
    ]
    const multiple = forgetTool.handler({ query: '旧偏好' })
    expect(multiple.success).toBe(true)
    expect(multiple.candidates).toHaveLength(2)
    expect(state.deleted).toEqual(['m1'])
  })

  it('遗忘：指定 id 直接删除', () => {
    const result = forgetTool.handler({ id: 'm1' })
    expect(result.success).toBe(true)
    expect(state.deleted).toEqual(['m1'])
  })
})
