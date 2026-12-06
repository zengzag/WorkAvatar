import EmployeeMemoryService from '../../employee-memory.service'

/**
 * 热路径记忆写入/遗忘。
 *
 * 只在用户明确要求「记住 / 以后都这样 / 忘掉」时使用；后台提取仍负责从普通对话中沉淀。
 * 这样既保证显式偏好的即时生效，又不让模型把每个任务细节都写成记忆。
 */
export function createMemoryWriteTool(employeeId: string): import('./types').ToolDefinition[] {
  const memoryService = EmployeeMemoryService.getInstance()

  const writeMemory: import('./types').ToolDefinition = {
    id: 'memory_write',
    name: 'memory_write',
    title: '写入长期记忆',
    summary: 'Save an explicit durable preference, constraint, pitfall, or conclusion.',
    description: [
      'Save a durable memory only when the user explicitly asks to remember it, states a long-term preference/constraint, or corrects a rule.',
      'Do not save task narration, one-off details, or temporary state. Keep one self-contained fact, ≤150 characters.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'Durable fact/preference/constraint, self-contained' },
        topic: { type: 'string', description: 'Short category label' },
        memory_type: {
          type: 'string',
          enum: ['fact', 'preference', 'constraint', 'pitfall', 'conclusion'],
          description: 'Memory type; default preference',
        },
        importance: {
          type: 'string',
          enum: ['critical', 'normal', 'low'],
          description: 'Importance; default normal. Mark critical only for universal rules that apply to nearly all tasks; project/event-specific items must stay normal',
        },
        scope: {
          type: 'string',
          enum: ['employee', 'global'],
          description: 'employee (default) or global (user-level fact shared by all employees)',
        },
      },
      required: ['content'],
    },
    handler: (args: Record<string, any>) => {
      const content = String(args.content || '').trim()
      if (!content) return { success: false, error: '记忆内容不能为空' }
      const scope = args.scope === 'global' ? 'global' : 'employee'
      const memoryType = ['fact', 'preference', 'constraint', 'pitfall', 'conclusion'].includes(args.memory_type)
        ? args.memory_type
        : 'preference'
      const importance = ['critical', 'normal', 'low'].includes(args.importance) ? args.importance : 'normal'

      // 完全相同的既有记忆直接复用，避免同一句话反复写入
      const existing = memoryService.searchMemoriesForAgent(employeeId, content, { limit: 5, scope })
        .find(m => m.content.trim() === content)
      if (existing) {
        return { success: true, output: `已有相同记忆（id=${existing.id}），未重复写入。`, memory: existing }
      }

      const memory = memoryService.createMemory({
        employee_id: scope === 'global' ? undefined : employeeId,
        scope,
        content,
        topic: args.topic ? String(args.topic) : undefined,
        importance,
        memory_type: memoryType,
        source: 'manual',
        source_kind: 'chat',
      })
      return { success: true, output: `已写入长期记忆（id=${memory.id}）。`, memory }
    },
    source: 'builtin',
    onDemand: false,
    permission: 'safe',
  }

  const forgetMemory: import('./types').ToolDefinition = {
    id: 'memory_forget',
    name: 'memory_forget',
    title: '遗忘长期记忆',
    summary: 'Delete a durable memory when the user explicitly asks to forget it.',
    description: [
      'Delete a memory only when the user explicitly asks to forget it.',
      'If multiple memories match, return candidates and ask the user which one to delete; never delete silently.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What the user wants to forget' },
        id: { type: 'string', description: 'Optional exact memory id from a previous candidate list' },
      },
      required: [],
    },
    handler: (args: Record<string, any>) => {
      const id = String(args.id || '').trim()
      if (id) {
        const memory = memoryService.getMemory(id)
        if (!memory || memory.deleted_at) return { success: false, error: '记忆不存在或已删除' }
        memoryService.deleteMemory(id)
        return { success: true, output: `已遗忘记忆（id=${id}）。` }
      }

      const query = String(args.query || '').trim()
      if (!query) return { success: false, error: '请提供要遗忘的内容或记忆 id' }
      const matches = memoryService.searchMemoriesForAgent(employeeId, query, { limit: 5 })
      if (matches.length === 0) {
        return { success: true, output: `没有检索到与「${query}」相关的记忆。` }
      }
      if (matches.length === 1) {
        memoryService.deleteMemory(matches[0].id)
        return { success: true, output: `已遗忘：${matches[0].content}` }
      }
      return {
        success: true,
        output: [
          `找到 ${matches.length} 条相关记忆，请让用户确认要遗忘哪一条：`,
          ...matches.map((m, i) => `${i + 1}. ${m.content}（id=${m.id}）`),
        ].join('\n'),
        candidates: matches.map(m => ({ id: m.id, content: m.content })),
      }
    },
    source: 'builtin',
    onDemand: false,
    permission: 'safe',
  }

  return [writeMemory, forgetMemory]
}
