import { describe, expect, it } from 'vitest'
import {
  deriveCapabilities,
  formatEmployeeProfile,
  resolveEmployeeProfile,
  scoreEmployeeProfile,
  type ButlerEmployeeProfile,
} from '../../../electron/main/services/butler/butler-directory.service'

function profile(overrides: Partial<ButlerEmployeeProfile> = {}): ButlerEmployeeProfile {
  return {
    id: 'e_doc',
    name: '文档助手',
    source: 'user',
    description: '负责写作、合同与周报整理。',
    rules: '你是文档助手，擅长长文写作与合同条款审阅。',
    tools: ['file_read', 'file_write', 'docx'],
    skills: ['docx'],
    capabilities: ['files', 'docx'],
    enabled: true,
    ...overrides,
  }
}

const weather = profile({
  id: 'builtin:knowledge-base',
  name: '资料搜索助手',
  source: 'builtin',
  description: '通用信息搜索助手：本地资料库检索 + 网络搜索双通道。',
  rules: '信息检索是核心职责，实时或公开信息使用网络搜索。',
  tools: ['kms_search', 'web_search', 'web_fetch'],
  capabilities: deriveCapabilities(['kms_search', 'web_search', 'web_fetch'], []),
})

const calendar = profile({
  id: 'plugin:calendar:calendar-assistant',
  name: '日历助手',
  source: 'plugin',
  description: '管理日程事件与待办清单。',
  rules: '专注日程与待办。',
  tools: ['calendar_event_list', 'calendar_todo_list'],
  capabilities: deriveCapabilities(['calendar_event_list', 'calendar_todo_list'], []),
})

describe('butler / 员工能力目录', () => {
  it('从工具与技能派生能力标签', () => {
    const caps = deriveCapabilities(['web_search', 'kms_search', 'file_read', 'calendar_event_list'], ['docx', 'pptx'])
    expect(caps).toEqual(expect.arrayContaining(['web', 'knowledge', 'files', 'calendar', 'docx', 'pptx']))
  })

  it('查天气时优先命中具备网络搜索能力的员工', () => {
    const weatherScore = scoreEmployeeProfile(weather, '明天北京天气怎么样')
    const docScore = scoreEmployeeProfile(profile(), '明天北京天气怎么样')
    expect(weatherScore).toBeGreaterThan(docScore)
  })

  it('日程请求优先命中日历员工', () => {
    const calendarScore = scoreEmployeeProfile(calendar, '看看今天的待办和会议')
    const docScore = scoreEmployeeProfile(profile(), '看看今天的待办和会议')
    expect(calendarScore).toBeGreaterThan(docScore)
  })

  it('精确名称、模糊名称与歧义名称的解析', () => {
    expect(resolveEmployeeProfile([weather, profile()], { employeeName: '资料搜索助手' }).profile?.id)
      .toBe('builtin:knowledge-base')
    expect(resolveEmployeeProfile([weather, profile()], { employeeName: '搜索助手' }).profile?.id)
      .toBe('builtin:knowledge-base')

    const ambiguous = resolveEmployeeProfile([
      profile({ id: 'a', name: '天气助手' }),
      profile({ id: 'b', name: '天气助手' }),
    ], { employeeName: '天气助手' })
    expect(ambiguous.profile).toBeUndefined()
    expect(ambiguous.error).toContain('Multiple employees')
  })

  it('停用员工不参与解析，未知名称给出候选而不是编造', () => {
    const disabled = resolveEmployeeProfile([profile({ enabled: false, id: 'off', name: '离线助手' })], { employeeName: '离线助手' })
    expect(disabled.profile).toBeUndefined()
    expect(disabled.error).toContain('No enabled employee')

    const unknown = resolveEmployeeProfile([weather], { employeeName: '天气专家' })
    expect(unknown.profile).toBeUndefined()
    expect(unknown.error).toContain('butler_employee_search')
  })

  it('目录行包含 id、能力标签与短描述', () => {
    const line = formatEmployeeProfile(weather)
    expect(line).toContain('[builtin:knowledge-base]')
    expect(line).toContain('资料搜索助手')
    expect(line).toContain('capabilities:')
    expect(line).toContain('web')
  })
})
