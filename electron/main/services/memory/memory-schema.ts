import { createLogger } from '../logger'
import type { MigrationDatabase } from '../employee-memory-migrations'
import { generateId } from '../common-utils'
import { segmentMemoryText } from '../employee-memory-fts'

const logger = createLogger('MemorySchema')

interface ColumnInfo {
  name: string
}

/** 读取表的列信息（与 employee-memory-migrations 的同名工具保持一致，避免循环依赖） */
function tableColumns(db: MigrationDatabase, table: string): ColumnInfo[] {
  return db.prepare(`PRAGMA table_info(${table})`).all() as ColumnInfo[]
}

/**
 * 分层记忆增量迁移（幂等，可每次启动执行）。
 *
 * 设计原则：不改旧表语义，只在 employee_memories 上补列；新能力放独立表，
 * 旧代码与旧测试仍可工作，新代码按需读取新列/新表。
 */
export function migrateLayeredMemorySchema(db: MigrationDatabase): void {
  extendEmployeeMemories(db)
  ensureConversationCards(db)
  ensureEntities(db)
  ensureRelations(db)
  ensureUserProfile(db)
  ensureWorkDigests(db)
  ensureFts(db)
  migrateLegacyProjectScope(db)
}

/** 事实记忆补列：类型、有效期、置信度、来源与实体关联 */
function extendEmployeeMemories(db: MigrationDatabase): void {
  const columns = tableColumns(db, 'employee_memories')
  if (columns.length === 0) return
  const add = (name: string, ddl: string) => {
    if (columns.some(c => c.name === name)) return
    db.exec(`ALTER TABLE employee_memories ADD COLUMN ${name} ${ddl}`)
    logger.info(`迁移：employee_memories 增加 ${name} 列`)
  }
  add('memory_type', "TEXT NOT NULL DEFAULT 'fact'")
  add('valid_from', 'INTEGER')
  add('valid_to', 'INTEGER')
  add('confidence', 'REAL NOT NULL DEFAULT 1')
  add('source_kind', "TEXT NOT NULL DEFAULT ''")
  add('source_id', "TEXT NOT NULL DEFAULT ''")
  add('entity_id', 'TEXT')
  add('usage_count', 'INTEGER NOT NULL DEFAULT 0')
  db.exec('CREATE INDEX IF NOT EXISTS idx_employee_memories_type ON employee_memories(memory_type)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_employee_memories_entity ON employee_memories(entity_id)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_employee_memories_valid ON employee_memories(valid_to)')
}

/** 会话卡：每个会话一张，独立于记忆开关，用来回答「这个会话干了什么」 */
function ensureConversationCards(db: MigrationDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_conversation_cards (
      conversation_id TEXT PRIMARY KEY,
      employee_id TEXT NOT NULL,
      project_entity_id TEXT,
      title TEXT NOT NULL DEFAULT '',
      goal TEXT NOT NULL DEFAULT '',
      outcome TEXT NOT NULL DEFAULT '',
      decisions_json TEXT NOT NULL DEFAULT '[]',
      artifacts_json TEXT NOT NULL DEFAULT '[]',
      open_questions_json TEXT NOT NULL DEFAULT '[]',
      tags_json TEXT NOT NULL DEFAULT '[]',
      summary TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      source_message_count INTEGER NOT NULL DEFAULT 0,
      conversation_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS idx_memory_cards_employee ON memory_conversation_cards(employee_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_memory_cards_project ON memory_conversation_cards(project_entity_id, updated_at DESC);
  `)
  // 旧库补列：会话实际结束时间用于周/月日志，不能拿卡片生成时间代替
  const columns = tableColumns(db, 'memory_conversation_cards')
  if (!columns.some(c => c.name === 'conversation_at')) {
    db.exec('ALTER TABLE memory_conversation_cards ADD COLUMN conversation_at INTEGER')
    logger.info('迁移：memory_conversation_cards 增加 conversation_at 列')
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_memory_cards_conversation_at ON memory_conversation_cards(conversation_at DESC)')
}

/** 实体卡：项目/客户/人/团队/文档/工具/主题 */
function ensureEntities(db: MigrationDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_entities (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL DEFAULT 'project',
      name TEXT NOT NULL,
      aliases_json TEXT NOT NULL DEFAULT '[]',
      summary TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '',
      attributes_json TEXT NOT NULL DEFAULT '{}',
      employee_id TEXT,
      scope TEXT NOT NULL DEFAULT 'user',
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
      last_seen_at INTEGER,
      deleted_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_memory_entities_type ON memory_entities(type, deleted_at);
    CREATE INDEX IF NOT EXISTS idx_memory_entities_employee ON memory_entities(employee_id, deleted_at);
    CREATE INDEX IF NOT EXISTS idx_memory_entities_name ON memory_entities(name);
  `)
}

/** 实体关系：项目-人、项目-文档等轻量关系，不做图数据库 */
function ensureRelations(db: MigrationDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_relations (
      id TEXT PRIMARY KEY,
      from_entity_id TEXT NOT NULL,
      to_entity_id TEXT NOT NULL,
      relation TEXT NOT NULL,
      weight REAL NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      UNIQUE(from_entity_id, to_entity_id, relation)
    );
    CREATE INDEX IF NOT EXISTS idx_memory_relations_from ON memory_relations(from_entity_id);
    CREATE INDEX IF NOT EXISTS idx_memory_relations_to ON memory_relations(to_entity_id);
  `)
}

/** 用户画像 singleton：sections_json 存结构化分区，便于 UI 编辑与按块注入 */
function ensureUserProfile(db: MigrationDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_user_profile (
      id TEXT PRIMARY KEY,
      sections_json TEXT NOT NULL DEFAULT '{}',
      version INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
  `)
}

