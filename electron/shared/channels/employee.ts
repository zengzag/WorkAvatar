export const EMPLOYEE_CHANNELS = {
  EMPLOYEE_LIST: 'employee:list',
  EMPLOYEE_GET: 'employee:get',
  EMPLOYEE_CREATE: 'employee:create',
  EMPLOYEE_UPDATE: 'employee:update',
  EMPLOYEE_DELETE: 'employee:delete',
  EMPLOYEE_DUPLICATE: 'employee:duplicate',
  EMPLOYEE_SET_ENABLED: 'employee:set-enabled',
  EMPLOYEE_SET_MEMORY_ENABLED: 'employee:set-memory-enabled',
  EMPLOYEE_ON_CHANGED: 'employee:on-changed',

  CONVERSATION_LIST: 'conversation:list',
  CONVERSATION_LIST_ALL: 'conversation:list-all',
  CONVERSATION_GET: 'conversation:get',
  /** 打开会话视图：元信息 + 最近 N 条消息（切换任务恒定开销） */
  CONVERSATION_OPEN_VIEW: 'conversation:open-view',
  /** 向上补载更早的消息 */
  CONVERSATION_LOAD_OLDER: 'conversation:load-older',
  /** 读取会话全部消息（发送/编辑/分支/导出等需要完整历史的操作） */
  CONVERSATION_GET_MESSAGES: 'conversation:get-messages',
  /** 追加一条新消息（用户消息/助手占位） */
  CONVERSATION_APPEND_MESSAGE: 'conversation:append-message',
  /** 更新单条消息（流式收尾/错误收尾） */
  CONVERSATION_UPSERT_MESSAGE: 'conversation:upsert-message',
  /** 会话产物文件聚合（任务侧栏） */
  CONVERSATION_GET_ARTIFACTS: 'conversation:get-artifacts',
  /** 大任务会话：按需拉取某个委托段的完整子过程（裁剪视图的补充加载） */
  CONVERSATION_GET_DELEGATION_DETAIL: 'conversation:get-delegation-detail',
  CONVERSATION_CREATE: 'conversation:create',
  CONVERSATION_UPDATE: 'conversation:update',
  CONVERSATION_DELETE: 'conversation:delete',
  CONVERSATION_DELETE_ALL: 'conversation:delete-all',
  CONVERSATION_SEARCH_GLOBAL: 'conversation:search-global',
  /** 主进程 → 所有窗口：会话创建 / 列表相关字段变更 / 删除（任务列表实时同步） */
  CONVERSATION_CHANGED: 'conversation:changed',

  EMPLOYEE_PROFILE_ANALYZE: 'employee:profile-analyze',
  EMPLOYEE_PROFILE_PROGRESS: 'employee:profile-progress',
  EMPLOYEE_PROFILE_REFINE: 'employee:profile-refine',
  EMPLOYEE_GENERATE_DESCRIPTION: 'employee:generate-description',

  EMPLOYEE_EXPORT_CONFIG: 'employee:export-config',
  EMPLOYEE_IMPORT_CONFIG: 'employee:import-config',
  EMPLOYEE_EXPORT_PACKAGE: 'employee:export-package',
  EMPLOYEE_IMPORT_PACKAGE: 'employee:import-package',
  EMPLOYEE_EXPORT_PROGRESS: 'employee:export-progress',
  EMPLOYEE_IMPORT_PROGRESS: 'employee:import-progress',

  EMPLOYEE_MEMORY_LIST: 'employee:memory-list',
  EMPLOYEE_MEMORY_CREATE: 'employee:memory-create',
  EMPLOYEE_MEMORY_UPDATE: 'employee:memory-update',
  EMPLOYEE_MEMORY_DELETE: 'employee:memory-delete',
  EMPLOYEE_MEMORY_TOGGLE_PIN: 'employee:memory-toggle-pin',
  EMPLOYEE_MEMORY_SEARCH: 'employee:memory-search',
  EMPLOYEE_MEMORY_EXTRACT: 'employee:memory-extract',
  EMPLOYEE_MEMORY_CONSOLIDATE: 'employee:memory-consolidate',
  EMPLOYEE_MEMORY_STATS: 'employee:memory-stats',
  EMPLOYEE_MEMORY_EXTRACT_CONVERSATION: 'employee:memory-extract-conversation',
  EMPLOYEE_MEMORY_LIST_TRASH: 'employee:memory-list-trash',
  EMPLOYEE_MEMORY_RESTORE: 'employee:memory-restore',
  EMPLOYEE_MEMORY_PURGE: 'employee:memory-purge',
  EMPLOYEE_MEMORY_EMPTY_TRASH: 'employee:memory-empty-trash',
  /** 实体卡（项目/客户/人/文档）列表与详情 */
  EMPLOYEE_MEMORY_ENTITY_LIST: 'employee:memory-entity-list',
  EMPLOYEE_MEMORY_ENTITY_GET: 'employee:memory-entity-get',
  EMPLOYEE_MEMORY_ENTITY_CREATE: 'employee:memory-entity-create',
  EMPLOYEE_MEMORY_ENTITY_UPDATE: 'employee:memory-entity-update',
  EMPLOYEE_MEMORY_ENTITY_DELETE: 'employee:memory-entity-delete',
  EMPLOYEE_MEMORY_ENTITY_MERGE: 'employee:memory-entity-merge',
  EMPLOYEE_MEMORY_PROJECT_BRIEF: 'employee:memory-project-brief',
  /** 用户画像读取/刷新/编辑 */
  EMPLOYEE_MEMORY_PROFILE_GET: 'employee:memory-profile-get',
  EMPLOYEE_MEMORY_PROFILE_REFRESH: 'employee:memory-profile-refresh',
  EMPLOYEE_MEMORY_PROFILE_UPDATE: 'employee:memory-profile-update',
  /** 会话卡列表/生成/删除/回填 */
  EMPLOYEE_MEMORY_CARD_LIST: 'employee:memory-card-list',
  EMPLOYEE_MEMORY_CARD_GENERATE: 'employee:memory-card-generate',
  EMPLOYEE_MEMORY_CARD_DELETE: 'employee:memory-card-delete',
  EMPLOYEE_MEMORY_CARDS_BACKFILL: 'employee:memory-cards-backfill',
  /** 日/周/月工作日志 */
  EMPLOYEE_MEMORY_WORK_LOG: 'employee:memory-work-log',
  EMPLOYEE_MEMORY_WORK_LOG_DELETE: 'employee:memory-work-log-delete',
  EMPLOYEE_MEMORY_WORK_LOG_LIST: 'employee:memory-work-log-list',
} as const

