import os from 'os'
import DatabaseService from './database.service'
import LLMClientService from './llm-client.service'
import { parseJsonRecord, resolveContextWindowTokens, resolveToolResultTrimThresholds } from './llm-request-builder'
import SkillRegistryService from './skill-registry.service'
import EmployeeMemoryService from './employee-memory.service'
import McpRegistryService from './mcp-registry.service'
import WorkspaceManagerService from './workspace-manager.service'
import { EmployeeAgent } from './agent/business/employee-agent'
import type { EmployeeAgentConfig } from './agent/business/employee-agent'
import { PROMPT_FORMAT_MARKER } from './agent/business/prompts'
import type { BaseAgentOptions } from './agent/core/base-agent'
import { allBuiltinTools, createKMSCollectionTools, createKMSTools, createListAvailableToolsTool, createInvokeToolTool, runSkillScriptTool, delegateTool, followupTool, launchAgentsTool, awaitAgentsTool, type SearchScopeRef } from './agent/tools'
import {
  listSubagentsTool, listSubagentProfilesTool, getSubagentStatusTool, cancelSubagentTool,
  readRunNotificationsTool, taskItemCreateTool, taskItemUpdateTool, taskItemListTool, submitStructuredResultTool,
  applyDelegationEnums,
} from './agent/tools/subagent-tools'
import SubAgentProfileService from './sub-agent-profile.service'
import { createConversationSearchTool } from './agent/tools/conversation-search.tool'
import { createConversationListTool } from './agent/tools/conversation-list.tool'
import { createMemorySearchTool } from './agent/tools/memory-search.tool'
import { createMemoryWriteTool } from './agent/tools/memory-write.tool'
import { MEMORY_BOUND_TOOL_IDS } from './employee-memory-types'
import MemoryPromptService from './memory/prompt.service'
import MemoryRetrievalService from './memory/retrieval.service'
import { resolveMemoryBudget } from './memory/memory-types'
import { createProjectBriefTool } from './agent/tools/project-brief.tool'
import { createWorkLogTool } from './agent/tools/work-log.tool'
import { resolveImageSupport } from './agent/llm/provider-compat'
import type { Message } from './agent/core/types'
import { parseEmployeeDelegation } from '../../shared/types'
import type { LLMModelConfig, ThinkingLevel } from '../../shared/types'
import type { DBEmployee, DBEmployeeTool } from '../../shared/db-types'
import type { ToolMode } from '../../shared/channels/tool'
import type { ToolDefinition } from './agent/tools/types'
import { createLogger } from './logger'
import LLMLoggerService from './llm-logger.service'
import PluginHostService from './plugin/plugin-host.service'
import EmployeeRegistryService from './employee-registry.service'
import { interactionContext } from './unified-interaction.service'

const logger = createLogger('AgentEvent')

/** Agent 缓存上限：按员工+供应商+模型+思考级别+会话+采样覆盖组合缓存，数量必须收敛，否则长期使用会持续增长 */
const AGENT_CACHE_MAX = 24
/** 空闲多久后回收 Agent（释放系统提示词、工具表与 MCP 引用），下次使用再重建 */
const AGENT_IDLE_TTL_MS = 30 * 60 * 1000
const AGENT_SWEEP_INTERVAL_MS = 5 * 60 * 1000

interface EmployeeChatStreamParams {
  employee_id: string
  provider_id: string
  model_id?: string
  messages: Array<{
    role: string
    content: string
    images?: string[]
    reasoning_content?: string
    toolCalls?: Array<{
      id: string
      name: string
      args: any
      result?: any
      /** 实际发送给 LLM 的工具结果原文（仅在与展示值不同时下发），重建 history 时优先使用 */
      resultRaw?: string
      /** 工具调用本身是否失败（异常/中止），重建 history 时回放给 Anthropic tool_result.is_error */
      isError?: boolean
      images?: string[]
      isComplete?: boolean
    }>
    toolCallId?: string
  }>
  options?: {
    temperature?: number
    max_tokens?: number
  }
  use_skills?: boolean
  collection_ids?: string[]
  enable_thinking?: ThinkingLevel
  conversation_id?: string
  minimal_mode?: boolean
  high_permission?: boolean
  /** 系统提示词覆盖：提供时忽略员工 rules，使用该提示词（供插件注入领域专用提示） */
  system?: string
}

interface EmployeeChatCallbacks {
  onChunk: (chunk: string) => void
  onThought: (thought: string) => void
  onToolCall: (toolCall: { id: string; name: string; args: any; iteration?: number }) => void
  onToolCallDelta?: (delta: { index: number; id?: string; name?: string; arguments: string }) => void
  onToolResult: (toolResult: { name: string; result: any; rawResult?: any; resultRaw?: string; generatedFiles?: any; images?: string[]; success?: boolean; isError?: boolean }) => void
  onToolProgress?: (progress: { toolCallId: string; name: string; progress: any }) => void
  /** 每次模型请求开始（渲染端据此记录失败重试的回滚边界） */
  onIterationStart?: (iteration: number) => void
  onIterationEnd?: (iteration: number) => void
  onDone: (metadata?: any) => void
  onError: (error: string) => void
}

interface CachedAgentEntry {
  agent: EmployeeAgent
  collectionIdsRef: SearchScopeRef
  /** 该 agent 持有的 MCP client 引用释放函数，agent 缓存被清除时调用 */
  mcpRelease?: () => Promise<void>
  /** 创建时的插件工具集合 epoch（插件增删/升级时由 bumpToolEpoch 递增；运行中的 agent 保留至本轮结束） */
  toolEpoch: number
  /** 创建时冻结的极简模式：toolEpoch 触发重建时沿用，避免按请求参数重建导致模式翻转 */
  minimalMode: boolean
  /** 该 agent 的记忆开关（注册员工以注册表 KV 为准） */
  memoryEnabled: boolean
  /** 构建常驻记忆块时的记忆数据集版本号，用于按需刷新（见 refreshMemoryPromptIfStale） */
  memoryRevision: number
  /** 所属会话（清理/回收时按会话精确定位，避免解析含冒号的员工 ID） */
  conversationId?: string
  /** 最近一次使用时间（LRU/TTL 回收依据） */
  lastUsedAt: number
}

