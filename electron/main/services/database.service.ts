import Database from 'better-sqlite3'
import fs from 'fs'
import PathService from './path.service'
import { createLogger } from './logger'
import { startupMark } from './startup-timer'
import { migrateMemorySchema } from './employee-memory-migrations'
import {
  ensureConversationFts,
  buildConversationPreview,
  segmentConversationText,
} from './conversation-fts'

const logger = createLogger('DB')

class DatabaseService {
  private db: Database.Database
  private static instance: DatabaseService
  private checkpointTimer: NodeJS.Timeout | null = null
  private cleanupTimer: NodeJS.Timeout | null = null

  private constructor() {
    const pathService = PathService.getInstance()
    const basePath = pathService.getDataDir()
    if (!fs.existsSync(basePath)) {
      fs.mkdirSync(basePath, { recursive: true })
    }
    const dbPath = pathService.getDbPath()
    this.db = new Database(dbPath, {
      readonly: false,
      timeout: 5000
    })

    this.db.pragma('journal_mode = WAL')
    this.db.pragma('foreign_keys = ON')
    // 设置 WAL 自动检查点阈值（每 1000 页自动 checkpoint）
    this.db.pragma('wal_autocheckpoint = 1000')
    // 读多写少 + WAL：降低 fsync 频率（崩溃安全，仅断电可能丢最后一条事务），
    // 并放大页缓存/内存映射，减少大会话 JSON 读写的磁盘抖动
    this.db.pragma('synchronous = NORMAL')
    this.db.pragma('cache_size = -65536')
    this.db.pragma('mmap_size = 268435456')
    this.db.pragma('temp_store = MEMORY')

    this.initializeSchema()
    startupMark('数据库 schema 初始化完成')
    this.scheduleStartupCleanup()
    this.startPeriodicCheckpoint()
  }

  /**
   * 启动清理延后执行：删除过期空对话 / 裁剪超大对话会同步扫描大表（实测约 270ms），
   * 放在窗口显示之后做，避免阻塞首屏
   */
  private scheduleStartupCleanup(): void {
    if (this.cleanupTimer) return
    this.cleanupTimer = setTimeout(() => {
      this.cleanupTimer = null
      this.cleanupOldConversations()
      startupMark('数据库启动清理完成（后台）')
    }, 10_000)
    if (this.cleanupTimer.unref) this.cleanupTimer.unref()
  }

  /** 定期手动 checkpoint，防止 WAL 文件无限增长 */
  private startPeriodicCheckpoint(): void {
    const CHECKPOINT_INTERVAL_MS = 5 * 60 * 1000 // 5 分钟
    this.checkpointTimer = setInterval(() => {
      try {
        this.db.pragma('wal_checkpoint(PASSIVE)')
      } catch (err: any) {
        logger.warn('WAL checkpoint failed:', err?.message || err)
      }
    }, CHECKPOINT_INTERVAL_MS)
    if (this.checkpointTimer.unref) this.checkpointTimer.unref()
  }

