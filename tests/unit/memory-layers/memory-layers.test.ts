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
import { migrateLayeredMemorySchema } from '../../../electron/main/services/memory/memory-schema'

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
    }, 'e1')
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

  it('工作日志支持列出历史并按 id 删除', async () => {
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
    const logs = MemoryProfileService.getInstance().listWorkLogs({ limit: 20 })
    expect(logs.items.some(item => item.id === digest.id)).toBe(true)
    expect(MemoryProfileService.getInstance().deleteWorkLogById(digest.id)).toBe(true)
    expect(MemoryProfileService.getInstance().listWorkLogs({ limit: 20 }).items.some(item => item.id === digest.id)).toBe(false)
  })

  it('全局会话摘要列表带上员工名称', async () => {
    await ConversationCardService.getInstance().generateForConversation('c1')
    const cards = ConversationCardService.getInstance().listCards(undefined, 10)
    expect(cards.length).toBeGreaterThan(0)
    expect(cards[0].employee_name).toBe('小助手')
  })
})

describe('分层记忆 / 项目自动去重与手动合并', () => {
  it('近义项目名自动并入已有项目并保留人工状态与摘要', () => {
    const entityService = MemoryEntityService.getInstance()
    const first = entityService.upsertEntity({
      type: 'project',
      name: '星云项目',
      aliases: ['星云'],
      summary: '内部数据平台项目',
      status: 'paused',
      employeeId: 'e1',
    })!
    const second = entityService.upsertEntity({
      type: 'project',
      name: '星云数据系统',
      summary: '新的摘要',
      employeeId: 'e1',
    })!
    expect(second.id).toBe(first.id)
    expect(second.name).toBe('星云项目')
    expect(second.status).toBe('paused')
    expect(second.summary).toBe('内部数据平台项目')
    expect(second.aliases).toContain('星云数据系统')
    expect(entityService.listEntities('e1', 50, 'project')).toHaveLength(1)
  })

  it('按类型筛选项目时不会被同员工的 topic 实体挤掉', () => {
    const entityService = MemoryEntityService.getInstance()
    entityService.upsertEntity({ type: 'project', name: '星云项目', summary: '内部数据平台项目', employeeId: 'e1' })
    for (let i = 0; i < 25; i++) {
      entityService.upsertEntity({
        type: 'topic',
        name: `主题 ${i}`,
        scope: 'employee',
        employeeId: 'e1',
      })
    }
    const projects = entityService.listEntities('e1', 5, 'project')
    expect(projects).toHaveLength(1)
    expect(projects[0].name).toBe('星云项目')
  })

  it('编号不同的项目不会被自动合并', () => {
    const entityService = MemoryEntityService.getInstance()
    const p2 = entityService.upsertEntity({ type: 'project', name: '批量项目 2', employeeId: 'e1' })!
    const p20 = entityService.upsertEntity({ type: 'project', name: '批量项目 20', employeeId: 'e1' })!
    expect(p20.id).not.toBe(p2.id)
    expect(entityService.listEntities('e1', 50, 'project')).toHaveLength(2)
  })

  it('手动合并项目时迁移会话卡、关联事实与别名，并软删来源项目', async () => {
    const now = Math.floor(Date.now() / 1000)
    dbState.db.prepare(`
      INSERT INTO conversations (id, employee_id, title, message_count, last_message_at)
      VALUES (?, ?, ?, ?, ?)
    `).run('c2', 'e1', '极光项目规划', 2, now - 600)
    llmState.output = JSON.stringify({
      title: '星云项目周报',
      goal: '完成星云项目周报',
      outcome: '周报已生成',
      summary: '完成星云项目周报。',
      status: 'done',
      project: { name: '星云项目', aliases: ['星云'], summary: '内部数据平台项目' },
    })
    await ConversationCardService.getInstance().generateForConversation('c1', 'p1', 'm1')
    llmState.output = JSON.stringify({
      title: '极光项目规划',
      goal: '规划海外市场项目',
      outcome: '完成项目规划',
      summary: '完成极光项目规划。',
      status: 'done',
      project: { name: '极光项目', aliases: ['Aurora'], summary: '海外市场项目' },
    })
    await ConversationCardService.getInstance().generateForConversation('c2', 'p1', 'm1')

    const entityService = MemoryEntityService.getInstance()
    const target = entityService.resolveEntity('星云', 'e1').entity!
    const source = entityService.resolveEntity('Aurora', 'e1').entity!
    expect(source.id).not.toBe(target.id)

    const fact = EmployeeMemoryService.getInstance().createMemory({
      employee_id: 'e1',
      scope: 'employee',
      content: '极光项目预算已确认',
      topic: '事实知识',
    })
    dbState.db.prepare('UPDATE employee_memories SET entity_id = ? WHERE id = ?').run(source.id, fact.id)
    entityService.addRelation(source.id, target.id, 'related')

    const merged = entityService.mergeEntities(source.id, target.id)
    expect(merged?.id).toBe(target.id)
    expect(merged?.aliases).toEqual(expect.arrayContaining(['极光项目', 'Aurora']))
    expect(entityService.getEntity(source.id)).toBeUndefined()
    expect(entityService.resolveEntity('Aurora', 'e1').entity?.id).toBe(target.id)

    const brief = entityService.getProjectBrief(target.id)!
    expect(brief.cards.map(card => card.conversation_id)).toEqual(expect.arrayContaining(['c1', 'c2']))
    expect(brief.facts.some(item => item.content === '极光项目预算已确认')).toBe(true)

    const relationRows = dbState.db.prepare(
      'SELECT * FROM memory_relations WHERE from_entity_id = ? OR to_entity_id = ?'
    ).all(source.id, source.id)
    expect(relationRows).toHaveLength(0)
    const sourceRow = dbState.db.prepare('SELECT deleted_at FROM memory_entities WHERE id = ?').get(source.id) as { deleted_at: number | null }
    expect(sourceRow.deleted_at).toBeTruthy()
  })

  it('自动合并历史遗留的重复项目卡', () => {
    const entityService = MemoryEntityService.getInstance()
    const now = Math.floor(Date.now() / 1000)
    const insert = dbState.db.prepare(`
      INSERT INTO memory_entities
        (id, type, name, aliases_json, summary, status, attributes_json, employee_id, scope, created_at, updated_at, last_seen_at)
      VALUES (?, 'project', ?, ?, ?, 'active', '{}', ?, ?, ?, ?, ?)
    `)
    insert.run('dup1', '星河项目', '[]', '星河项目', 'e1', 'employee', now - 100, now - 100, now - 100)
    insert.run('dup2', '星河数据平台', '[]', '星河数据平台', 'e1', 'employee', now - 50, now - 50, now - 50)
    const result = entityService.dedupeDuplicateProjects()
    expect(result.merged).toBe(1)
    const remaining = entityService.listEntities('e1', 50, 'project')
    expect(remaining).toHaveLength(1)
    expect(remaining[0].aliases).toEqual(expect.arrayContaining([remaining[0].name === '星河项目' ? '星河数据平台' : '星河项目']))
  })
})

