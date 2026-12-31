/**
 * 分层记忆域类型。
 *
 * 与旧 employee-memory-types 的分工：
 * - employee-memory-types：扁平事实记忆的容量、召回、嵌入参数（兼容旧实现）
 * - memory-types：会话卡、项目/实体卡、用户画像、工作日志等结构化记忆
 */

/** 长期记忆条目类型：事实之外，补上偏好、约束、踩坑、结论与画像 */
export type MemoryItemType =
  | 'fact'
  | 'preference'
  | 'constraint'
  | 'pitfall'
  | 'conclusion'
  | 'profile'
  | 'episode'

/** 实体类型：项目是核心，其余用于把数据挂到人与文件上 */
export type MemoryEntityType =
  | 'project'
  | 'client'
  | 'person'
  | 'team'
  | 'document'
  | 'tool'
  | 'topic'

/** 记忆作用域：user 跨员工；employee 归属员工；project 归属实体；conversation 归属会话 */
export type MemoryDomainScope = 'user' | 'employee' | 'project' | 'conversation'

export interface ConversationCard {
  conversation_id: string
  employee_id: string
  /** 员工名称（列表查询时联表带出，便于全局记忆展示） */
  employee_name?: string
  project_entity_id: string | null
  title: string
  goal: string
  outcome: string
  decisions: string[]
  artifacts: Array<{ name?: string; path?: string; kind?: string }>
  open_questions: string[]
  tags: string[]
  summary: string
  status: 'active' | 'done' | 'blocked' | 'archived'
  source_message_count: number
  /** 会话最后消息时间：周/月日志按这个时间归档，而不是卡片生成时间 */
  conversation_at: number
  created_at: number
  updated_at: number
}

export interface MemoryEntity {
  id: string
  type: MemoryEntityType
  name: string
  aliases: string[]
  summary: string
  status: string
  attributes: Record<string, unknown>
  employee_id: string | null
  scope: MemoryDomainScope
  created_at: number
  updated_at: number
  last_seen_at: number | null
  deleted_at: number | null
}

export interface MemoryRelation {
  id: string
  from_entity_id: string
  to_entity_id: string
  relation: string
  weight: number
  created_at: number
}

/** 用户画像分区；全部为可读文本，便于注入与用户编辑 */
export interface UserProfileSections {
  identity: string
  role: string
  organization: string
  domains: string[]
  goals: string[]
  active_projects: Array<{ name: string; status?: string; summary?: string }>
  preferences: string[]
  constraints: string[]
  artifact_expectations: string[]
  interests: string[]
  people: string[]
  tools: string[]
}

export interface UserProfile {
  sections: UserProfileSections
  version: number
  updated_at: number
}

export interface WorkDigest {
  id: string
  period_type: 'day' | 'week' | 'month'
  period_key: string
  scope: string
  summary: string
  highlights: string[]
  open_items: string[]
  projects: Array<{ id?: string; name: string; status?: string }>
  created_at: number
  updated_at: number
}

export type RetrievedMemoryKind = 'profile' | 'fact' | 'entity' | 'card' | 'digest'

export interface RetrievedMemory {
  kind: RetrievedMemoryKind
  id: string
  title: string
  content: string
  score: number
  /** 来源说明，注入时用于标注可信度与新鲜度 */
  source?: string
  updatedAt?: number
  meta?: Record<string, unknown>
}

export interface ProjectBrief {
  entity: MemoryEntity
  facts: Array<{ id: string; content: string; topic: string; importance: string }>
  cards: ConversationCard[]
  artifacts: Array<{ name?: string; path?: string; conversationId?: string }>
  timeline: Array<{ at: number; title: string; summary?: string }>
}

/** 会话卡生成输入 */
export interface ConversationCardInput {
  conversationId: string
  employeeId: string
  title: string
  messages: Array<{ role: string; content: string }>
  existingArtifacts: Array<{ name?: string; path?: string; kind?: string }>
  /** 已有项目名/别名：引导 LLM 复用已有项目，避免产生近义重复项目卡 */
  knownProjects?: Array<{ name: string; aliases: string[] }>
}

/** 会话卡 LLM 输出（实体字段允许缺省） */
export interface ConversationCardResult {
  title?: string
  goal?: string
  outcome?: string
  decisions?: string[]
  open_questions?: string[]
  tags?: string[]
  summary?: string
  status?: ConversationCard['status']
  project?: { name?: string; aliases?: string[]; summary?: string }
  entities?: Array<{ type?: MemoryEntityType; name?: string; summary?: string; aliases?: string[] }>
}

/** 每轮召回预算（按模型窗口分档） */
export interface MemoryBudget {
  coreChars: number
  recallChars: number
  toolChars: number
}

/** 会话卡生成节流：空闲多久后才认为会话结束 */
export const CARD_IDLE_SECONDS = 600
/** 会话卡只看最近 7 天的会话，避免启动时回填过久 */
export const CARD_RECENT_WINDOW_SECONDS = 7 * 24 * 3600
/** 单次检查最多生成 3 张卡 */
export const CARD_BATCH_SIZE = 3
/** 卡片输入给 LLM 的正文上限，避免一次塞入十几 MB */
export const CARD_INPUT_MAX_CHARS = 12000
/** 单张卡片摘要上限 */
export const CARD_SUMMARY_MAX_CHARS = 400
/** 画像刷新间隔：7 天 */
export const PROFILE_REFRESH_SECONDS = 7 * 24 * 3600

/** 不同上下文窗口下的记忆预算：常驻块 / 本轮召回 / 单次工具输出 */
export function resolveMemoryBudget(contextWindowTokens: number): MemoryBudget {
  if (contextWindowTokens < 16000) {
    return { coreChars: 1200, recallChars: 1200, toolChars: 1600 }
  }
  if (contextWindowTokens < 64000) {
    return { coreChars: 2000, recallChars: 2000, toolChars: 2400 }
  }
  return { coreChars: 2800, recallChars: 2800, toolChars: 3200 }
}
