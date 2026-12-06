/**
 * 分层记忆集成测试：会话卡 → 项目实体 → 项目简报 → 工作日志 → 检索。
 *
 * 用 node:sqlite 真实建表，只 mock 外部 LLM 与会话消息源，
 * 验证新表结构、卡片落库、实体别名解析与按需检索的端到端行为。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { migrateMemorySchema } from '../../../electron/main/services/employee-memory-migrations'

const dbState = vi.hoisted(() => ({ db: null as any }))
const messagesState = vi.hoisted(() => ({ messages: [] as any[] }))
const llmState = vi.hoisted(() => ({ output: '' }))

vi.mock('../../../electron/main/services/database.service', () => ({
  default: { getInstance: () => ({ getDb: () => dbState.db }) },
}))

vi.mock('../../../electron/main/services/conversation-message-store.service', () => ({
  default: { getInstance: () => ({ getAll: () => messagesState.messages }) },
  extractMessageArtifacts: (message: any) => message?.artifacts || [],
}))

vi.mock('../../../electron/main/services/memory/memory-llm', () => ({
  memoryLlmChat: vi.fn(async () => llmState.output),
}))

import ConversationCardService from '../../../electron/main/services/memory/conversation-card.service'
import MemoryEntityService from '../../../electron/main/services/memory/entity.service'
import MemoryProfileService from '../../../electron/main/services/memory/profile.service'
import MemoryRetrievalService from '../../../electron/main/services/memory/retrieval.service'
import MemoryPromptService from '../../../electron/main/services/memory/prompt.service'
import EmployeeMemoryService from '../../../electron/main/services/employee-memory.service'

function createDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE employees (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT (unixepoch()));
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      employee_id TEXT NOT NULL,
      title TEXT DEFAULT '',
      summary TEXT DEFAULT '',
      messages_json TEXT NOT NULL DEFAULT '[]',
      message_count INTEGER DEFAULT 0,
      last_message_at INTEGER,
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE conversation_messages (
      conversation_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      data_json TEXT NOT NULL,
      artifacts_json TEXT NOT NULL DEFAULT '[]',
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
      PRIMARY KEY (conversation_id, message_id)
    );
    CREATE TABLE employee_memories (
      id TEXT PRIMARY KEY,
      employee_id TEXT NOT NULL,
      key TEXT NOT NULL,
      topic TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      is_pinned BOOLEAN NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'auto',
      last_referenced_at INTEGER,
      importance TEXT NOT NULL DEFAULT 'normal',
      deleted_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE VIRTUAL TABLE employee_memories_fts USING fts5(
      key, topic, content, memory_id UNINDEXED, employee_id UNINDEXED,
      tokenize='unicode61', prefix='2,3'
    );
  `)
  const anyDb = db as unknown as {
    transaction<T extends (...args: any[]) => any>(fn: T): (...args: Parameters<T>) => ReturnType<T>
  }
  anyDb.transaction = (fn) => (...args) => {
    db.exec('BEGIN')
    try {
      const result = fn(...args)
      db.exec('COMMIT')
      return result
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }
  return db
}

beforeEach(() => {
  dbState.db = createDb()
  migrateMemorySchema(dbState.db)
  dbState.db.prepare('INSERT INTO employees (id, name) VALUES (?, ?)').run('e1', '小助手')
  const now = Math.floor(Date.now() / 1000)
  dbState.db.prepare(`
    INSERT INTO conversations (id, employee_id, title, message_count, last_message_at)
    VALUES (?, ?, ?, ?, ?)
  `).run('c1', 'e1', '星云项目周报', 4, now - 600)
  messagesState.messages = [
    { role: 'user', content: '我们继续做星云项目，参考一下上个月的数据。' },
    { role: 'assistant', content: '好的，星云项目上个月的数据在资料库的「星云-数据」合集里。' },
    { role: 'user', content: '把周报按老板喜欢的简洁风格整理。' },
    { role: 'assistant', content: '已整理成周报，结论在前，数据在后。', artifacts: [{ name: '星云周报.docx', path: 'D:/work/星云周报.docx' }] },
  ]
  llmState.output = ''
  ;(ConversationCardService as any).instance = undefined
  ;(MemoryEntityService as any).instance = undefined
  ;(MemoryProfileService as any).instance = undefined
  ;(MemoryRetrievalService as any).instance = undefined
  ;(MemoryPromptService as any).instance = undefined
  ;(EmployeeMemoryService as any).instance = undefined
})

afterEach(() => vi.restoreAllMocks())

describe('分层记忆 / 会话卡', () => {
  it('无 LLM 时生成启发式卡片，并写回 conversations.summary', async () => {
    const card = await ConversationCardService.getInstance().generateForConversation('c1')
    expect(card).toBeTruthy()
    expect(card!.title).toBe('星云项目周报')
    expect(card!.goal).toContain('星云项目')
    expect(card!.outcome).toContain('周报')
    expect(card!.artifacts[0].path).toBe('D:/work/星云周报.docx')
    const conv = dbState.db.prepare('SELECT summary FROM conversations WHERE id = ?').get('c1') as { summary: string }
    expect(conv.summary).toContain('星云项目')
  })

  it('LLM 返回项目与别名后，自动建立项目实体并可解析别名', async () => {
    llmState.output = JSON.stringify({
      title: '星云项目周报',
      goal: '完成星云项目周报',
      outcome: '周报已生成，结论在前',
      decisions: ['周报要结论先行'],
      open_questions: [],
      tags: ['星云', '周报'],
      summary: '星云项目周报已完成，结论先行。',
      status: 'done',
      project: { name: '星云项目', aliases: ['星云'], summary: '内部数据平台项目' },
      entities: [{ type: 'person', name: '老板', summary: '偏好简洁风格' }],
    })

    const card = await ConversationCardService.getInstance().generateForConversation('c1', 'p1', 'm1')
    expect(card?.summary).toContain('结论先行')

    const resolved = MemoryEntityService.getInstance().resolveEntity('星云', 'e1')
    expect(resolved.entity?.name).toBe('星云项目')

    const brief = MemoryEntityService.getInstance().getProjectBrief(resolved.entity!.id)
    expect(brief?.cards[0].conversation_id).toBe('c1')
    expect(brief?.artifacts[0].path).toBe('D:/work/星云周报.docx')
  })

  it('项目卡可编辑与删除，删除后不再解析到', async () => {
    llmState.output = JSON.stringify({
      title: '星云项目周报',
      goal: '完成星云项目周报',
      outcome: '周报已生成',
      summary: '完成星云项目周报。',
      status: 'done',
      project: { name: '星云项目', aliases: ['星云'], summary: '内部数据平台项目' },
    })
    await ConversationCardService.getInstance().generateForConversation('c1', 'p1', 'm1')
    const entity = MemoryEntityService.getInstance().resolveEntity('星云', 'e1').entity!
    const updated = MemoryEntityService.getInstance().updateEntity(entity.id, {
      name: '星云数据平台',
      aliases: ['星云', 'Nebula'],
      status: 'paused',
      summary: '已暂停的内部数据平台',
    })
    expect(updated?.name).toBe('星云数据平台')
    expect(MemoryEntityService.getInstance().resolveEntity('Nebula', 'e1').entity?.id).toBe(entity.id)

    expect(MemoryEntityService.getInstance().deleteEntity(entity.id)).toBe(true)
    expect(MemoryEntityService.getInstance().resolveEntity('星云', 'e1').entity).toBeUndefined()
  })

  it('会话卡可删除，原始会话保留', async () => {
    const card = await ConversationCardService.getInstance().generateForConversation('c1')
    expect(card).toBeTruthy()
    expect(ConversationCardService.getInstance().deleteCard('c1')).toBe(true)
    expect(ConversationCardService.getInstance().getCard('c1')).toBeUndefined()
    const conv = dbState.db.prepare('SELECT id FROM conversations WHERE id = ?').get('c1')
    expect(conv).toBeTruthy()
  })
})

describe('分层记忆 / 工作日志与检索', () => {
  it('常驻记忆块包含画像、活跃项目和核心事实', async () => {
    llmState.output = JSON.stringify({
      title: '星云项目周报',
      goal: '完成星云项目周报',
      outcome: '周报已生成',
      summary: '完成星云项目周报。',
      status: 'done',
      project: { name: '星云项目', aliases: ['星云'], summary: '内部数据平台项目' },
    })
    await ConversationCardService.getInstance().generateForConversation('c1', 'p1', 'm1')

    MemoryProfileService.getInstance().saveProfile({
      identity: '产品经理',
      role: '负责增长',
      organization: '示例公司',
      domains: ['数据平台'],
      goals: ['提升留存'],
      active_projects: [{ name: '星云项目', status: 'active', summary: '内部数据平台项目' }],
      preferences: ['回复简洁'],
      constraints: [],
      artifact_expectations: ['周报结论先行'],
      interests: [],
      people: [],
      tools: [],
    })
    EmployeeMemoryService.getInstance().createMemory({
      employee_id: 'e1',
      scope: 'employee',
      content: '周报必须结论先行',
      topic: '用户偏好',
      is_pinned: true,
    })

    const prompt = MemoryPromptService.getInstance().buildCoreMemoryPrompt('e1', 3000)
    expect(prompt).toContain('User: 产品经理')
    expect(prompt).toContain('星云项目')
    expect(prompt).toContain('周报必须结论先行')
  })

  it('按周汇总会话卡，并缓存结果', async () => {
    llmState.output = JSON.stringify({
      title: '星云项目周报',
      goal: '完成星云项目周报',
      outcome: '周报已生成',
      summary: '完成星云项目周报。',
      status: 'done',
      project: { name: '星云项目', aliases: ['星云'], summary: '内部数据平台项目' },
    })
    await ConversationCardService.getInstance().generateForConversation('c1', 'p1', 'm1')

    const digest = await MemoryProfileService.getInstance().getWorkLog('week')
    expect(digest.summary.length).toBeGreaterThan(0)
    expect(digest.highlights.join(' ')).toContain('星云')

    const cached = await MemoryProfileService.getInstance().getWorkLog('week')
    expect(cached.id).toBe(digest.id)

    expect(MemoryProfileService.getInstance().deleteWorkLog('week')).toBe(true)
    const rebuilt = await MemoryProfileService.getInstance().getWorkLog('week')
    expect(rebuilt.id).toBe(digest.id)
  })

  it('用户提到项目别名时，检索结果包含项目简报', async () => {
    llmState.output = JSON.stringify({
      title: '星云项目周报',
      goal: '完成星云项目周报',
      outcome: '周报已生成',
      summary: '完成星云项目周报。',
      status: 'done',
      project: { name: '星云项目', aliases: ['星云'], summary: '内部数据平台项目' },
    })
    await ConversationCardService.getInstance().generateForConversation('c1', 'p1', 'm1')
    vi.spyOn(EmployeeMemoryService.getInstance(), 'recallRelevantMemories').mockResolvedValue([])

    const items = await MemoryRetrievalService.getInstance().retrieve('e1', '参考一下星云项目')
    expect(items.some(item => item.kind === 'entity' && item.title === '星云项目')).toBe(true)
  })
})