export interface EmployeeListParams {
}

export interface EmployeeCreateParams {
  name: string
  description?: string
  rules?: string
  profile_json?: string
  workspace_path?: string
}

export interface EmployeeUpdateParams {
  id: string
  name?: string
  description?: string
  rules?: string
  profile_json?: string
  default_skill_id?: string
  workspace_path?: string
  avatar_type?: string
  avatar_icon?: string
  avatar_color?: string
  /** 上传的头像图片（data URL） */
  avatar_image?: string
  memory_enabled?: boolean
  /** 委托能力设置 JSON（EmployeeDelegationConfig 序列化） */
  delegation_json?: string
}

export interface EmployeeDeleteParams {
  id: string
  delete_workspace?: boolean
  /** 对话历史处理方式：keep 保留 / delete 删除 / transfer 转移 */
  conversation_action?: 'keep' | 'delete' | 'transfer'
  /** 转移目标数字员工 id（conversation_action=transfer 时必填） */
  transfer_to_employee_id?: string
}

export interface EmployeeDeleteResult {
  ok: boolean
  /** transfer 时完成转移的对话数 */
  transferred: number
}

/** 内置/插件员工另存为自己的员工副本 */
export interface EmployeeDuplicateParams {
  id: string
}

/** 内置/插件员工启用/禁用开关 */
export interface EmployeeSetEnabledParams {
  id: string
  enabled: boolean
}

/** 内置/插件员工记忆开关 */
export interface EmployeeSetMemoryEnabledParams {
  id: string
  enabled: boolean
}

export interface ConversationListParams {
  employee_id?: string
}

export interface ConversationListWithEmployeeParams {
  employee_ids?: string[]
  limit?: number
  offset?: number
  /** 标题/员工名关键字（去掉空格后 LIKE 匹配），仅查元数据，不含正文 */
  keyword?: string
}

export interface ConversationCreateParams {
  employee_id: string
  skill_id?: string
  title?: string
  minimal_mode?: boolean
  /** 复用指定工作区路径（分支任务），传入时不新建任务目录；workspace_mode='custom' 时表示用户指定目录 */
  workspace_path?: string
  /** 工作区类型：custom=用户指定目录（新建任务时选择），缺省为 default（自动创建任务目录） */
  workspace_mode?: 'default' | 'custom'
}

export interface ConversationSearchParams {
  query: string
  employee_ids?: string[]
  limit?: number
}

export interface ConversationSearchResultItem {
  conversationId: string
  employeeId: string
  employeeName: string
  title: string
  summary: string
  previewSnippet: string
  lastMessageAt: number | null
  messageCount: number
}

export interface EmployeeProfileAnalyzeParams {
  collection_ids: string[]
  provider_id?: string
  model_id?: string
  additional_context?: string
  context_file?: { name: string; content: string }
}

export interface EmployeeProfileRefineParams {
  previous_messages: Array<{ role: string; content: string }>
  previous_profile: {
    roleName: string
    roleDescription: string
    description?: string
    suggestedTools: string[]
  }
  feedback: string
  provider_id: string
  model_id?: string
}

