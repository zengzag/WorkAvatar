import MemoryProfileService from '../../memory/profile.service'
import MemoryRefinementService from '../../memory-refinement.service'

/**
 * 工作日志工具：从会话卡按日/周/月汇总，回答「我这周/这个月在做什么」。
 * 不重新读原文；LLM 不可用时退化为按会话卡列要点。
 */
export function createWorkLogTool(employeeId: string): import('./types').ToolDefinition[] {
  const profileService = MemoryProfileService.getInstance()

  const workLog: import('./types').ToolDefinition = {
    id: 'work_log',
    name: 'work_log',
    title: '查看工作日志',
    summary: 'Summarize what the user did in a day, week, or month from conversation cards.',
    description: [
      'Summarize the user\'s work for a period (day/week/month) from conversation cards.',
      'Use this for "我这周做了什么" / "这个月重点是什么" / "what did I do last week".',
      'The result is a compact digest; use search_conversations or project_brief for details.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        period: {
          type: 'string',
          enum: ['day', 'week', 'month'],
          description: 'Period to summarize; default week',
        },
        date: {
          type: 'string',
          description: 'Optional anchor date YYYY-MM-DD; defaults to today',
        },
      },
      required: [],
    },
    handler: async (args: Record<string, any>) => {
      const rawPeriod = String(args.period || 'week')
      const period: 'day' | 'week' | 'month' = rawPeriod === 'day' || rawPeriod === 'month' ? rawPeriod : 'week'
      const date = typeof args.date === 'string' && args.date.trim() ? args.date.trim() : undefined

      let providerId: string | undefined
      let modelId: string | undefined
      try {
        const resolved = await MemoryRefinementService.getInstance().resolveEmployeeLLM()
        providerId = resolved?.providerId
        modelId = resolved?.modelId
      } catch { /* 没有可用模型时走启发式汇总 */ }

      try {
        const digest = await profileService.getWorkLog(period, date, providerId, modelId, employeeId)
        return {
          success: true,
          output: profileService.formatWorkLog(digest),
          digest,
        }
      } catch (err: any) {
        return { success: false, error: `工作日志生成失败: ${err?.message || err}` }
      }
    },
    source: 'builtin',
    onDemand: false,
    permission: 'safe',
  }

  return [workLog]
}
