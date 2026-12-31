import EmployeeMemoryService from '../employee-memory.service'
import MemoryEntityService from './entity.service'
import MemoryProfileService from './profile.service'
import { MEMORY_ALWAYS_ON_MAX_CHARS } from '../employee-memory-types'

/**
 * 常驻记忆块组装：用户画像摘要 + 活跃项目指针 + 置顶/通用关键记忆。
 *
 * 放在稳定的 system 前缀里，字节尽量稳定以命中 KV cache；
 * 易变的「本轮召回」仍由 MemoryRetrievalService 注入 requestTail。
 */
class MemoryPromptService {
  private static instance: MemoryPromptService
  private memoryService: EmployeeMemoryService
  private entityService: MemoryEntityService
  private profileService: MemoryProfileService

  private constructor() {
    this.memoryService = EmployeeMemoryService.getInstance()
    this.entityService = MemoryEntityService.getInstance()
    this.profileService = MemoryProfileService.getInstance()
  }

  static getInstance(): MemoryPromptService {
    if (!MemoryPromptService.instance) {
      MemoryPromptService.instance = new MemoryPromptService()
    }
    return MemoryPromptService.instance
  }

  buildCoreMemoryPrompt(employeeId: string, maxChars = MEMORY_ALWAYS_ON_MAX_CHARS): string | undefined {
    const parts: string[] = []
    let used = 0
    const push = (text: string) => {
      if (!text) return
      if (used + text.length + 1 > maxChars) return
      parts.push(text)
      used += text.length + 1
    }

    const profile = this.profileService.formatProfilePrompt(Math.floor(maxChars * 0.45), employeeId)
    if (profile) push(`[User profile]\n${profile}`)

    const projects = this.entityService.getActiveProjects(employeeId, 3)
    if (projects.length > 0) {
      const lines = projects.map(p => `- ${p.name}${p.status ? ` (${p.status})` : ''}${p.summary ? `: ${p.summary}` : ''}`)
      push(`[Active projects]\n${lines.join('\n')}`)
    }

    const coreBudget = Math.max(0, maxChars - used - 120)
    const core = coreBudget > 120 ? this.memoryService.buildInjectionMemoryPrompt(employeeId, coreBudget) : undefined
    if (core) push(core)

    if (parts.length === 0) return undefined
    return `${parts.join('\n')}\nUse project_brief for a project brief, work_log for day/week/month summaries, and memory_search for other preferences, constraints, pitfalls, and conclusions.`
  }
}

export default MemoryPromptService