  /**
   * 启动时清理过期对话，防止 conversations.messages_json 无限增长。
   * - 30 天前的空对话（message_count = 0）：直接删除（用户创建但未发送任何消息的废弃对话）
   * - 180 天前且 messages_json > 2MB 的对话：保留最近 50 条消息，裁剪更早的历史
   */
  private cleanupOldConversations(): void {
    const now = Math.floor(Date.now() / 1000)

    // 1. 删除 30 天前的空对话（同步清理 FTS5 记录）
    try {
      const cutoff = now - 30 * 86400
      const emptyConvos = this.db.prepare(
        `SELECT id FROM conversations
         WHERE message_count = 0 AND messages_json = '[]' AND created_at < ?
           AND (parent_conversation_id = '' OR parent_conversation_id IS NULL)`
      ).all(cutoff) as any[]
      if (emptyConvos.length > 0) {
        const delTx = this.db.transaction(() => {
          for (const c of emptyConvos) {
            this.db.prepare('DELETE FROM conversations_fts WHERE conversation_id = ?').run(c.id)
            this.db.prepare('DELETE FROM conversations WHERE id = ?').run(c.id)
          }
        })
        delTx()
        logger.info(`启动清理：删除 ${emptyConvos.length} 条 30 天前空对话`)
      }
    } catch (err: any) {
      logger.warn('启动清理空对话失败:', err?.message || err)
    }

    // 2. 裁剪 180 天前的大对话，保留最近 50 条消息（行存储 + 尚未迁移的旧 JSON）
    try {
      const cutoff = now - 180 * 86400
      const sizeThreshold = 2 * 1024 * 1024
      let trimmed = 0
      const ftsUpdate = this.db.prepare(
        `UPDATE conversations_fts SET content_preview = ?, content_raw = ? WHERE conversation_id = ?`
      )

      // 2.1 行存储：按消息体积聚合找出大会话
      const rowConvos = this.db.prepare(`
        SELECT c.id AS id, COUNT(m.seq) AS n, SUM(LENGTH(m.data_json)) AS bytes
        FROM conversations c
        JOIN conversation_messages m ON m.conversation_id = c.id
        WHERE c.updated_at < ?
        GROUP BY c.id
        HAVING bytes > ? AND n > 50
      `).all(cutoff, sizeThreshold) as Array<{ id: string; n: number; bytes: number }>
      const trimTx = this.db.transaction(() => {
        const cutoffStmt = this.db.prepare(
          'SELECT seq FROM conversation_messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT 1 OFFSET 49'
        )
        const deleteStmt = this.db.prepare(
          'DELETE FROM conversation_messages WHERE conversation_id = ? AND seq < ?'
        )
        const collectStmt = this.db.prepare(
          'SELECT data_json FROM conversation_messages WHERE conversation_id = ? ORDER BY seq ASC'
        )
        const countStmt = this.db.prepare(
          'SELECT COUNT(*) AS n FROM conversation_messages WHERE conversation_id = ?'
        )
        const updateCount = this.db.prepare('UPDATE conversations SET message_count = ? WHERE id = ?')
        for (const c of rowConvos) {
          const cut = cutoffStmt.get(c.id) as { seq: number } | undefined
          if (!cut) continue
          deleteStmt.run(c.id, cut.seq)
          const remaining = collectStmt.all(c.id) as Array<{ data_json: string }>
          const messages = remaining.flatMap(row => {
            try { return [JSON.parse(row.data_json)] } catch { return [] }
          })
          const count = Number((countStmt.get(c.id) as { n?: number } | undefined)?.n || messages.length)
          updateCount.run(count, c.id)
          const rawPreview = buildConversationPreview(messages)
          ftsUpdate.run(segmentConversationText(rawPreview), rawPreview, c.id)
          trimmed++
        }
      })
      trimTx()

      // 2.2 旧 JSON：尚未迁移的会话保持原有裁剪逻辑
      const oldConvos = this.db.prepare(
        `SELECT id, messages_json FROM conversations
         WHERE updated_at < ? AND length(messages_json) > ?`
      ).all(cutoff, sizeThreshold) as any[]
      const updateStmt = this.db.prepare(
        'UPDATE conversations SET messages_json = ?, message_count = ? WHERE id = ?'
      )
      const legacyTx = this.db.transaction(() => {
        for (const c of oldConvos) {
          try {
            const messages = JSON.parse(c.messages_json)
            if (Array.isArray(messages) && messages.length > 50) {
              const trimmedMessages = messages.slice(-50)
              const trimmedJson = JSON.stringify(trimmedMessages)
              updateStmt.run(trimmedJson, trimmedMessages.length, c.id)
              const rawPreview = buildConversationPreview(trimmedMessages)
              ftsUpdate.run(segmentConversationText(rawPreview), rawPreview, c.id)
              trimmed++
            }
          } catch { /* skip invalid JSON */ }
        }
      })
      legacyTx()

      if (trimmed > 0) {
        logger.info(`启动清理：裁剪 ${trimmed} 条 180 天前大对话（保留最近 50 条消息）`)
      }
    } catch (err: any) {
      logger.warn('启动清理大对话失败:', err?.message || err)
    }
  }