/** 日/周/月工作日志 */
function ensureWorkDigests(db: MigrationDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_work_digests (
      id TEXT PRIMARY KEY,
      period_type TEXT NOT NULL,
      period_key TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'user',
      summary TEXT NOT NULL DEFAULT '',
      highlights_json TEXT NOT NULL DEFAULT '[]',
      open_items_json TEXT NOT NULL DEFAULT '[]',
      projects_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
      UNIQUE(period_type, period_key, scope)
    );
    CREATE INDEX IF NOT EXISTS idx_memory_digests_period ON memory_work_digests(period_type, period_key);
    CREATE INDEX IF NOT EXISTS idx_memory_digests_scope_updated ON memory_work_digests(scope, updated_at DESC);
  `)
}

/** 实体卡与会话卡的 FTS：索引侧 jieba 预分词，查询侧复用 buildMemoryFtsMatch */
function ensureFts(db: MigrationDatabase): void {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_entities_fts USING fts5(
      name,
      aliases,
      summary,
      entity_id UNINDEXED,
      type UNINDEXED,
      tokenize='unicode61',
      prefix='2,3'
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_cards_fts USING fts5(
      title,
      summary,
      goal,
      outcome,
      tags,
      conversation_id UNINDEXED,
      employee_id UNINDEXED,
      tokenize='unicode61',
      prefix='2,3'
    );
    CREATE TRIGGER IF NOT EXISTS trg_memory_entities_fts_cleanup
    AFTER DELETE ON memory_entities
    BEGIN
      DELETE FROM memory_entities_fts WHERE entity_id = OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_memory_cards_fts_cleanup
    AFTER DELETE ON memory_conversation_cards
    BEGIN
      DELETE FROM memory_cards_fts WHERE conversation_id = OLD.conversation_id;
    END;
  `)
}

interface LegacyProjectRow {
  id: string
  type: string
  name: string
  aliases_json: string
  summary: string
  status: string
  attributes_json: string
  created_at: number
  updated_at: number
  last_seen_at: number | null
}

function parseAliases(raw: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(raw || '[]')
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

/**
 * 历史项目归属迁移（幂等）：旧版项目卡都是全局 scope='user'，
 * 按关联会话卡所属员工归属到对应数字员工；被多个员工共用的项目按员工拆分副本，
 * 无关联会话的手工全局项目保持 user 不变。同时补齐 last_seen_at 最后活跃时间。
 */
function migrateLegacyProjectScope(db: MigrationDatabase): void {
  const rows = db.prepare(`
    SELECT * FROM memory_entities
    WHERE deleted_at IS NULL AND type = 'project' AND scope = 'user'
  `).all() as LegacyProjectRow[]
  for (const row of rows) {
    const owners = db.prepare(`
      SELECT employee_id, COUNT(*) AS count
      FROM memory_conversation_cards
      WHERE project_entity_id = ? AND employee_id IS NOT NULL AND employee_id <> ''
      GROUP BY employee_id
      ORDER BY count DESC, employee_id ASC
    `).all(row.id) as Array<{ employee_id: string; count: number }>
    if (owners.length === 0) continue

    const activeRow = db.prepare(`
      SELECT MAX(COALESCE(conversation_at, updated_at)) AS ts, MAX(updated_at) AS uts
      FROM memory_conversation_cards WHERE project_entity_id = ?
    `).get(row.id) as { ts: number | null; uts: number | null } | undefined
    const now = Math.floor(Date.now() / 1000)
    const lastSeen = Math.max(
      Number(row.last_seen_at || 0),
      Number(activeRow?.ts || 0),
      Number(activeRow?.uts || 0),
    ) || now

    const ownerId = owners[0].employee_id
    db.prepare(`
      UPDATE memory_entities SET scope = 'employee', employee_id = ?, last_seen_at = ? WHERE id = ?
    `).run(ownerId, lastSeen, row.id)

    for (const extra of owners.slice(1)) {
      const copyId = generateId()
      db.prepare(`
        INSERT INTO memory_entities
          (id, type, name, aliases_json, summary, status, attributes_json, employee_id, scope, created_at, updated_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'employee', ?, ?, ?)
      `).run(
        copyId,
        row.type,
        row.name,
        row.aliases_json || '[]',
        row.summary || '',
        row.status || '',
        row.attributes_json || '{}',
        extra.employee_id,
        row.created_at || now,
        row.updated_at || now,
        lastSeen,
      )
      db.prepare(`
        UPDATE memory_conversation_cards SET project_entity_id = ? WHERE project_entity_id = ? AND employee_id = ?
      `).run(copyId, row.id, extra.employee_id)
      db.prepare(`
        UPDATE employee_memories SET entity_id = ? WHERE entity_id = ? AND scope = 'employee' AND employee_id = ?
      `).run(copyId, row.id, extra.employee_id)
      const aliases = parseAliases(row.aliases_json)
      db.prepare('DELETE FROM memory_entities_fts WHERE entity_id = ?').run(copyId)
      db.prepare(`
        INSERT INTO memory_entities_fts (name, aliases, summary, entity_id, type)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        segmentMemoryText(row.name || ''),
        segmentMemoryText(aliases.join(' ')),
        segmentMemoryText(row.summary || ''),
        copyId,
        row.type,
      )
    }
    logger.info(`迁移：项目「${row.name}」归属到 ${owners.length} 个数字员工`)
  }
}