class EmployeeAgentService {
  private db: DatabaseService
  private llmClient: LLMClientService
  private skillRegistry: SkillRegistryService
  private memoryService: EmployeeMemoryService
  private mcpRegistry: McpRegistryService
  private agentEntries: Map<string, CachedAgentEntry> = new Map()
  /** 进行中的 agent 构建（按 cacheKey 去重），防止并发重复创建与 MCP 连接泄漏 */
  private agentCreationInFlight: Map<string, Promise<CachedAgentEntry>> = new Map()
  /** 插件工具/员工/技能集合版本号：插件增删升级时递增，使存量 agent 缓存按工具集失效 */
  private toolEpoch = 0
  private sweepTimer: NodeJS.Timeout | null = null
  private static instance: EmployeeAgentService

  private constructor() {
    this.db = DatabaseService.getInstance()
    this.llmClient = LLMClientService.getInstance()
    this.skillRegistry = SkillRegistryService.getInstance()
    this.memoryService = EmployeeMemoryService.getInstance()
    this.mcpRegistry = McpRegistryService.getInstance()
    this.sweepTimer = setInterval(() => this.sweepIdleAgents(), AGENT_SWEEP_INTERVAL_MS)
    this.sweepTimer.unref?.()
  }

  static getInstance(): EmployeeAgentService {
    if (!EmployeeAgentService.instance) {
      EmployeeAgentService.instance = new EmployeeAgentService()
    }
    return EmployeeAgentService.instance
  }

  private async getOrCreateAgent(
    employeeId: string,
    providerId: string,
    modelId?: string,
    enableThinking?: ThinkingLevel,
    conversationId?: string,
    employee?: DBEmployee,
    minimalMode?: boolean,
    /** 单次调用级采样覆盖（前端 options.temperature / max_tokens），优先于模型与供应商配置 */
    streamOverrides?: { temperature?: number; maxTokens?: number }
  ): Promise<CachedAgentEntry> {
    // 缓存 key 必须包含 conversationId：不同任务（对话）各自持有独立 agent 实例，
    // 避免并发多任务时共享同一 agent（_running/_currentSignal/MCP 引用）导致互相中断。
    // 采样覆盖同样计入 key：不同采样参数需要各自的 provider 配置快照。
    const overrideKey = streamOverrides
      ? `${streamOverrides.temperature ?? 'd'}/${streamOverrides.maxTokens ?? 'd'}`
      : 'd/d'
    const cacheKey = `${employeeId}:${providerId}:${modelId || 'default'}:${enableThinking || 'no-thinking'}:${conversationId || 'no-conv'}:${overrideKey}`

    const existing = this.agentEntries.get(cacheKey)
    if (existing) {
      existing.lastUsedAt = Date.now()
      // 插件工具集合已变更（bumpToolEpoch）且该 agent 不在运行 → 丢弃旧缓存按新工具集重建
      if (existing.toolEpoch !== this.toolEpoch) {
        if (!existing.agent.isRunning()) {
          this.purgeEntry(cacheKey, existing)
          // 重建沿用创建时冻结的极简模式，而不是本次调用参数（会话模式不随单次请求翻转）
          minimalMode = existing.minimalMode
        } else {
          // 运行中：本次 run 的 tools schema 已快照，保留旧工具集跑完本轮，任务结束后下次访问自然重建
          return existing
        }
      } else {
        return existing
      }
    }

    // 并发去重：同一 cacheKey 的创建请求复用进行中的构建，
    // 避免重复建 agent + 先建者的 mcpRelease 永不释放（MCP 连接泄漏）
    const inFlight = this.agentCreationInFlight.get(cacheKey)
    if (inFlight) return inFlight

    const creation = this.doCreateAgent(
      cacheKey, employeeId, providerId, modelId, enableThinking,
      conversationId, employee, minimalMode, streamOverrides
    )
    this.agentCreationInFlight.set(cacheKey, creation)
    try {
      return await creation
    } finally {
      this.agentCreationInFlight.delete(cacheKey)
    }
  }