  static getInstance(): DatabaseService {
    if (!DatabaseService.instance) {
      DatabaseService.instance = new DatabaseService()
    }
    return DatabaseService.instance
  }

  private initializeSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS employees (
        id TEXT PRIMARY KEY,
        workspace_path TEXT DEFAULT '',
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        rules TEXT DEFAULT '',
        avatar_type TEXT DEFAULT 'default',
        -- 自定义头像：图标 key（robot/user/... 空=按 avatar_type 预设或默认）与颜色 hex（空=按 id 自动配色）
        avatar_icon TEXT DEFAULT '',
        avatar_color TEXT DEFAULT '',
        -- 上传头像图片（data URL，空=用图标+颜色）
        avatar_image TEXT DEFAULT '',
        default_skill_id TEXT,
        profile_json TEXT DEFAULT '',
        arch_version INTEGER NOT NULL DEFAULT 1,
        total_tasks INTEGER DEFAULT 0,
        total_approvals INTEGER DEFAULT 0,
        memory_enabled BOOLEAN NOT NULL DEFAULT 0,
        last_active_at INTEGER,
        -- 委托能力设置：{"enabled":bool,"targetIds":[],"acceptDelegation":bool}，空串表示未配置（全默认）
        delegation_json TEXT DEFAULT '',
        -- 注册员工（内置/插件）的影子记录标记：仅作外键占位，不参与员工列表展示
        is_registered INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      );

