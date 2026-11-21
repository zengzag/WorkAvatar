import { describe, expect, it } from 'vitest'
import {
  parseMemoryCandidates,
  selectRelevantMemories,
  shouldExtractDurableMemory,
} from '../../../electron/main/services/butler/butler-memory.service'

describe('butler / 记忆提取与选择', () => {
  it('只对包含长期偏好信号的用户消息触发自动提取', () => {
    expect(shouldExtractDurableMemory('帮我整理上周的周报')).toBe(false)
    expect(shouldExtractDurableMemory('以后周报都交给文档助手')).toBe(true)
    expect(shouldExtractDurableMemory('Remember to always deliver PDF')).toBe(true)
  })

  it('解析模型输出：容忍代码块与前后说明，过滤空内容并限长', () => {
    const raw = '```json\n[{"key":"routing_weather","topic":"路由","content":"天气查询交给资料搜索助手"},\n{"key":"","content":""}]\n```'
    const parsed = parseMemoryCandidates(raw)
    expect(parsed).toHaveLength(1)
    expect(parsed[0].key).toBe('routing_weather')
    expect(parsed[0].content).toBe('天气查询交给资料搜索助手')
  })

  it('非 JSON 输出不产生记忆', () => {
    expect(parseMemoryCandidates('没有需要记住的内容')).toEqual([])
  })

  it('相关记忆优先，不足时用最近的记忆补齐', () => {
    const memories = [
      { key: 'delivery_format', topic: '交付', content: '报告统一导出 PDF' },
      { key: 'routing_weather', topic: '路由', content: '天气查询交给资料搜索助手' },
      { key: 'report_language', topic: '语言', content: '报告使用中文' },
    ]
    const picked = selectRelevantMemories(memories, '查一下天气', 2)
    expect(picked[0].key).toBe('routing_weather')
    expect(picked).toHaveLength(2)
  })
})