  private async doCreateAgent(
    cacheKey: string,
    employeeId: string,
    providerId: string,
    modelId?: string,
    enableThinking?: ThinkingLevel,
    conversationId?: string,
    employee?: DBEmployee,
    minimalMode?: boolean,
    streamOverrides?: { temperature?: number; maxTokens?: number }
  ): Promise<CachedAgentEntry> {
    const emp = employee
      ?? this.db.getDb().prepare('SELECT * FROM employees WHERE id = ?').get(employeeId) as DBEmployee | undefined
      // 注册员工（内置/插件）无 DB 记录：回退注册表解析
      ?? EmployeeRegistryService.getInstance().toDBEmployee(employeeId)
    if (!emp) {
      throw new Error(`Employee ${employeeId} not found`)
    }

    const config = await this.llmClient.getProviderConfig(providerId)
    if (!config) {
      throw new Error(`Provider ${providerId} not found`)
    }

    // 身份由系统提示词模板锚定；rules 是唯一权威的用户自定义指令来源
    let instructions = ''
    let role: string | undefined
    if (emp.profile_json) {
      try {
        const profile = JSON.parse(emp.profile_json)
        if (profile.roleName) {
          role = profile.roleName
        }
      } catch (error) {
        logger.warn('Failed to parse employee profile_json', error)
      }
    }
    // 规则（系统提示词中的自定义指令）：唯一权威来源
    if (emp.rules?.trim()) {
      instructions = emp.rules
    }

    const employeeSkills = this.skillRegistry.getEmployeeSkills(employeeId)

    const enabledSkillPaths = employeeSkills.enabled.map(skill => skill.installPath)

    const modelConfig = this.getModelConfig(config, modelId)

    const resolvedModelName = modelConfig?.model || modelId || config.model
    // 上下文窗口与工具结果裁剪水位统一由模型配置派生：裁剪必须跟随真实窗口，不能固定 80k
    const contextWindowTokens = resolveContextWindowTokens(modelConfig)
    const trimThresholds = resolveToolResultTrimThresholds(contextWindowTokens)

    const memoryEnabled = this.isMemoryEnabled(employeeId, emp)
    const memoryPrompt = memoryEnabled
      ? MemoryPromptService.getInstance().buildCoreMemoryPrompt(
          employeeId,
          resolveMemoryBudget(contextWindowTokens).coreChars,
        )
      : undefined

    // 委托能力：由员工级 delegation_json 单独控制（默认开启）。
    // targetIds 仅约束「委托给已有员工」；未选择目标时仍可派发临时子智能体/子智能体模板。
    // 关闭条件：员工显式关闭 / 极简模式（不传任何工具）/ inline 子智能体（执行者而非主管）
    //          / 内置与插件员工（专家执行者定位，默认不扮演主管；其委托设置本身也不可编辑）
    const delegation = parseEmployeeDelegation(emp.delegation_json)
    const isSubAgentId = emp.id.startsWith('inline:')
    const isRegisteredId = emp.id.startsWith('builtin:') || emp.id.startsWith('plugin:')
    const delegationEnabled = delegation.enabled
      && !minimalMode
      && !isSubAgentId
      && !isRegisteredId
    const delegationTargets = delegationEnabled
      ? this.queryDelegationTargets(delegation.targetIds, emp.id)
      : []
    // 可复用子智能体模板（内置 explore/general + 用户自建）：作为「预置执行者」候选，随稳定上下文与工具枚举下发
    const delegationProfiles = delegationEnabled
      ? SubAgentProfileService.getInstance().list()
          .map(p => ({ id: p.id, name: p.name, description: p.description }))
          // 提示词必须字节稳定：模板按名称/ID 排序，避免 updated_at 顺序变化导致稳定头漂移
          .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
      : []

    const agentConfig: EmployeeAgentConfig = {
      employeeId: emp.id,
      name: emp.name,
      instructions,
      role,
      model: resolvedModelName,
      apiKey: config.api_key,
      baseUrl: config.base_url || this.llmClient.getBaseURL(config),
      providerType: config.provider_type,
      apiFormat: config.api_format,
      supportsImageInput: resolveImageSupport(config.provider_type, resolvedModelName, modelConfig?.supports_image_input),
      enableThinking: enableThinking ?? modelConfig?.enable_thinking ?? false,
      sessionId: conversationId,
      trimHighWaterTokens: trimThresholds.high,
      trimLowWaterTokens: trimThresholds.low,
      // 采样 / 传输设置：单次调用覆盖 > 模型配置 > 供应商配置
      stream: {
        temperature: streamOverrides?.temperature ?? modelConfig?.temperature ?? config.temperature,
        maxTokens: streamOverrides?.maxTokens ?? modelConfig?.max_tokens ?? config.max_tokens,
        topP: modelConfig?.top_p,
        frequencyPenalty: modelConfig?.frequency_penalty,
        presencePenalty: modelConfig?.presence_penalty,
        thinkingBudget: modelConfig?.thinking_budget,
        timeoutMs: config.timeout_ms,
        extraHeaders: parseJsonRecord(config.extra_headers_json),
        extraBody: parseJsonRecord(config.extra_body_json),
      },
      allowedSkillPaths: enabledSkillPaths,
      autoDiscoverSkills: true,
      delegationTargets,
      delegationProfiles,
      delegationEnabled,
      debug: modelConfig?.debug ?? false,
      workspaceGuidance: (() => {
        // 稳定不变的环境信息（系统环境）保留在 system prompt；
        // 任务工作区信息随任务变化，改由动态上下文 <workspace> 注入（见 buildWorkspaceContextPrompt）
        const platformMap: Record<string, string> = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }
        const osName = platformMap[process.platform] || process.platform
        const osRelease = os.release()
        const osArch = os.arch()
        return `System environment: ${osName} ${osRelease} (${osArch})`
      })(),
    }

    const agentOptions: BaseAgentOptions = {
      memoryConfig: {
        maxTokens: contextWindowTokens,
        strategy: modelConfig?.memory_strategy ?? 'sliding_window_with_summary',
        recentTurnsToKeep: modelConfig?.recent_turns_to_keep ?? 10,
      },
      toolTimeoutMs: modelConfig?.tool_timeout_ms ?? 30000,
      toolMaxRetries: modelConfig?.tool_max_retries ?? 2,
      toolMaxResultSize: modelConfig?.tool_max_result_size ?? 50000,
      onEvent: (event, data) => {
        logger.info(`${event}`, data)
        // 事件桥：转发给订阅 'agent:event' 的插件；无订阅者时 notifyKernelEvent 早退，零额外成本
        PluginHostService.getInstance().notifyAgentEvent(employeeId, conversationId, event, data)
      },
    }

    const agent = new EmployeeAgent(agentConfig, agentOptions)

    // 极简模式在 agent 创建时冻结（绑定任务/对话），后续消息不可更改：
    // 若在缓存命中后仍逐条 setMinimalMode，开启极简的新任务会污染旧任务共享的 agent，
    // 导致旧任务误判为极简而不再传递工具。设计上极简模式是任务的创建期配置，首次消息后固定。
    agent.setMinimalMode(!!minimalMode)

    // skill 激活统一通过 activate_skill 工具（渐进披露第 2 层），
    // 不再为每个 skill 注册 skill_<name> 工具，避免工具表膨胀。
    // 斜杠菜单 /<skill-name> 由前端转换为 activate_skill 调用指令。
    const toolModes = this.getEmployeeToolModes(employeeId, memoryEnabled)
    agent.registerTools(this.applyToolModes(allBuiltinTools, toolModes))

    // 子会话执行协议工具（台账收尾 + 结构化上报）：与「能否作为主管委托」无关，
    // 只要当前作为被委托的子会话执行就必须注册——运行时会强制子会话调用它们
    // （台账收尾 task_item_update、output_schema 的 submit_structured_result），
    // 缺失会让子会话找不到工具、无法收尾。受限白名单角色（inline/内置/插件员工）同样需要。
    const isSubSession = !!interactionContext.getStore()?.delegationId
    const subSessionProtocolTools = [taskItemUpdateTool, taskItemListTool, submitStructuredResultTool]

