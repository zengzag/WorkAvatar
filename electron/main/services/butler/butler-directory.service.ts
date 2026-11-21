import DatabaseService from '../database.service'
import WorkspaceManagerService from '../workspace-manager.service'
import EmployeeRegistryService from '../employee-registry.service'
import kmsTokenizer from '../kms/kms-tokenizer.service'
import { createLogger } from '../logger'
import type { Employee } from '../../../shared/types'

const logger = createLogger('ButlerDirectory')

const CACHE_TTL_MS = 5000

export interface ButlerEmployeeProfile {
  id: string
  name: string
  source: 'user' | 'builtin' | 'plugin'
  description: string
  rules: string
  tools: string[]
  skills: string[]
  capabilities: string[]
  enabled: boolean
  pluginName?: string
}

interface CapabilityRule {
  tag: string
  test: (toolId: string) => boolean
}

const TOOL_CAPABILITY_RULES: CapabilityRule[] = [
  { tag: 'web', test: id => id.startsWith('web_') || id === 'web_search' },
  { tag: 'knowledge', test: id => id.startsWith('kms_') },
  { tag: 'calendar', test: id => id.startsWith('calendar_') },
  { tag: 'files', test: id => id.startsWith('file_') || id.startsWith('workspace_') },
  { tag: 'shell', test: id => id.startsWith('shell') || id === 'execute_command' },
  { tag: 'image', test: id => id.startsWith('image_') || id === 'generate_image' },
  { tag: 'notes', test: id => id.startsWith('notes_') },
  { tag: 'voice', test: id => id.startsWith('voice_') },
]

/** 常见诉求关键词 → 能力标签，用于把「查天气」这类领域词映射到工具能力 */
const QUERY_CAPABILITY_HINTS: Array<{ tag: string; keywords: string[] }> = [
  {
    tag: 'web',
    keywords: ['天气', '气温', '新闻', '资讯', '实时', '最新', '热搜', '汇率', '股价', '网页', '搜索', 'weather', 'news', 'search', 'web', 'latest', 'today'],
  },
  {
    tag: 'knowledge',
    keywords: ['资料', '文档', '知识库', '内部', '手册', '规范', '检索', 'kms', 'knowledge', 'document', 'manual'],
  },
  {
    tag: 'calendar',
    keywords: ['日程', '日历', '待办', '会议', '提醒', '排期', 'calendar', 'schedule', 'todo', 'meeting'],
  },
  {
    tag: 'files',
    keywords: ['文件', '目录', '读取', '写入', '整理', '归档', '批量', 'file', 'folder', 'directory', 'read', 'write'],
  },
  {
    tag: 'shell',
    keywords: ['代码', '脚本', '命令', '终端', '运行', '调试', 'code', 'script', 'shell', 'command', 'terminal'],
  },
  {
    tag: 'image',
    keywords: ['图片', '图像', '生成图', '海报', '插画', 'image', 'picture', 'poster', 'illustration'],
  },
  {
    tag: 'notes',
    keywords: ['笔记', '便签', '记录', 'notes', 'note'],
  },
]

const SOURCE_ORDER: Record<ButlerEmployeeProfile['source'], number> = {
  user: 0,
  builtin: 1,
  plugin: 2,
}

/** 从工具与技能派生能力标签（去重、稳定顺序） */
export function deriveCapabilities(tools: string[], skills: string[]): string[] {
  const tags: string[] = []
  const seen = new Set<string>()
  const push = (tag: string) => {
    const key = tag.trim().toLowerCase()
    if (!key || seen.has(key)) return
    seen.add(key)
    tags.push(key)
  }
  for (const tool of tools) {
    for (const rule of TOOL_CAPABILITY_RULES) {
      if (rule.test(tool)) push(rule.tag)
    }
  }
  for (const skill of skills) {
    const name = String(skill || '').trim()
    if (!name) continue
    if (/^(docx|pptx|xlsx|pdf|markdown|word|excel|ppt)$/i.test(name)) push(name.toLowerCase())
    else if (name.length <= 24) push(name.toLowerCase())
  }
  return tags
}

/** 查询文本 → 命中的能力标签 */
export function inferQueryCapabilities(query: string): string[] {
  const text = String(query || '').toLowerCase()
  if (!text) return []
  const tags: string[] = []
  for (const hint of QUERY_CAPABILITY_HINTS) {
    if (hint.keywords.some(keyword => text.includes(keyword.toLowerCase()))) tags.push(hint.tag)
  }
  return tags
}

export function tokenizeSearchQuery(query: string): string[] {
  return kmsTokenizer.segmentForSearch(String(query || '')).slice(0, 12)
}

/**
 * 员工能力评分：名称 > 能力/工具 > 描述 > 规则。
 * 领域关键词（天气/日程/文档等）命中对应工具能力时额外加权，避免只看名称。
 */