describe('分层记忆 / 数字员工隔离', () => {
  const cardOutput = (name: string) => JSON.stringify({
    title: `${name}周报`,
    goal: `完成${name}周报`,
    outcome: `${name}已生成`,
    summary: `完成${name}周报。`,
    status: 'done',
    project: { name, aliases: [], summary: `${name}摘要` },
  })

  function addConversation(id: string, employeeId: string, title: string) {
    const now = Math.floor(Date.now() / 1000)
    dbState.db.prepare(`
      INSERT OR IGNORE INTO conversations (id, employee_id, title, message_count, last_message_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, employeeId, title, 2, now - 600)
  }

  it('不同员工的项目同名也互不合并、互不可见', async () => {
    addConversation('c2', 'e2', '星云项目周报')
    llmState.output = cardOutput('星云项目')
    await ConversationCardService.getInstance().generateForConversation('c1', 'p1', 'm1')
    await ConversationCardService.getInstance().generateForConversation('c2', 'p1', 'm1')

    const entityService = MemoryEntityService.getInstance()
    const e1Project = entityService.resolveEntity('星云项目', 'e1').entity!
    const e2Project = entityService.resolveEntity('星云项目', 'e2').entity!
    expect(e1Project.id).not.toBe(e2Project.id)
    expect(entityService.listEntities('e1', 50, 'project').map(p => p.id)).toEqual([e1Project.id])
    expect(entityService.listEntities('e2', 50, 'project').map(p => p.id)).toEqual([e2Project.id])
    expect(entityService.resolveEntity('星云项目', 'e3').entity).toBeUndefined()
    expect(entityService.listEntities(undefined, 50, 'project')).toHaveLength(0)
  })

  it('画像按员工独立保存与注入，不串用', () => {
    const profileService = MemoryProfileService.getInstance()
    const base = {
      identity: '', role: '', organization: '', domains: [], goals: [],
      active_projects: [], preferences: [], constraints: [],
      artifact_expectations: [], interests: [], people: [], tools: [],
    }
    profileService.saveProfile({ ...base, identity: '员工A画像', preferences: ['A 的偏好'] }, 'e1')
    profileService.saveProfile({ ...base, identity: '员工B画像', preferences: ['B 的偏好'] }, 'e2')

    expect(profileService.getProfile('e1').sections.identity).toBe('员工A画像')
    expect(profileService.getProfile('e2').sections.identity).toBe('员工B画像')
    expect(profileService.getProfile().sections.identity).toBe('')
    expect(profileService.formatProfilePrompt(800, 'e1')).toContain('员工A画像')
    expect(profileService.formatProfilePrompt(800, 'e1')).not.toContain('员工B画像')
  })

  it('工作日志按员工隔离生成、列表与分页', async () => {
    addConversation('c2', 'e2', '另一位员工的任务')
    await ConversationCardService.getInstance().generateForConversation('c1')
    await ConversationCardService.getInstance().generateForConversation('c2')
    const profileService = MemoryProfileService.getInstance()

    const logE1 = await profileService.getWorkLog('week', undefined, undefined, undefined, 'e1')
    const logE2 = await profileService.getWorkLog('week', undefined, undefined, undefined, 'e2')
    expect(logE1.summary).toContain('星云项目周报')
    expect(logE1.summary).not.toContain('另一位员工')
    expect(logE2.summary).not.toContain('星云项目周报')

    // 额外生成两天历史，验证分页与总数
    await profileService.getWorkLog('day', '2026-01-01', undefined, undefined, 'e1')
    await profileService.getWorkLog('day', '2026-01-02', undefined, undefined, 'e1')
    const page1 = profileService.listWorkLogs({ employeeId: 'e1', limit: 2, offset: 0 })
    expect(page1.total).toBe(3)
    expect(page1.items).toHaveLength(2)
    expect(page1.hasMore).toBe(true)
    const page2 = profileService.listWorkLogs({ employeeId: 'e1', limit: 2, offset: 2 })
    expect(page2.items).toHaveLength(1)
    expect(page2.hasMore).toBe(false)
    expect(profileService.listWorkLogs({ employeeId: 'e2', limit: 20 }).total).toBe(1)
    expect(profileService.listWorkLogs({ limit: 20 }).total).toBe(0)
  })

  it('智能体常驻记忆只包含当前员工画像与项目', async () => {
    addConversation('c2', 'e2', '项目B')
    llmState.output = cardOutput('项目A')
    await ConversationCardService.getInstance().generateForConversation('c1', 'p1', 'm1')
    llmState.output = cardOutput('项目B')
    await ConversationCardService.getInstance().generateForConversation('c2', 'p1', 'm1')

    const profileService = MemoryProfileService.getInstance()
    const base = {
      identity: '', role: '', organization: '', domains: [], goals: [],
      active_projects: [], preferences: [], constraints: [],
      artifact_expectations: [], interests: [], people: [], tools: [],
    }
    profileService.saveProfile({ ...base, identity: '员工A' }, 'e1')
    profileService.saveProfile({ ...base, identity: '员工B' }, 'e2')

    const prompt = MemoryPromptService.getInstance().buildCoreMemoryPrompt('e1', 3000) || ''
    expect(prompt).toContain('员工A')
    expect(prompt).not.toContain('员工B')
    expect(prompt).toContain('项目A')
    expect(prompt).not.toContain('项目B')
  })

  it('历史全局项目按关联会话卡迁移归属并补齐最后活跃时间', () => {
    addConversation('c2', 'e2', '项目B')
    dbState.db.prepare('INSERT OR IGNORE INTO employees (id, name) VALUES (?, ?)').run('e2', '员工B')
    const now = Math.floor(Date.now() / 1000)
    dbState.db.prepare(`
      INSERT INTO memory_entities
        (id, type, name, aliases_json, summary, status, attributes_json, employee_id, scope, created_at, updated_at, last_seen_at)
      VALUES ('legacy-proj', 'project', '旧项目', '[]', '历史项目', 'active', '{}', NULL, 'user', ?, ?, ?)
    `).run(now - 500, now - 500, now - 500)
    dbState.db.prepare(`
      INSERT INTO memory_conversation_cards
        (conversation_id, employee_id, project_entity_id, title, summary, conversation_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('c1', 'e1', 'legacy-proj', '任务1', '摘要1', now - 100)
    dbState.db.prepare(`
      INSERT INTO memory_conversation_cards
        (conversation_id, employee_id, project_entity_id, title, summary, conversation_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('c2', 'e2', 'legacy-proj', '任务2', '摘要2', now - 50)

    migrateLayeredMemorySchema(dbState.db)

    const entityService = MemoryEntityService.getInstance()
    const e1Projects = entityService.listEntities('e1', 50, 'project')
    const e2Projects = entityService.listEntities('e2', 50, 'project')
    expect(e1Projects).toHaveLength(1)
    expect(e2Projects).toHaveLength(1)
    expect(e1Projects[0].id).not.toBe(e2Projects[0].id)
    expect((e1Projects[0].last_seen_at || 0)).toBeGreaterThan(now - 200)
    expect((e2Projects[0].last_seen_at || 0)).toBeGreaterThan(now - 200)

    const card1 = dbState.db.prepare('SELECT project_entity_id FROM memory_conversation_cards WHERE conversation_id = ?').get('c1') as { project_entity_id: string }
    const card2 = dbState.db.prepare('SELECT project_entity_id FROM memory_conversation_cards WHERE conversation_id = ?').get('c2') as { project_entity_id: string }
    expect(card1.project_entity_id).toBe(e1Projects[0].id)
    expect(card2.project_entity_id).toBe(e2Projects[0].id)
  })
})