export interface EmployeeGenerateDescriptionParams {
  employee_id: string
  provider_id?: string
  model_id?: string
  /** 未保存的表单值优先于 DB（用于设置界面即时生成） */
  name?: string
  rules?: string
}

export interface EmployeeExportConfigParams {
  employee_id: string
  export_path: string
}

export interface EmployeeImportConfigParams {
  import_path: string
  conflict_strategy: 'skip' | 'overwrite' | 'merge'
}

export interface EmployeeExportPackageParams {
  employee_id: string
  export_path: string
}

export interface EmployeeImportPackageParams {
  import_path: string
  conflict_strategy: 'skip' | 'overwrite' | 'merge'
}

/**
 * 记忆作用域：
 * - employee：归属单个数字员工（需提供 employee_id）
 * - global：跨员工共享的用户级事实（忽略 employee_id）
 */
export type MemoryScope = 'employee' | 'global'

export interface EmployeeMemoryListParams {
  /** 员工作用域必填；global 作用域可省略 */
  employee_id?: string
  scope?: MemoryScope
}

export interface EmployeeMemoryCreateParams {
  employee_id?: string
  scope?: MemoryScope
  /** 缺省时服务端按内容生成同桶唯一的标识符 */
  key?: string
  /** 缺省时落到默认分类（事实知识） */
  topic?: string
  content: string
  is_pinned?: boolean
  source?: 'auto' | 'manual'
  importance?: 'critical' | 'normal' | 'low'
  /** 记忆类型：fact / preference / constraint / pitfall / conclusion */
  memory_type?: string
  /** 来源：conversation / manual / import */
  source_kind?: string
  source_id?: string
  confidence?: number
}

export interface EmployeeMemoryUpdateParams {
  id: string
  key?: string
  topic?: string
  content?: string
  is_pinned?: boolean
  importance?: 'critical' | 'normal' | 'low'
  /** 记忆类型：fact / preference / constraint / pitfall / conclusion */
  memory_type?: string
}

export interface EmployeeMemorySearchParams {
  employee_id?: string
  scope?: MemoryScope
  query: string
  limit?: number
}

export interface EmployeeMemoryExtractParams {
  employee_id: string
  messages: Array<{ role: string; content: string }>
  provider_id: string
  model_id?: string
  conversation_id?: string
}

export interface EmployeeMemoryConsolidateParams {
  employee_id?: string
  scope?: MemoryScope
  provider_id: string
  model_id?: string
}

export interface EmployeeMemoryStatsParams {
  employee_id?: string
  scope?: MemoryScope
}

export interface EmployeeMemoryExtractConversationParams {
  conversation_id: string
}

export interface MemoryEntityListParams {
  employee_id?: string
  limit?: number
  type?: 'project' | 'client' | 'person' | 'team' | 'document' | 'tool' | 'topic'
}

export interface MemoryEntityGetParams {
  id: string
}

export interface MemoryEntityCreateParams {
  type?: 'project' | 'client' | 'person' | 'team' | 'document' | 'tool' | 'topic'
  name: string
  aliases?: string[]
  summary?: string
  status?: string
  employee_id?: string
}

export interface MemoryEntityUpdateParams {
  id: string
  name?: string
  aliases?: string[]
  summary?: string
  status?: string
}

export interface MemoryProjectBriefParams {
  name_or_id: string
  employee_id?: string
}

export interface MemoryEntityMergeParams {
  source_id: string
  target_id: string
}

export interface MemoryProfileGetParams {
  employee_id?: string
}

export interface MemoryProfileRefreshParams {
  provider_id?: string
  model_id?: string
  employee_id?: string
}

export interface MemoryProfileUpdateParams {
  sections: Record<string, unknown>
  employee_id?: string
}

export interface MemoryCardListParams {
  employee_id?: string
  limit?: number
}

export interface MemoryCardGenerateParams {
  conversation_id: string
  provider_id?: string
  model_id?: string
}

export interface MemoryCardDeleteParams {
  conversation_id: string
}

export interface MemoryCardsBackfillParams {
  limit?: number
}

export interface MemoryWorkLogDeleteParams {
  period: 'day' | 'week' | 'month'
  date?: string
  employee_id?: string
  /** 按 id 删除已持久化的历史日志 */
  id?: string
}

export interface MemoryWorkLogListParams {
  limit?: number
  offset?: number
  employee_id?: string
}

export interface MemoryWorkLogParams {
  period: 'day' | 'week' | 'month'
  date?: string
  employee_id?: string
  provider_id?: string
  model_id?: string
  /** false = 只用启发式汇总（打开面板时默认），true = 允许调用 LLM 生成摘要 */
  use_llm?: boolean
}