export function scoreEmployeeProfile(profile: ButlerEmployeeProfile, query: string): number {
  if (!profile.enabled) return 0
  const text = String(query || '').trim().toLowerCase()
  if (!text) return 1
  const terms = tokenizeSearchQuery(text)
  const name = profile.name.toLowerCase()
  const description = profile.description.toLowerCase()
  const rules = profile.rules.toLowerCase()
  const capabilities = profile.capabilities.join(' ').toLowerCase()
  const toolText = profile.tools.join(' ').toLowerCase()
  const skillText = profile.skills.join(' ').toLowerCase()

  let score = 0
  if (name === text) score += 60
  if (name.includes(text)) score += 24
  for (const term of terms) {
    if (name.includes(term)) score += 10
    if (capabilities.includes(term) || toolText.includes(term) || skillText.includes(term)) score += 6
    if (description.includes(term)) score += 4
    if (rules.includes(term)) score += 1
  }

  const queryCapabilities = inferQueryCapabilities(text)
  for (const tag of queryCapabilities) {
    if (profile.capabilities.includes(tag)) score += 12
    if (profile.tools.some(tool => TOOL_CAPABILITY_RULES.some(rule => rule.tag === tag && rule.test(tool)))) score += 6
  }
  return score
}

export function formatEmployeeProfile(profile: ButlerEmployeeProfile, options: { detailed?: boolean } = {}): string {
  const caps = profile.capabilities.length > 0 ? ` · capabilities: ${profile.capabilities.slice(0, 8).join(',')}` : ''
  const source = profile.source === 'plugin' && profile.pluginName ? `plugin:${profile.pluginName}` : profile.source
  const description = profile.description.trim().replace(/\s+/g, ' ').slice(0, options.detailed ? 500 : 110)
  const lines = [`[${profile.id}] ${profile.name} (${source})${caps} — ${description || 'no description'}`]
  if (options.detailed) {
    if (profile.tools.length > 0) lines.push(`  tools: ${profile.tools.slice(0, 24).join(', ')}`)
    if (profile.skills.length > 0) lines.push(`  skills: ${profile.skills.slice(0, 12).join(', ')}`)
    const rules = profile.rules.trim().replace(/\s+/g, ' ').slice(0, 360)
    if (rules) lines.push(`  rules: ${rules}`)
  }
  return lines.join('\n')
}

export interface ButlerResolveResult {
  profile?: ButlerEmployeeProfile
  error?: string
  /** 通过模糊名称命中时的原始输入 */
  resolvedFrom?: string
}