      CREATE TABLE IF NOT EXISTS skills (
        id TEXT PRIMARY KEY,
        employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        config_json TEXT NOT NULL DEFAULT '{}',
        prompt_template TEXT,
        rules_json TEXT DEFAULT '[]',
        test_cases_json TEXT DEFAULT '[]',
        input_schema_json TEXT,
        output_schema_json TEXT,
        priority INTEGER NOT NULL DEFAULT 0,
        is_enabled BOOLEAN NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );

      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        skill_id TEXT REFERENCES skills(id) ON DELETE SET NULL,
        title TEXT DEFAULT '',
        summary TEXT DEFAULT '',
        messages_json TEXT NOT NULL DEFAULT '[]',
        message_count INTEGER DEFAULT 0,
        status TEXT DEFAULT 'active',
        minimal_mode BOOLEAN NOT NULL DEFAULT 0,
        system_prompt TEXT DEFAULT '',
        memory_extracted_at INTEGER,
        memory_extracted_message_count INTEGER NOT NULL DEFAULT 0,
        -- 自上次成功后连续提取失败次数：达到上限后放弃并推进指针，避免永久重试同一对话
        memory_extract_attempts INTEGER NOT NULL DEFAULT 0,
        context_stats_json TEXT DEFAULT '{}',
        -- 对话绑定的默认模型（输入框模型按钮）：各任务独立，JSON 形如 {"providerId":"","modelId":""}
        default_model_json TEXT DEFAULT '',
        -- 对话绑定的资料库合集 ID 列表：各任务独立，JSON 形如 ["id1","id2"]，空数组表示不限范围
        collection_ids_json TEXT DEFAULT '',
        -- 任务工作区目录（每个任务独立子目录）
        workspace_path TEXT DEFAULT '',
        -- 工作区类型：default=自动创建的任务目录（归入"默认工作区"），custom=用户指定目录
        workspace_mode TEXT DEFAULT 'default',
        -- 父会话 ID：委托产生的子会话记录其主管会话 ID，用于级联删除与列表过滤
        parent_conversation_id TEXT DEFAULT '',
        -- 会话类型：'' 普通任务；oneavatar_main 管家主会话（不进任务列表 / FTS）
        kind TEXT NOT NULL DEFAULT '',
        last_message_at INTEGER,
        -- 消息已迁移到 conversation_messages 行表（1=已迁移，messages_json 仅作旧数据源）
        messages_migrated INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      );

      -- 会话消息按行存储：切换只读最近 N 条，写入只改变化的单条消息
      CREATE TABLE IF NOT EXISTS conversation_messages (
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        message_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        data_json TEXT NOT NULL,
        -- 该消息声明的产物文件（generatedFiles），任务侧栏聚合时避免解析整条消息
        artifacts_json TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
        PRIMARY KEY (conversation_id, message_id)
      );
      CREATE INDEX IF NOT EXISTS idx_conversation_messages_seq ON conversation_messages(conversation_id, seq);

      CREATE TABLE IF NOT EXISTS feedbacks (
        id TEXT PRIMARY KEY,
        skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
        conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
        rating TEXT NOT NULL,
        note TEXT,
        original_output TEXT,
        corrected_output TEXT,
        is_used_for_training BOOLEAN DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      );

      CREATE TABLE IF NOT EXISTS llm_providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        provider_type TEXT NOT NULL,
        base_url TEXT,
        api_format TEXT DEFAULT 'chat-completions',
        model TEXT NOT NULL,
        embedding_model TEXT DEFAULT 'text-embedding-3-small',
        temperature REAL DEFAULT 0.7,
        max_tokens INTEGER DEFAULT 32768,
        timeout_ms INTEGER DEFAULT 60000,
        extra_headers_json TEXT,
        extra_body_json TEXT,
        is_default BOOLEAN DEFAULT 0,
        models_json TEXT DEFAULT '[]',
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );

      CREATE INDEX IF NOT EXISTS idx_skills_employee ON skills(employee_id);
      CREATE INDEX IF NOT EXISTS idx_conversations_employee ON conversations(employee_id);
      CREATE INDEX IF NOT EXISTS idx_feedbacks_skill ON feedbacks(skill_id);

      CREATE TABLE IF NOT EXISTS tools (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        type TEXT NOT NULL DEFAULT 'builtin',
        config_json TEXT NOT NULL DEFAULT '{}',
        is_builtin BOOLEAN NOT NULL DEFAULT 0,
        is_enabled BOOLEAN NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );

      CREATE TABLE IF NOT EXISTS employee_tools (
        id TEXT PRIMARY KEY,
        employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        tool_id TEXT NOT NULL,
        -- 工具启用模式：on（常驻）/ on_demand（按需）/ off（关闭）
        tool_mode TEXT NOT NULL DEFAULT 'on',
        config_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_employee_tools_unique ON employee_tools(employee_id, tool_id);

      CREATE INDEX IF NOT EXISTS idx_employee_tools_employee ON employee_tools(employee_id);
      CREATE INDEX IF NOT EXISTS idx_employee_tools_tool ON employee_tools(tool_id);

      CREATE TABLE IF NOT EXISTS installed_skills (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        version TEXT DEFAULT '1.0.0',
        author TEXT DEFAULT '',
        tags_json TEXT DEFAULT '[]',
        install_path TEXT NOT NULL,
        manifest_json TEXT DEFAULT '{}',
        skill_md_content TEXT DEFAULT '',
        is_enabled BOOLEAN NOT NULL DEFAULT 1,
        license TEXT DEFAULT '',
        compatibility TEXT DEFAULT '',
        allowed_tools_json TEXT DEFAULT '[]',
        metadata_json TEXT DEFAULT '{}',
        context TEXT DEFAULT 'inherit',
        agent TEXT DEFAULT '',
        source TEXT DEFAULT 'global',
        disable_model_invocation BOOLEAN NOT NULL DEFAULT 0,
        user_invocable BOOLEAN NOT NULL DEFAULT 1,
        hooks_json TEXT DEFAULT '[]',
        -- 插件来源技能（source='plugin'）：记录所属插件 id，用于按插件生命周期上下线
        plugin_id TEXT DEFAULT '',
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );

      CREATE TABLE IF NOT EXISTS employee_skills (
        id TEXT PRIMARY KEY,
        employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        skill_id TEXT NOT NULL REFERENCES installed_skills(id) ON DELETE CASCADE,
        is_enabled BOOLEAN NOT NULL DEFAULT 1,
        config_json TEXT DEFAULT '{}',
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );

      CREATE INDEX IF NOT EXISTS idx_employee_skills_employee ON employee_skills(employee_id);
      CREATE INDEX IF NOT EXISTS idx_employee_skills_skill ON employee_skills(skill_id);

      CREATE TABLE IF NOT EXISTS employee_memories (
        id TEXT PRIMARY KEY,
        -- 归属员工：全局记忆（scope='global'）为空，故此处可为 NULL（NULL 不参与外键约束）
        employee_id TEXT REFERENCES employees(id) ON DELETE CASCADE,
        -- 作用域：employee=归属单个员工；global=跨员工共享的用户级事实
        scope TEXT NOT NULL DEFAULT 'employee',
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

      CREATE INDEX IF NOT EXISTS idx_employee_memories_employee ON employee_memories(employee_id);
      CREATE INDEX IF NOT EXISTS idx_employee_memories_pinned ON employee_memories(employee_id, is_pinned);
      CREATE INDEX IF NOT EXISTS idx_employee_memories_emp_key ON employee_memories(employee_id, key);
      CREATE INDEX IF NOT EXISTS idx_employee_memories_updated ON employee_memories(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_employee_memories_emp_pin_updated ON employee_memories(employee_id, is_pinned, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_employee_memories_last_ref ON employee_memories(last_referenced_at);
      CREATE INDEX IF NOT EXISTS idx_employee_memories_importance ON employee_memories(importance);
      CREATE INDEX IF NOT EXISTS idx_employee_memories_deleted ON employee_memories(employee_id, deleted_at);

      -- 数字员工 MCP server 配置表
      -- 每条记录是一个员工接入的外部 MCP server，agent 初始化时按 employee_id 拉取启用的 server 并注入其工具
      CREATE TABLE IF NOT EXISTS employee_mcp_servers (
        id TEXT PRIMARY KEY,
        employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        -- 传输类型：stdio（启动子进程） / streamableHttp（HTTP+SSE） / sse（旧版 SSE）
        transport_type TEXT NOT NULL DEFAULT 'stdio',
        -- stdio 模式字段
        command TEXT,
        args_json TEXT DEFAULT '[]',
        env_json TEXT DEFAULT '{}',
        -- HTTP/SSE 模式字段
        url TEXT,
        headers_json TEXT DEFAULT '{}',
        -- 状态与缓存
        is_enabled BOOLEAN NOT NULL DEFAULT 1,
        status TEXT DEFAULT 'unknown',
        last_error TEXT,
        -- 缓存最近一次拉取的工具清单（JSON 数组），避免每次 agent 创建都连接 server
        tools_json TEXT DEFAULT '[]',
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      );

      CREATE INDEX IF NOT EXISTS idx_employee_mcp_servers_employee ON employee_mcp_servers(employee_id);
      CREATE INDEX IF NOT EXISTS idx_employee_mcp_servers_enabled ON employee_mcp_servers(employee_id, is_enabled);

      -- 员工委托权限白名单：supervisor 可委托给 target，默认无记录=禁止
      CREATE TABLE IF NOT EXISTS employee_delegate_permissions (
        id TEXT PRIMARY KEY,
        supervisor_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        target_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_delegate_perm_unique ON employee_delegate_permissions(supervisor_id, target_id);
      CREATE INDEX IF NOT EXISTS idx_delegate_perm_supervisor ON employee_delegate_permissions(supervisor_id);

      -- 子会话运行记录（多智能体运行时）：每次委托/派发一个 run，状态机与结构化结果落库
      CREATE TABLE IF NOT EXISTS sub_agent_runs (
        run_id TEXT PRIMARY KEY,
        parent_conversation_id TEXT NOT NULL,
        employee_id TEXT NOT NULL DEFAULT '',
        parent_run_id TEXT DEFAULT '',
        -- 关联的子会话 ID：多轮追问（followup）按其加载历史轮次上下文
        conversation_id TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'queued',
        inputs_json TEXT DEFAULT '{}',
        result_json TEXT DEFAULT '{}',
        usage_json TEXT DEFAULT '{}',
        error TEXT,
        started_at INTEGER,
        ended_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_sub_agent_runs_parent ON sub_agent_runs(parent_conversation_id);
      CREATE INDEX IF NOT EXISTS idx_sub_agent_runs_started ON sub_agent_runs(started_at);
      CREATE INDEX IF NOT EXISTS idx_sub_agent_runs_conv ON sub_agent_runs(conversation_id);

      -- 管家任务单：一次用户诉求对应一个任务单，执行者运行记录见 butler_job_runs（sub_agent_runs.job_id 关联）

      -- 管家独立线程（不依赖 employees / conversations）
      CREATE TABLE IF NOT EXISTS butler_threads (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT 'OneAvatar',
        summary TEXT NOT NULL DEFAULT '',
        default_model_json TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0
      );

      -- 轮次：一条用户消息 = 一个轮次，可独立并行
      CREATE TABLE IF NOT EXISTS butler_turns (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        user_message_id TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL DEFAULT 'queued',
        quote_json TEXT NOT NULL DEFAULT '',
        context_json TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL DEFAULT 0,
        settled_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_butler_turns_thread ON butler_turns(thread_id, created_at DESC);

      -- 消息流：用户 / 管家 / 任务卡 / 交付 / 临时结果 / 系统
      CREATE TABLE IF NOT EXISTS butler_messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        turn_id TEXT NOT NULL DEFAULT '',
        seq INTEGER NOT NULL DEFAULT 0,
        role TEXT NOT NULL DEFAULT 'assistant',
        kind TEXT NOT NULL DEFAULT 'answer',
        content TEXT NOT NULL DEFAULT '',
        quote_json TEXT NOT NULL DEFAULT '',
        job_id TEXT NOT NULL DEFAULT '',
        meta_json TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_butler_messages_thread ON butler_messages(thread_id, seq);

      -- 管家任务单（独立于旧 oneavatar_jobs）
      CREATE TABLE IF NOT EXISTS butler_jobs (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        origin_turn_id TEXT NOT NULL DEFAULT '',
        origin_message_id TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        request TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'running',
        stage TEXT NOT NULL DEFAULT '',
        result_summary TEXT NOT NULL DEFAULT '',
        deliverables_json TEXT NOT NULL DEFAULT '[]',
        delivered INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0,
        completed_at INTEGER,
        cancelled_by_turn_id TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_butler_jobs_thread ON butler_jobs(thread_id, created_at DESC);

      -- 任务单下的执行者运行记录（引用 sub_agent_runs.run_id）
      CREATE TABLE IF NOT EXISTS butler_job_runs (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        run_id TEXT NOT NULL DEFAULT '',
        employee_id TEXT NOT NULL DEFAULT '',
        employee_name TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'queued',
        partial_text TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT '',
        files_json TEXT NOT NULL DEFAULT '[]',
        started_at INTEGER,
        ended_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_butler_job_runs_job ON butler_job_runs(job_id);

      -- 管家长期记忆（独立于员工记忆）
      CREATE TABLE IF NOT EXISTS butler_memories (
        id TEXT PRIMARY KEY,
        key TEXT NOT NULL,
        topic TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_butler_memories_key ON butler_memories(key);

      -- 可复用子智能体模板（SubAgentProfile）：主管委托时可按 profile 指派
      CREATE TABLE IF NOT EXISTS sub_agent_profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        system_prompt TEXT NOT NULL DEFAULT '',
        tools_json TEXT DEFAULT '[]',
        skills_json TEXT DEFAULT '[]',
        provider_id TEXT,
        model_id TEXT,
        source TEXT NOT NULL DEFAULT 'user',
        created_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0
      );

      -- 模板任务运行记录：模板与画布由 workflow 插件持有，内核记录运行实例（节点状态与产物）
      CREATE TABLE IF NOT EXISTS workflow_runs (
        run_id TEXT PRIMARY KEY,
        template_id TEXT DEFAULT '',
        template_name TEXT DEFAULT '',
        conversation_id TEXT DEFAULT '',
        employee_id TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'running',
        graph_json TEXT DEFAULT '{}',
        nodes_json TEXT DEFAULT '[]',
        artifacts_json TEXT DEFAULT '[]',
        variables_json TEXT DEFAULT '{}',
        error TEXT,
        started_at INTEGER,
        ended_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_runs_conv ON workflow_runs(conversation_id);
      CREATE INDEX IF NOT EXISTS idx_workflow_runs_template ON workflow_runs(template_id);
      CREATE INDEX IF NOT EXISTS idx_workflow_runs_started ON workflow_runs(started_at DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS employee_memories_fts USING fts5(
        key,
        topic,
        content,
        memory_id UNINDEXED,
        employee_id UNINDEXED,
        tokenize='unicode61',
        prefix='2,3'
      );
    `)

    // 对话表增量列（幂等）：升级安装会复用旧库，CREATE TABLE IF NOT EXISTS 不会给已有表补列，
    // 缺列会让后续 SELECT 直接报 no such column，因此按当前 schema 补齐历史版本新增的列
    const conversationColumns = this.db.prepare('PRAGMA table_info(conversations)').all() as Array<{ name: string }>
    for (const [name, ddl] of [
      ['summary', "TEXT DEFAULT ''"],
      ['minimal_mode', 'BOOLEAN NOT NULL DEFAULT 0'],
      ['system_prompt', "TEXT DEFAULT ''"],
      ['memory_extracted_at', 'INTEGER'],
      ['memory_extracted_message_count', 'INTEGER NOT NULL DEFAULT 0'],
      ['context_stats_json', "TEXT DEFAULT '{}'"],
      ['default_model_json', "TEXT DEFAULT ''"],
      ['collection_ids_json', "TEXT DEFAULT ''"],
      ['workspace_path', "TEXT DEFAULT ''"],
      ['workspace_mode', "TEXT DEFAULT 'default'"],
      ['parent_conversation_id', "TEXT DEFAULT ''"],
      ['kind', "TEXT NOT NULL DEFAULT ''"],
      ['messages_migrated', 'INTEGER NOT NULL DEFAULT 0'],
    ] as const) {
      if (conversationColumns.length > 0 && !conversationColumns.some(c => c.name === name)) {
        this.db.exec(`ALTER TABLE conversations ADD COLUMN ${name} ${ddl}`)
        logger.info(`迁移：conversations 增加 ${name} 列`)
      }
    }
    // 索引依赖上面的增量列：放在迁移之后创建，避免旧库缺列时启动即失败
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_conversations_parent ON conversations(parent_conversation_id)')
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_conversations_emp_lastmsg ON conversations(employee_id, last_message_at)')

    // 早期管家模式的迁移曾把普通任务写成 kind='normal'，当前以空字符串表示普通任务。
    // 不归一会导致这些历史任务被任务列表 / FTS 的 kind 条件全部过滤掉。
    const normalizedKinds = this.db.prepare(
      "UPDATE conversations SET kind = '' WHERE kind = 'normal'"
    ).run()
    if (Number(normalizedKinds.changes) > 0) {
      logger.info(`迁移：${normalizedKinds.changes} 个历史任务会话的 kind 归一为普通任务`)
    }

    // 对话 FTS 表由 conversation-fts 统一建表/迁移（索引侧 jieba 预分词 + 原始预览列）
    ensureConversationFts(this.db)

    // 文件改动快照功能已移除：清理旧版遗留表（仅存回滚缓存，不再读取）
    this.db.exec('DROP TABLE IF EXISTS file_snapshots')
    // 旧管家任务单已由 butler_jobs 取代：清理遗留表
    this.db.exec('DROP TABLE IF EXISTS oneavatar_jobs')

    // 记忆相关增量迁移（实现见 employee-memory-migrations，便于集成测试覆盖）
    migrateMemorySchema(this.db)

    // 员工自定义头像增量列（幂等）：图标 key 与颜色 hex
    const employeeColumns = this.db.prepare('PRAGMA table_info(employees)').all() as Array<{ name: string }>
    for (const [name, ddl] of [
      ['avatar_icon', "TEXT DEFAULT ''"],
      ['avatar_color', "TEXT DEFAULT ''"],
      ['avatar_image', "TEXT DEFAULT ''"],
    ] as const) {
      if (employeeColumns.length > 0 && !employeeColumns.some(c => c.name === name)) {
        this.db.exec(`ALTER TABLE employees ADD COLUMN ${name} ${ddl}`)
        logger.info(`迁移：employees 增加 ${name} 列`)
      }
    }

    // 模板任务运行记录增量列：运行实际入参（幂等）
    const workflowRunColumns = this.db.prepare('PRAGMA table_info(workflow_runs)').all() as Array<{ name: string }>
    if (workflowRunColumns.length > 0 && !workflowRunColumns.some(c => c.name === 'variables_json')) {
      this.db.exec("ALTER TABLE workflow_runs ADD COLUMN variables_json TEXT DEFAULT '{}'")
      logger.info('迁移：workflow_runs 增加 variables_json 列')
    }

    // 子会话运行记录增量列（幂等）：临时角色规格 / 生命周期 / 最近活动时间
    const subAgentRunColumns = this.db.prepare('PRAGMA table_info(sub_agent_runs)').all() as Array<{ name: string }>
    for (const [name, ddl] of [
      ['ephemeral_json', 'TEXT'],
      ['lifecycle', "TEXT DEFAULT ''"],
      ['last_activity_at', 'INTEGER'],
      ['job_id', "TEXT DEFAULT ''"],
    ] as const) {
      if (subAgentRunColumns.length > 0 && !subAgentRunColumns.some(c => c.name === name)) {
        this.db.exec(`ALTER TABLE sub_agent_runs ADD COLUMN ${name} ${ddl}`)
        logger.info(`迁移：sub_agent_runs 增加 ${name} 列`)
      }
    }
    // 依赖增量列：管家任务单按 job_id 聚合运行记录，索引必须在补列之后创建
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_sub_agent_runs_job ON sub_agent_runs(job_id)')

    // LLM 供应商接口形式增量列（幂等）：默认 chat-completions
    const llmProviderColumns = this.db.prepare('PRAGMA table_info(llm_providers)').all() as Array<{ name: string }>
    if (llmProviderColumns.length > 0 && !llmProviderColumns.some(c => c.name === 'api_format')) {
      this.db.exec("ALTER TABLE llm_providers ADD COLUMN api_format TEXT DEFAULT 'chat-completions'")
      logger.info('迁移：llm_providers 增加 api_format 列')
    }

    // OpenCode Go 网关换址（opencode.ai/zen/go → opencode.ai/inference/go）：旧地址已失效，就地改写。
    // 仅精确匹配官方旧地址，用户自填的自定义端点保持不变
    const migratedOpencodeBase = this.db.prepare(
      "UPDATE llm_providers SET base_url = ? WHERE provider_type = 'opencode-go' AND base_url IN (?, ?)"
    ).run('https://opencode.ai/inference/go/v1', 'https://opencode.ai/zen/go/v1', 'https://opencode.ai/zen/go')
    if (migratedOpencodeBase.changes > 0) {
      logger.info(`迁移：OpenCode Go 供应商地址更新 ${migratedOpencodeBase.changes} 条`)
    }

    // 依赖迁移补齐的 scope 列：旧库 employee_memories 无此列，必须在迁移之后创建
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_employee_memories_scope ON employee_memories(scope, deleted_at)'
    )
  }

  public getDb(): Database.Database {
    return this.db
  }

  public close(): void {
    // 先清除定时器，避免关闭后定时器仍触发访问已关闭的 DB
    if (this.checkpointTimer) {
      clearInterval(this.checkpointTimer)
      this.checkpointTimer = null
    }
    // 关闭前执行 TRUNCATE checkpoint，确保 WAL 内容写回主库文件
    try {
      this.db.pragma('wal_checkpoint(TRUNCATE)')
    } catch (err: any) {
      logger.warn('关闭前 checkpoint 失败:', err?.message || err)
    }
    this.db.close()
  }
}

export default DatabaseService
