import MemoryEntityService from '../../memory/entity.service'

/**
 * 项目简报工具：用户说「参考 XX 项目」时，先返回一屏简报与数据指针，
 * 需要细节再让模型用文件/KMS 工具下钻，避免把整个项目历史塞进上下文。
 */
export function createProjectBriefTool(employeeId: string): import('./types').ToolDefinition[] {
  const entityService = MemoryEntityService.getInstance()

  const projectBrief: import('./types').ToolDefinition = {
    id: 'project_brief',
    name: 'project_brief',
    title: '查看项目简报',
    summary: 'Get a compact brief for a project: goal, status, key facts, artifacts, and recent work.',
    description: [
      'Resolve a project by name or alias and return a compact brief: status, summary, key facts, artifact paths, and recent conversation cards.',
      'Use this when the user refers to a past project ("参考 XX 项目" / "the XX project") before reading files or asking follow-up questions.',
      'The brief contains pointers, not full documents. Use file/KMS tools for details.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Project name, alias, or entity id mentioned by the user',
        },
      },
      required: ['name'],
    },
    handler: (args: Record<string, any>) => {
      const name = String(args.name || '').trim()
      if (!name) return { success: false, error: '项目名称不能为空' }

      const { entity, candidates } = entityService.resolveEntity(name, employeeId)
      if (!entity) {
        if (candidates.length > 0) {
          return {
            success: true,
            output: [
              `找到多个可能匹配「${name}」的项目：`,
              ...candidates.map((c, i) => `${i + 1}. ${c.name}${c.status ? `（${c.status}）` : ''} — id=${c.id}`),
              '请让用户确认具体是哪一个，或改用 id 重新查询。',
            ].join('\n'),
            candidates: candidates.map(c => ({ id: c.id, name: c.name, status: c.status })),
          }
        }
        return {
          success: true,
          output: [
            `没有找到名为「${name}」的项目记忆。`,
            '可以尝试：1) 换用项目别名；2) 用 search_memories 检索相关事实；3) 用 search_conversations 搜索历史对话。',
          ].join('\n'),
        }
      }

      const brief = entityService.getProjectBrief(entity.id)
      if (!brief) {
        return { success: true, output: `已找到项目「${entity.name}」，但还没有可用的简报。` }
      }

      const output = entityService.formatProjectBrief(brief, 2400)
      return {
        success: true,
        output,
        project: {
          id: entity.id,
          name: entity.name,
          status: entity.status,
          aliases: entity.aliases,
        },
        facts: brief.facts,
        artifacts: brief.artifacts,
        recentWork: brief.cards.map(card => ({
          conversationId: card.conversation_id,
          title: card.title,
          outcome: card.outcome,
          updatedAt: card.updated_at,
        })),
      }
    },
    source: 'builtin',
    onDemand: false,
    permission: 'safe',
  }

  return [projectBrief]
}