    // 委托类工具（串行委托 + 并行派发 + 追问 + 运行观测/台账/结构化上报）：
    // 默认注册（见上方 delegationEnabled），不走 employee_tools 三态配置。
    // 委托目标/模板以 enum 注入工具 schema，使模型无需先读上下文即可内省可用 id。
    if (delegationEnabled) {
      const enumTargets = delegationTargets.map(t => ({ id: t.id, name: t.name }))
      const enumProfiles = delegationProfiles.map(p => ({ id: p.id, name: p.name }))
      agent.registerTools([
        applyDelegationEnums(delegateTool, enumTargets, enumProfiles),
        applyDelegationEnums(launchAgentsTool, enumTargets, enumProfiles),
        followupTool, awaitAgentsTool,
        listSubagentsTool, listSubagentProfilesTool, getSubagentStatusTool,
        cancelSubagentTool, readRunNotificationsTool,
        taskItemCreateTool, ...subSessionProtocolTools,
      ])
    } else if (isSubSession) {
      // 不具备委托能力但仍作为子会话执行（受限/内置/插件子智能体）：仅补执行协议工具
      agent.registerTools(subSessionProtocolTools)
    }

    // 插件贡献的 agent 工具（如日历插件注册的日历待办工具），参与三态配置
    const pluginAgentTools = this.getPluginAgentTools()
    if (pluginAgentTools.length > 0) {
      agent.registerTools(this.applyToolModes(pluginAgentTools, toolModes))
    }

    const collectionIdsRef: SearchScopeRef = { current: { collectionIds: [] } }
    agent.registerTools(this.applyToolModes(createKMSTools(collectionIdsRef), toolModes))
    agent.registerTools(this.applyToolModes(createKMSCollectionTools(collectionIdsRef), toolModes))

    // run_skill_script 工具：受全局开关 skills_enable_script_execution 控制（默认禁用）
    const scriptExecRow = this.db.getDb().prepare("SELECT value FROM settings WHERE key = 'skills_enable_script_execution'").get() as { value: string } | undefined
    if (scriptExecRow?.value === '1' || scriptExecRow?.value === 'true') {
      agent.registerTools([runSkillScriptTool])
    }

    if (toolModes.get('search_conversations') !== 'off') {
      agent.registerTools(this.applyToolModes(createConversationSearchTool(employeeId), toolModes))
    }

    if (toolModes.get('list_conversations') !== 'off' || toolModes.get('get_conversation_detail') !== 'off') {
      agent.registerTools(this.applyToolModes(createConversationListTool(employeeId), toolModes))
    }

    // 长期记忆检索工具：仅在记忆开启时注册（记忆关闭时无记忆可检索）
    if (memoryEnabled && toolModes.get('search_memories') !== 'off') {
      agent.registerTools(this.applyToolModes(createMemorySearchTool(employeeId), toolModes))
      agent.registerTools(this.applyToolModes(createMemoryWriteTool(employeeId), toolModes))
      agent.registerTools(this.applyToolModes(createProjectBriefTool(employeeId), toolModes))
      agent.registerTools(this.applyToolModes(createWorkLogTool(employeeId), toolModes))
    }

    // 注入员工已启用的外部 MCP server 工具（标记为按需工具）
    // 失败容忍：单个 server 失败不影响 agent 创建，仅记录日志
    let mcpRelease: (() => Promise<void>) | undefined
    try {
      const mcpResult = await this.mcpRegistry.buildAgentTools(employeeId)
      if (mcpResult.tools.length > 0) {
        const mcpOnDemandTools = mcpResult.tools.map(t => ({ ...t, onDemand: true }))
        agent.registerTools(mcpOnDemandTools)
        mcpRelease = mcpResult.release
        logger.info(`Injected ${mcpOnDemandTools.length} MCP tools for employee ${employeeId}`)
      }
    } catch (err: any) {
      logger.warn(`Failed to inject MCP tools for employee ${employeeId}: ${err?.message || err}`)
    }

    // 注册元工具（常驻 LLM tools 数组）：list_available_tools + invoke_tool
    agent.registerTools([
      createListAvailableToolsTool(agent.getToolRegistry()),
      createInvokeToolTool(agent.getToolDispatcher(), agent.getToolRegistry()),
    ])

    if (memoryPrompt) {
      agent.updateMemoryPrompt(memoryPrompt)
    }

    // 注入任务工作区上下文与任务发起时间（随会话稳定，不走 system prompt → 保持 KV cache 前缀稳定）
    agent.updateWorkspaceContextPrompt(this.buildWorkspaceContextPrompt(emp, conversationId))
    agent.updateTaskTimePrompt(this.buildTaskTimePrompt(conversationId))

    // 挂插件中间件（链首守卫）：逆序 attach，保证注册优先的插件中间件最先执行（FIFO）
    const pluginMiddlewares = PluginHostService.getInstance().getAgentToolMiddlewares()
    for (const mw of pluginMiddlewares.reverse()) {
      agent.useToolMiddleware(mw)
    }