export function resolveEmployeeProfile(
  profiles: ButlerEmployeeProfile[],
  params: { employeeId?: string; employeeName?: string },
): ButlerResolveResult {
  const enabled = profiles.filter(profile => profile.enabled)
  const id = String(params.employeeId || '').trim()
  if (id) {
    const found = enabled.find(profile => profile.id === id)
    if (found) return { profile: found }
    return { error: `Unknown or disabled employee id: ${id}` }
  }

  const name = String(params.employeeName || '').trim()
  if (!name) return { error: 'employee_id or employee_name is required' }
  const lower = name.toLowerCase()

  const exact = enabled.filter(profile => profile.name.toLowerCase() === lower)
  if (exact.length === 1) return { profile: exact[0] }
  if (exact.length > 1) {
    return { error: `Multiple employees are named "${name}": ${exact.map(profile => profile.id).join(', ')}. Use employee_id.` }
  }

  const fuzzy = enabled.filter(profile => {
    const profileName = profile.name.toLowerCase()
    return profileName.includes(lower) || lower.includes(profileName)
  })
  if (fuzzy.length === 1) return { profile: fuzzy[0], resolvedFrom: name }
  if (fuzzy.length > 1) {
    return {
      error: `Ambiguous employee name "${name}". Candidates: ${fuzzy.map(profile => `${profile.id}(${profile.name})`).join(', ')}. Use employee_id.`,
    }
  }

  const suffix = enabled.filter(profile => profile.id.split(':').pop()?.toLowerCase() === lower)
  if (suffix.length === 1) return { profile: suffix[0], resolvedFrom: name }

  const suggestions = enabled
    .map(profile => ({ profile, score: scoreEmployeeProfile(profile, name) }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
  const hint = suggestions.length > 0
    ? ` Closest matches: ${suggestions.map(item => `${item.profile.id}(${item.profile.name})`).join(', ')}.`
    : ''
  return { error: `No enabled employee matches "${name}".${hint} Never invent employee ids; call butler_employee_search first.` }
}

/**
 * 管家员工目录：把可用执行者、能力标签与解析逻辑集中在一处。
 * 目录只读，5 秒缓存，避免每轮重复查询员工工具/技能表。
 */
class ButlerDirectoryService {
  private static instance: ButlerDirectoryService
  private cache: { at: number; profiles: ButlerEmployeeProfile[] } | null = null

  static getInstance(): ButlerDirectoryService {
    if (!ButlerDirectoryService.instance) {
      ButlerDirectoryService.instance = new ButlerDirectoryService()
    }
    return ButlerDirectoryService.instance
  }

  invalidate(): void {
    this.cache = null
  }

  list(): ButlerEmployeeProfile[] {
    const now = Date.now()
    if (this.cache && now - this.cache.at < CACHE_TTL_MS) return this.cache.profiles
    try {
      const profiles = this.load()
      this.cache = { at: now, profiles }
      return profiles
    } catch (err: any) {
      logger.warn('加载管家员工目录失败:', err?.message || err)
      return this.cache?.profiles || []
    }
  }

  listEnabled(): ButlerEmployeeProfile[] {
    return this.list().filter(profile => profile.enabled)
  }

  get(employeeId: string): ButlerEmployeeProfile | null {
    return this.list().find(profile => profile.id === employeeId) || null
  }

  search(query: string, limit = 5): Array<{ profile: ButlerEmployeeProfile; score: number }> {
    const text = String(query || '').trim()
    const max = Math.max(1, Math.min(10, limit))
    const enabled = this.listEnabled()
    if (!text) return enabled.slice(0, max).map(profile => ({ profile, score: 0 }))
    return enabled
      .map(profile => ({ profile, score: scoreEmployeeProfile(profile, text) }))
      .filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score || a.profile.name.localeCompare(b.profile.name))
      .slice(0, max)
  }

  resolve(params: { employeeId?: string; employeeName?: string }): ButlerResolveResult {
    return resolveEmployeeProfile(this.list(), params)
  }

  /** 每轮注入的紧凑目录：只给 id、名称、来源、能力标签与短描述 */
  formatDirectoryBlock(limit = 40): string {
    const profiles = this.listEnabled()
      .slice()
      .sort((a, b) => SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source] || a.name.localeCompare(b.name))
      .slice(0, Math.max(1, Math.min(60, limit)))
    const header = '<employee_directory note="enabled executors; use the exact id; match by capability, not only by name. Realtime/public facts (weather, news, prices) → capability web; schedule/todo → calendar; internal docs → knowledge; document/spreadsheet/slides → docx/pptx/xlsx; code → shell; images → image.">'
    if (profiles.length === 0) {
      return `${header}\nNo enabled digital employees. Do not invent executors.\n</employee_directory>`
    }
    return `${header}\n${profiles.map(profile => formatEmployeeProfile(profile)).join('\n')}\n</employee_directory>`
  }

  /** 员工搜索工具输出 */
  formatSearchResult(query: string, limit = 5): string {
    const results = this.search(query, limit)
    if (results.length === 0) {
      return `No enabled employee matches "${query}". Tell the user no executor fits and offer to create one; do not do specialist work yourself.`
    }
    return results
      .map(item => formatEmployeeProfile(item.profile, { detailed: true }))
      .join('\n\n')
  }

  private load(): ButlerEmployeeProfile[] {
    const db = DatabaseService.getInstance().getDb()
    const registry = EmployeeRegistryService.getInstance()
    const profiles: ButlerEmployeeProfile[] = []

    const userEmployees = WorkspaceManagerService.getInstance().getEmployeeList()
      .filter(employee => !employee.is_registered)
    for (const employee of userEmployees) {
      profiles.push(this.fromDbEmployee(employee, db))
    }

    for (const employee of registry.listRegistered()) {
      profiles.push({
        id: employee.id,
        name: employee.name,
        source: employee.source === 'plugin' ? 'plugin' : employee.source === 'builtin' ? 'builtin' : 'user',
        description: employee.description || '',
        rules: employee.rules || '',
        tools: [...(employee.defaultTools || [])],
        skills: [...(employee.defaultSkills || [])],
        capabilities: deriveCapabilities(employee.defaultTools || [], employee.defaultSkills || []),
        enabled: registry.isEnabled(employee.id),
        pluginName: employee.plugin_name || undefined,
      })
    }

    return profiles
  }

  private fromDbEmployee(employee: Employee, db: ReturnType<DatabaseService['getDb']>): ButlerEmployeeProfile {
    const toolRows = db.prepare(
      "SELECT tool_id FROM employee_tools WHERE employee_id = ? AND tool_mode != 'off' ORDER BY tool_id"
    ).all(employee.id) as Array<{ tool_id?: string }>
    const skillRows = db.prepare(
      `SELECT s.name AS name FROM employee_skills es
       JOIN installed_skills s ON s.id = es.skill_id
       WHERE es.employee_id = ? AND es.is_enabled = 1 ORDER BY s.name`
    ).all(employee.id) as Array<{ name?: string }>
    let profileDescription = employee.description || ''
    if (!profileDescription && employee.profile_json) {
      try {
        const parsed = JSON.parse(employee.profile_json)
        profileDescription = String(parsed?.roleDescription || '')
      } catch { /* ignore */ }
    }
    const tools = toolRows.map(row => row.tool_id || '').filter(Boolean)
    const skills = skillRows.map(row => row.name || '').filter(Boolean)
    return {
      id: employee.id,
      name: employee.name,
      source: 'user',
      description: profileDescription,
      rules: employee.rules || '',
      tools,
      skills,
      capabilities: deriveCapabilities(tools, skills),
      enabled: EmployeeRegistryService.getInstance().isEnabled(employee.id),
    }
  }
}

export default ButlerDirectoryService