    const entry: CachedAgentEntry = {
      agent,
      collectionIdsRef,
      mcpRelease,
      toolEpoch: this.toolEpoch,
      minimalMode: agent.getMinimalMode(),
      memoryEnabled,
      memoryRevision: this.memoryService.getRevision(),
      conversationId,
      lastUsedAt: Date.now(),
    }
    this.agentEntries.set(cacheKey, entry)
    this.trimAgentCache()
    return entry
  }

  /**
   * 记忆开关判定：注册员工（内置/插件）以注册表 KV 为准，
   * 其 DB 影子记录的 memory_enabled 恒为 0，不可作判定依据。
   * 未传 emp 时按 employeeId 查库（供工具列表等外部调用）。
   */
  isMemoryEnabled(employeeId: string, emp?: DBEmployee): boolean {
    const registered = EmployeeRegistryService.getInstance().getRegistered(employeeId)
    if (registered) return registered.memory_enabled === true
    const target = emp ?? (this.db.getDb()
      .prepare('SELECT * FROM employees WHERE id = ?')
      .get(employeeId) as DBEmployee | undefined)
    return target?.memory_enabled === 1
  }

  /**
   * 按记忆数据集版本号懒刷新 agent 的常驻记忆块。
   *
   * 记忆提取/整理在会话进行中由定时任务写入；若只在 agent 创建时注入一次，
   * 新记忆在本会话内永远不可见。版本号未变化时不重算（零额外开销），
   * 变化时才重建常驻块——常驻块只含置顶/关键记忆，体量小且稳定，对 KV cache 影响有限。
   */
  private refreshMemoryPromptIfStale(entry: CachedAgentEntry, employeeId: string): void {
    const current = this.memoryService.getRevision()
    if (entry.memoryRevision === current) return
    entry.agent.updateMemoryPrompt(
      entry.memoryEnabled ? MemoryPromptService.getInstance().buildCoreMemoryPrompt(employeeId) : undefined
    )
    entry.memoryRevision = current
  }

  /**
   * 查询可委托员工列表（供 [DELEGATION] 段与工具 schema 枚举下发）：
   * - targetIds 非空 → 白名单模式，仅返回其中的员工；
   * - targetIds 为空 → 不限制模式，返回全部可被委托的员工（与运行时校验一致）。
   * 统一过滤：排除自己、明确拒绝被委托（acceptDelegation=false）、已禁用员工；按名称排序保持提示词稳定。
   */
  private queryDelegationTargets(targetIds: string[], selfEmployeeId: string): NonNullable<EmployeeAgentConfig['delegationTargets']> {
    const cols = 'id, name, description, profile_json, delegation_json'
    const candidates = new Map<string, { id: string; name: string; description?: string; profile_json?: string; delegation_json?: string | null }>()
    let rows: Array<{ id: string; name: string; description?: string; profile_json?: string; delegation_json?: string | null }> = []
    try {
      rows = (targetIds.length > 0
        ? this.db.getDb().prepare(`SELECT ${cols} FROM employees WHERE id IN (${targetIds.map(() => '?').join(',')})`).all(...targetIds)
        : this.db.getDb().prepare(`SELECT ${cols} FROM employees`).all()) as typeof rows
    } catch { /* DB 异常时不注入委托目标 */ }
    for (const r of rows) candidates.set(r.id, r)

    // 注册员工（内置/插件）：白名单模式仅补指定 id；不限制模式补全部（DB 影子记录已存在时以 DB 行为准）
    const registered = targetIds.length > 0
      ? targetIds.map(id => EmployeeRegistryService.getInstance().getRegistered(id)).filter((r): r is NonNullable<typeof r> => !!r)
      : EmployeeRegistryService.getInstance().listRegistered()
    for (const reg of registered) {
      if (candidates.has(reg.id)) continue
      candidates.set(reg.id, { id: reg.id, name: reg.name, description: reg.description, profile_json: reg.profile_json, delegation_json: null })
    }

    const out: NonNullable<EmployeeAgentConfig['delegationTargets']> = []
    for (const c of candidates.values()) {
      if (!c.id || c.id === selfEmployeeId) continue
      if (!parseEmployeeDelegation(c.delegation_json).acceptDelegation) continue
      // 已禁用的员工不参与委托
      if (!EmployeeRegistryService.getInstance().isEnabled(c.id)) continue
      let role: string | undefined
      try { role = c.profile_json ? JSON.parse(c.profile_json)?.roleName : undefined } catch { /* ignore */ }
      out.push({ id: c.id, name: c.name, description: c.description, role })
    }
    out.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    return out
  }

  /**
   * 工具三态（on/on_demand/off）映射：
   * - 无配置行 → 按工具定义默认模式（onDemand 标志：常驻=on，否则 on_demand）
   * - 有配置行 → 使用 tool_mode 列值
   * - 记忆开关关闭时，与记忆绑定的工具在配置行之后被强制 off（记忆数据不可用）
   */
  private getEmployeeToolModes(employeeId: string, memoryEnabled: boolean): Map<string, ToolMode> {
    const modeMap = new Map<string, ToolMode>()
    for (const t of allBuiltinTools) {
      modeMap.set(t.id, t.onDemand ? 'on_demand' : 'on')
    }
    // 插件贡献工具的默认模式：第三方插件默认关闭，需在员工设置中手动启用
    for (const t of PluginHostService.getInstance().getAgentTools() as any[]) {
      modeMap.set(t.id, 'off')
    }
    // KMS 工具（工厂函数创建，默认按需）；脚本工具由 skills_enable_script_execution 开关单独控制
    const extraOnDemandIds = [
      'kms_search', 'kms_get_content', 'kms_list_collections',
    ]
    for (const id of extraOnDemandIds) {
      modeMap.set(id, 'on_demand')
    }

    // 对话记忆工具（工厂函数创建）：记忆开启时默认常驻；关闭时由末尾统一强制 off
    if (memoryEnabled) {
      for (const id of MEMORY_BOUND_TOOL_IDS) {
        modeMap.set(id, 'on')
      }
    }

    // 平级协作消息工具默认关闭（委托类工具不在此列：由员工委托设置驱动注册）
    modeMap.set('send_message', 'off')
    modeMap.set('read_messages', 'off')

    // 注册员工（内置/插件）的默认工具声明：将声明中的工具强制启用，
    // 使插件员工开箱即用（插件工具默认 off，不覆盖则无法工作）
    const registryDefaults = EmployeeRegistryService.getInstance().getDefaultToolModes(employeeId)
    if (registryDefaults) {
      for (const [toolId, mode] of registryDefaults) {
        if (mode === 'on' || mode === 'on_demand') modeMap.set(toolId, mode)
      }
    }

    // 工具白名单收窄（临时子智能体声明受限能力，如只读检索角色）：
    // 白名单外一律置 off（applyToolModes 会据此移除工具），仅保留声明内的工具
    const allowlist = EmployeeRegistryService.getInstance().getToolAllowlist(employeeId)
    if (allowlist) {
      const allowed = new Set(allowlist)
      for (const id of modeMap.keys()) {
        if (!allowed.has(id)) modeMap.set(id, 'off')
      }
      for (const id of allowlist) {
        if (modeMap.has(id)) modeMap.set(id, 'on')
      }
    }

    const rows = this.db.getDb().prepare(
      'SELECT tool_id, tool_mode FROM employee_tools WHERE employee_id = ?'
    ).all(employeeId) as DBEmployeeTool[]

    for (const row of rows) {
      if (modeMap.has(row.tool_id) && (row.tool_mode === 'on' || row.tool_mode === 'on_demand' || row.tool_mode === 'off')) {
        modeMap.set(row.tool_id, row.tool_mode)
      }
    }

    // 记忆关闭：历史遗留的配置行不得复活记忆绑定工具，末位强制 off
    if (!memoryEnabled) {
      for (const id of MEMORY_BOUND_TOOL_IDS) {
        modeMap.set(id, 'off')
      }
    }
    return modeMap
  }

  /** 按员工工具模式过滤并应用 onDemand 标志（off 移除，on_demand 标记按需，on 常驻） */
  private applyToolModes(tools: ToolDefinition[], modeMap: Map<string, ToolMode>): ToolDefinition[] {
    return tools
      .filter(t => modeMap.get(t.id) !== 'off')
      .map(t => ({ ...t, onDemand: modeMap.get(t.id) === 'on_demand' }))
  }

  /**
   * 插件贡献的 agent 工具：注入 employeeId 上下文（与内置工具经 interactionContext 读取保持一致）。
   * 插件 handler 仅感知 { onProgress, employeeId }，宿主在注册时补齐运行时上下文。
   */
  private getPluginAgentTools(): ToolDefinition[] {
    const tools = PluginHostService.getInstance().getAgentTools() as Array<{
      id: string; name: string; title: string; description: string; summary?: string
      parameters: any; handler: (args: any, context?: any) => any; onDemand?: boolean
      permission?: string; timeoutMs?: number; noRetry?: boolean; metadata?: any
    }>
    return tools.map(t => ({
      ...t,
      source: 'plugin' as const,
      permission: t.permission as ToolDefinition['permission'],
      handler: (args: any, context: any) => t.handler(args, {
        ...(context || {}),
        employeeId: interactionContext.getStore()?.employeeId ?? null,
      }),
    }))
  }

  /** 构建任务工作区上下文（随会话稳定，注入 <workspace> 上下文块） */
  private buildWorkspaceContextPrompt(emp: DBEmployee, conversationId?: string): string | undefined {
    const taskWorkspace = conversationId
      ? WorkspaceManagerService.getInstance().getConversationWorkspacePath(conversationId)
      : ''
    const taskTemp = conversationId
      ? WorkspaceManagerService.getInstance().getConversationTaskTempPath(conversationId)
      : ''
    const lines: string[] = []
    if (taskWorkspace) {
      if (taskTemp) {
        lines.push(`Current task workspace: ${taskWorkspace} (read/write authorized). Put final deliverables here and keep it free of intermediate files.`)
        lines.push(`Task temp directory: ${taskTemp} (read/write authorized; system-managed and auto-cleaned with the task). Put intermediate scripts, conversion outputs, downloads and caches here, not in the workspace. Never write outside the workspace and the task temp directory.`)
      } else {
        lines.push(`Current task workspace: ${taskWorkspace} (read/write authorized). Create and modify all scripts, temporary files, and deliverables inside it unless the user requests otherwise; never write outside it.`)
      }
    } else if (emp.workspace_path) {
      // 旧对话无任务工作区：回退到员工目录作为读写边界，保持兼容
      lines.push(`Workspace: ${emp.workspace_path} (read/write authorized; create and modify files directly.)`)
    }
    return lines.length > 0 ? lines.join('\n') : undefined
  }

  /** 构建任务发起时间（无会话时回退当前时间，注入 <task_time> 上下文块） */
  private buildTaskTimePrompt(conversationId?: string): string | undefined {
    let ts: number | undefined
    if (conversationId) {
      const row = this.db.getDb().prepare('SELECT created_at FROM conversations WHERE id = ?').get(conversationId) as { created_at?: number } | undefined
      ts = row?.created_at
    }
    const d = ts ? new Date(ts * 1000) : new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    return `Task started at: ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  }

  private getModelConfig(config: any, modelId?: string): LLMModelConfig & Record<string, any> | null {
    if (!config?.models_json) return null
    try {
      const models: Array<LLMModelConfig & Record<string, any>> = JSON.parse(config.models_json)
      const matched = modelId
        ? models.find(m => m.id === modelId) || models.find(m => m.model === modelId)
        : models.find(m => (m.category || 'chat') === 'chat') ?? models[0]
      return matched ?? null
    } catch {
      return null
    }
  }

  async chatStream(params: EmployeeChatStreamParams, callbacks: EmployeeChatCallbacks, signal?: AbortSignal): Promise<void> {
    const { employee_id, provider_id, model_id, messages, use_skills = true, collection_ids = [], enable_thinking, conversation_id, minimal_mode = false, high_permission = false, system } = params

    const employee = this.db.getDb().prepare('SELECT * FROM employees WHERE id = ?').get(employee_id) as DBEmployee | undefined
    const employeeName = employee?.name || EmployeeRegistryService.getInstance().getRegistered(employee_id)?.name || 'unknown'

    logger.info(`Chat stream started: employee="${employeeName}"(${employee_id}), conversation=${conversation_id || 'none'}, msgs=${messages.length}, skills=${use_skills}, thinking=${enable_thinking ?? 'auto'}, minimal=${minimal_mode}, highPerm=${high_permission}`)

    const logCtx = {
      employeeId: employee_id,
      employeeName,
      conversationId: conversation_id,
      source: 'chat',
    }

    await LLMLoggerService.getInstance().runWithContext(logCtx, async () => {
      const entry = await this.getOrCreateAgent(
        employee_id, provider_id, model_id, enable_thinking, conversation_id, employee, minimal_mode,
        params.options ? { temperature: params.options.temperature, maxTokens: params.options.max_tokens } : undefined
      )
      const agent = entry.agent
      entry.collectionIdsRef.current.collectionIds = collection_ids || []
      // 记忆可能在会话进行中被定时任务写入，按版本号懒刷新常驻记忆块
      this.refreshMemoryPromptIfStale(entry, employee_id)

      const history: Message[] = this.expandFrontendMessages(messages.slice(0, -1))
      const lastMsg = messages[messages.length - 1]
      const query = lastMsg?.content || ''
      const queryImages = lastMsg?.images

      // 插件注入的 system 只作用于本次 run（systemPromptOverride），不写 agent 缓存：
      // 否则无 DB 缓存的新会话会把插件提示词当作会话提示词继续生效并持久化，永久污染会话。
      // KB 范围始终按本轮 collectionIds 更新，与是否覆盖 system 无关。
      // 语义召回与系统提示词/迭代数解析并发：embedding 调用不串行叠加到首字延迟上；
      // 任何失败都降级为不注入，不影响本轮对话。
      const recalledMemoryPromise = (entry.memoryEnabled && !agent.getMinimalMode() && query.trim())
        ? MemoryRetrievalService.getInstance().buildRecalledPrompt(employee_id, query).catch(() => undefined)
        : Promise.resolve(undefined)

      const systemPromptCached = system
        ? false
        : await this.loadCachedSystemPrompt(agent, conversation_id)
      this.updateKBContextForAgent(agent, collection_ids, agent.getMinimalMode())
      const [maxIterations, recalledMemoryPrompt] = await Promise.all([
        this.resolveMaxIterations(provider_id, model_id),
        recalledMemoryPromise,
      ])
      agent.updateRecalledMemoryPrompt(recalledMemoryPrompt)

      await agent.runStream(
        {
          query,
          history,
          useSkills: use_skills,
          maxIterations,
          systemPromptOverride: system || undefined,
          metadata: { queryImages },
        },
        {
          onChunk: callbacks.onChunk,
          onThought: callbacks.onThought,
          onToolCall: callbacks.onToolCall,
          onToolCallDelta: callbacks.onToolCallDelta,
          onToolResult: callbacks.onToolResult,
          onToolProgress: callbacks.onToolProgress,
          onIterationStart: callbacks.onIterationStart,
          onIterationEnd: callbacks.onIterationEnd,
          onDone: (metadata?: any) => {
            callbacks.onDone(metadata)
          },
          onError: callbacks.onError,
        },
        signal
      )

      this.persistSystemPrompt(conversation_id, agent, systemPromptCached)
    })
  }

  /** 从 conversations 表加载字节级稳定的 system prompt 缓存（KV cache 前缀命中） */
  private async loadCachedSystemPrompt(
    agent: EmployeeAgent,
    conversationId: string | undefined,
  ): Promise<boolean> {
    if (!conversationId) return false
    const conv = this.db.getDb().prepare(
      `SELECT system_prompt FROM conversations WHERE id = ?`
    ).get(conversationId) as { system_prompt?: string } | undefined
    const cached = conv?.system_prompt
    // 用格式标记识别旧版本缓存：不含 PROMPT_FORMAT_MARKER 的一律丢弃并按新格式重建
    if (cached && cached.includes(PROMPT_FORMAT_MARKER)) {
      agent.setCachedSystemPrompt(cached)
      return true
    }
    return false
  }

  /** 更新 KB 范围上下文：独立于 system prompt，按本轮 collectionIds 设置 */
  private updateKBContextForAgent(
    agent: EmployeeAgent,
    collectionIds: string[],
    minimalMode: boolean,
  ): void {
    if (minimalMode || collectionIds.length === 0) {
      agent.updateKBContextPrompt(undefined)
      return
    }
    const kmsService = require('./kms/kms.service').default.getInstance()
    const allCollections = kmsService.listCollections() as any[]
    const selected = allCollections.filter((c: any) => collectionIds.includes(c.id))
    if (selected.length > 0) {
      const names = selected.map((c: any) => c.name).join('、')
      agent.updateKBContextPrompt(`Knowledge collections in this conversation: ${names} (kms_search defaults to these collections.)`)
    } else {
      agent.updateKBContextPrompt(undefined)
    }
  }

  private async resolveMaxIterations(providerId: string, modelId?: string): Promise<number> {
    const config = await this.llmClient.getProviderConfig(providerId)
    if (!config?.models_json) return 400
    try {
      const models: LLMModelConfig[] = JSON.parse(config.models_json)
      const matched = modelId
        ? models.find(m => m.id === modelId) || models.find(m => m.model === modelId)
        : models.find(m => (m.category || 'chat') === 'chat') ?? models[0]
      if (matched?.max_retry !== undefined) {
        return matched.max_retry
      }
    } catch (err: any) {
      logger.warn(`Failed to parse models_json for max_iterations (provider=${providerId}):`, err?.message || err)
    }
    return 400
  }

  private persistSystemPrompt(
    conversationId: string | undefined,
    agent: EmployeeAgent,
    systemPromptCached: boolean
  ): void {
    if (!conversationId || systemPromptCached) return
    const cachedPrompt = agent.getCachedSystemPrompt()
    if (cachedPrompt) {
      this.db.getDb().prepare(
        `UPDATE conversations SET system_prompt = ? WHERE id = ?`
      ).run(cachedPrompt, conversationId)
    }
  }

  async compactConversation(params: {
    employee_id: string
    provider_id: string
    model_id?: string
    messages: EmployeeChatStreamParams['messages']
    conversation_id?: string
    collection_ids?: string[]
    enable_thinking?: ThinkingLevel
    minimal_mode?: boolean
  }): Promise<{ summary: string; stats: any }> {
    const { employee_id, provider_id, model_id, messages, conversation_id, collection_ids = [], enable_thinking, minimal_mode = false } = params

    const employee = this.db.getDb().prepare('SELECT * FROM employees WHERE id = ?').get(employee_id) as DBEmployee | undefined
    const employeeName = employee?.name || EmployeeRegistryService.getInstance().getRegistered(employee_id)?.name || 'unknown'

    const logCtx = {
      employeeId: employee_id,
      employeeName,
      conversationId: conversation_id,
      source: 'compact',
    }

    return LLMLoggerService.getInstance().runWithContext(logCtx, async () => {
      const entry = await this.getOrCreateAgent(employee_id, provider_id, model_id, enable_thinking, conversation_id, undefined, minimal_mode)
      const agent = entry.agent
      entry.collectionIdsRef.current.collectionIds = collection_ids

      const history = this.expandFrontendMessages(messages)

      await this.loadCachedSystemPrompt(agent, conversation_id)
      this.updateKBContextForAgent(agent, collection_ids, agent.getMinimalMode())

      const { summary, stats } = await agent.compactConversation(history)

      return { summary, stats }
    })
  }

  getContextStats(params: {
    employee_id: string
    provider_id: string
    model_id?: string
    enable_thinking?: ThinkingLevel
    conversation_id?: string
  }): any {
    const { employee_id, provider_id, model_id, enable_thinking, conversation_id } = params
    // getOrCreateAgent 的 key 含 conversationId 与采样覆盖段（overrideKey）。
    // 本查询无法预知 overrideKey，故按前缀匹配：优先返回无采样覆盖（override='d/d'）的条目。
    const base = `${employee_id}:${provider_id}:${model_id || 'default'}:${enable_thinking || 'no-thinking'}:${conversation_id || 'no-conv'}:`
    let fallbackEntry: CachedAgentEntry | null = null
    for (const [key, entry] of this.agentEntries) {
      if (!key.startsWith(base)) continue
      if (key.endsWith(':d/d')) return entry.agent.getContextStats()
      fallbackEntry = entry
    }
    if (!fallbackEntry) return null
    return fallbackEntry.agent.getContextStats()
  }

  /** 插件/工具集合变更后调用：递增 epoch 使存量 agent 缓存按工具集失效（运行中的保留至本轮结束） */
  bumpToolEpoch(): void {
    this.toolEpoch += 1
    logger.info(`Agent 工具集 epoch 递增: ${this.toolEpoch}`)
  }

  clearAgentCache(employeeId?: string): void {
    // 运行中的 agent 跳过：插件/工具热更新时保留正在生成的任务（不打断流式输出），
    // 其 toolEpoch 已失效，本轮结束后下次访问自动重建（见 getOrCreateAgent）
    if (employeeId) {
      for (const [key, entry] of this.agentEntries.entries()) {
        if (key.startsWith(`${employeeId}:`)) this.purgeEntry(key, entry)
      }
    } else {
      for (const [key, entry] of this.agentEntries.entries()) this.purgeEntry(key, entry)
    }
  }

  /** 会话删除时定向释放其 agent（IPC 与插件删除通道共用，避免缓存随会话数增长） */
  clearAgentCacheForConversations(conversationIds: string[]): void {
    if (conversationIds.length === 0) return
    const ids = new Set(conversationIds)
    for (const [key, entry] of this.agentEntries.entries()) {
      if (!entry.conversationId || !ids.has(entry.conversationId)) continue
      this.purgeEntry(key, entry)
    }
  }

  private purgeEntry(key: string, entry: CachedAgentEntry): void {
    if (entry.agent.isRunning()) return
    // 释放该 agent 持有的 MCP client 引用，避免连接泄漏
    if (entry.mcpRelease) {
      entry.mcpRelease().catch(() => { /* ignore */ })
    }
    this.agentEntries.delete(key)
  }

  /** 周期回收：空闲 agent 释放，并把缓存条目数压到上限内（运行中的始终保留） */
  private sweepIdleAgents(): void {
    const now = Date.now()
    for (const [key, entry] of this.agentEntries.entries()) {
      if (entry.agent.isRunning()) continue
      if (now - entry.lastUsedAt < AGENT_IDLE_TTL_MS) continue
      this.purgeEntry(key, entry)
    }
    this.trimAgentCache()
  }

  private trimAgentCache(): void {
    if (this.agentEntries.size <= AGENT_CACHE_MAX) return
    const idle = [...this.agentEntries.entries()]
      .filter(([, entry]) => !entry.agent.isRunning())
      .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt)
    for (const [key, entry] of idle) {
      if (this.agentEntries.size <= AGENT_CACHE_MAX) break
      this.purgeEntry(key, entry)
    }
  }

  private expandFrontendMessages(
    messages: EmployeeChatStreamParams['messages']
  ): Message[] {
    const result: Message[] = []
    for (const m of messages) {
      if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
        // 仅保留已执行完毕的 tool_call（isComplete !== false）；
        // 被中断的（isComplete=false，参数未输出完或未收到 onToolResult）会缺少 arguments
        // 或无对应 tool response，发给 LLM 会报错，需过滤掉
        const validToolCalls = m.toolCalls.filter(tc => tc.id && tc.name && tc.isComplete !== false)
        const assistantMsg: Message = {
          role: 'assistant',
          content: m.content,
          images: m.images,
          reasoning_content: m.reasoning_content,
          toolCalls: validToolCalls.length > 0
            ? validToolCalls.map(tc => ({
                id: tc.id,
                type: 'function' as const,
                function: {
                  name: tc.name,
                  arguments: typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args ?? {}),
                },
              }))
            : undefined,
        }
        result.push(assistantMsg)

        for (const tc of validToolCalls) {
          // 工具执行成功但无返回值时，result 可能为 undefined/null/空字符串；
          // OpenAI 协议要求 tool result content 非空，补一个占位文本
          // 优先使用 resultRaw（后端下发的 LLM 原文），保证与上一轮真实 transcript 字节一致；
          // 对象按 2 空格缩进序列化，与 formatToolMessageContent 的成功分支保持一致
          const toolContent = tc.resultRaw !== undefined
            ? tc.resultRaw
            : tc.result === undefined || tc.result === null
              ? ''
              : (typeof tc.result === 'string' ? tc.result : JSON.stringify(tc.result, null, 2))
          result.push({
            role: 'tool',
            toolCallId: tc.id,
            content: toolContent || '工具执行完成，无返回值',
            isError: tc.isError === true,
            images: tc.images,
          })
        }
      } else {
        result.push({
          role: m.role as Message['role'],
          content: m.content,
          images: m.images,
          reasoning_content: m.reasoning_content,
          toolCallId: m.toolCallId,
        })
      }
    }
    return result
  }

}

export default EmployeeAgentService
