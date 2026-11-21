/** 日志接口（宿主 logger 的插件作用域封装，自动带插件 id 前缀） */
export interface PluginLogger {
  info(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
  error(message: string, ...args: unknown[]): void
}

import type { PluginToolDefinition } from './tool'

export interface PluginNotificationPayload {
  title: string
  body: string
  /** 通知点击目标（如 'calendar' / 'event' / 'todo' / 'automation'），宿主据此聚焦主窗口并回传 clickId */
  clickTarget?: string
  /** 通知点击时回传给插件渲染端的 id（插件自行决定跳转行为） */
  clickId?: string
  /** 静默：不弹系统通知，仅写日志 */
  silent?: boolean
  /** 渲染端可用 t() 本地化的文案键与参数（可选用） */
  i18nKey?: string
  /** 标题的本地化文案键（title 作为系统通知兜底文案） */
  i18nTitleKey?: string
  i18nParams?: Record<string, string | number>
}

/** 插件文案本地化（主进程侧）：按当前应用语言解析插件 locale 目录中的文案 */
export interface PluginI18nService {
  /**
   * 取插件 locale（plugin.manifest.locale，默认 locale/）中 key 对应的文案。
   * 查找顺序：当前语言 → zh-CN → 返回 key 本身；{{name}} 占位符由 params 替换。
   */
  t(key: string, params?: Record<string, string | number>): string
}

export interface PluginNotificationService {
  /** 返回是否实际发出（行为与内核 NotificationService 一致：主窗口失焦弹系统通知，激活时推渲染端 antd notification） */
  notify(payload: PluginNotificationPayload): boolean
}

/**
 * 插件私有密钥（需 capabilities.secrets 授权）。
 * 宿主经 safeStorage 加密存放，密钥按插件 id 隔离，渲染端与日志均不可见。
 */
export interface PluginSecretsService {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}

// ====== 数据访问层（services.data） ======

/** 数据访问实体（与 manifest.ts 的 PluginDataEntity 一致） */
export type PluginDataEntity =
  | 'conversations'
  | 'employees'
  | 'llmProviders'
  | 'memories'
  | 'settings'
  | 'messages'

/** 数据写操作类型 */
export type PluginDataOp = 'create' | 'update' | 'delete' | 'append' | 'upsert' | 'ensure-oneavatar'

/** 数据查询参数 */
export interface PluginDataQueryParams {
  filter?: Record<string, unknown>
  sort?: string
  limit?: number
  offset?: number
}

/**
 * 通用数据访问服务（需 capabilities.data 授权）。
 * - query：只读查询，entity 必须在 capabilities.data.entities 白名单内
 * - mutate：写操作，entity + access=write 才允许
 * 新增数据实体无需扩接口，宿主注册实体描述即可。
 */
export interface PluginDataService {
  query<T = unknown>(entity: PluginDataEntity, params?: PluginDataQueryParams): Promise<T[]>
  mutate<T = unknown>(entity: PluginDataEntity, op: PluginDataOp, payload: Record<string, unknown>): Promise<T>
}

// ====== 宿主能力层（services.execute） ======

/** 统一执行入口类型（与 manifest.ts 的 PluginExecuteKind 一致） */
export type PluginExecuteKind =
  | 'agent-task'
  | 'agent-chat'
  | 'llm-chat'
  | 'llm-stream'

/** 统一执行请求 */
export interface PluginExecuteRequest {
  kind: PluginExecuteKind
  employeeId?: string
  providerId?: string
  modelId?: string
  prompt?: string
  messages?: Array<{ role: string; content: string; images?: string[] }>
  system?: string
  history?: string[]
  conversationId?: string
  temperature?: number
  maxTokens?: number
  useSkills?: boolean
  enableThinking?: boolean
  minimalMode?: boolean
  highPermission?: boolean
  /** 通用模式（agent-chat 不传 employeeId 时）：自定义工具集 */
  tools?: PluginToolDefinition[]
  /** 通用模式（agent-chat 不传 employeeId 时）：注入宿主内置 shell/文件工具并分配任务工作区 */
  enableBuiltinTools?: boolean
  /** 通用模式：指定任务工作区目录（分配内置文件工具沙箱根目录）；缺省时宿主按会话自动创建 */
  workspacePath?: string
}

/** 统一执行回调 */
export interface PluginExecuteCallbacks {
  onChunk?: (text: string) => void
  onThought?: (thought: string) => void
  onToolCall?: (toolCall: { id?: string; name?: string; arguments?: string; iteration?: number }) => void
  /** 工具调用参数流式增量（arguments 为 JSON 字符串增量片段） */
  onToolCallDelta?: (delta: { index: number; id?: string; name?: string; arguments: string }) => void
  /** 工具执行结果；resultRaw 为发给 LLM 的原文，isError 表示工具调用本身失败 */
  onToolResult?: (toolResult: { name: string; result: any; rawResult?: any; resultRaw?: string; generatedFiles?: any; success?: boolean; isError?: boolean }) => void
  /** 工具执行中间进度（仅UI展示，不进入LLM上下文） */
  onToolProgress?: (progress: { toolCallId: string; name: string; progress: any }) => void
  onDone?: (metadata?: unknown) => void
  onError?: (error: string) => void
}

/**
 * 统一执行服务（需 capabilities.execute 授权）。
 * 用 kind 区分执行形态，插件无需理解底层是 agent 还是 llm。
 */
export interface PluginExecuteService {
  execute<T = unknown>(
    request: PluginExecuteRequest,
    callbacks?: PluginExecuteCallbacks,
    signal?: AbortSignal
  ): Promise<T>
}

// ====== 系统集成层（services.events） ======

/**
 * 事件总线服务（需 capabilities.events 授权）。
 * - subscribe：订阅事件（白名单），返回取消订阅函数
 * - publish：发布事件（需 publish 能力），事件名强制 plugin:<id>: 前缀
 * 插件间可协作：A 插件发布，B 插件订阅响应。
 */
export interface PluginEventService {
  subscribe(event: string, callback: (payload: unknown) => void): () => void
  publish(event: string, payload?: unknown): void
}

// ====== 系统集成层（services.scheduler / windows / native） ======

export interface PluginSchedulerService {
  /** 固定间隔任务，返回 jobId */
  every(intervalMs: number, fn: () => void | Promise<void>): string
  /** cron 表达式任务（5 段式） */
  cron(expression: string, fn: () => void | Promise<void>): string
  cancel(jobId: string): void
}

export interface PluginWindowOptions {
  width: number
  height: number
  title?: string
  /** 置顶悬浮窗（如语音字幕） */
  alwaysOnTop?: boolean
  frame?: boolean
  /** 透明窗口（悬浮字幕等场景） */
  transparent?: boolean
  /** 不显示在任务栏 */
  skipTaskbar?: boolean
  /** 不可聚焦（悬浮字幕） */
  focusable?: boolean
  /** 无阴影 */
  hasShadow?: boolean
  resizable?: boolean
  /** 初始位置（默认居中） */
  x?: number
  y?: number
  /** 窗口内容：插件目录下相对路径的 HTML；与 url 二选一 */
  contentPath?: string
  /** 加载远程 URL（如 OAuth 登录页）；与 contentPath 二选一 */
  url?: string
  /** 窗口加载完成后发送给渲染端的事件（渲染端经插件桥 onEvent 接收） */
  readyEvent?: string
}

export interface PluginWindowHandle {
  id: string
  close(): void
  /** 向窗口渲染端发送消息（渲染端经插件桥 onEvent 接收） */
  send(event: string, payload?: unknown): void
  onClosed(callback: () => void): void
  /** 窗口尺寸（宽高像素） */
  setSize(width: number, height: number): void
  /** 窗口显示状态 */
  show(): void
  hide(): void
  isVisible(): boolean
}

/**
 * 插件窗口创建（需 windows 能力；应用退出/插件禁用时由宿主统一回收）。
 * 创建后的窗口自动纳入宿主广播目标：ctx.ipc.broadcast 会同时推送到该窗口渲染端。
 */
export interface PluginWindowService {
  create(options: PluginWindowOptions): PluginWindowHandle
}

/**
 * 宿主原生模块租借（需 native 能力；插件禁止自带 .node 文件）。
 * 可租借的模块为宿主「原生依赖白名单」中的固定集合（见 host-native-dependencies.json，
 * 运行时也可经 ctx.services.host.listNativeModules() 查询）；不在白名单中的模块借用会被拒绝。
 */
export interface PluginNativeService {
  /** 租借模块实例（如 'better-sqlite3'），须在宿主原生白名单内；ABI 与宿主一致 */
  borrow(name: string): unknown
  /** 模块解析路径（供插件 Worker 线程 require），须在宿主原生白名单内 */
  modulePath(name: string): string
}

/** 宿主路径服务（无需权限，随 services 始终注入） */
export interface PluginHostPathsService {
  /** 用户可配置的数据目录（默认 文档/WorkAvatar；用户可在设置中改盘） */
  getDataDir(): string
  /** 宿主可租借的原生模块白名单（name → semver 范围），供插件运行时感知宿主能力 */
  listNativeModules(): Record<string, string>
}

// ====== KMS 数据访问层（services.kms，需 capabilities.kms 授权） ======

/** KMS 数据查询服务：只读查询资料库，不触发索引/晋升等副作用 */
export interface PluginKmsService {
  /**
   * 检索资料库（关键字混合检索）
   * @returns SearchResult[]：{ file_id, file_name, file_path, text, match_type, score?, modified_time }
   */
  search<T = unknown>(
    query: string,
    options?: { limit?: number; collectionIds?: string[]; fileExtensions?: string[] }
  ): Promise<T[]>
  /** 列出资料库合集 */
  listCollections(): Promise<Array<{ id: string; name: string; description: string; file_count: number }>>
  /**
   * 读取文件内容（文本抽取）
   * @param options.paragraphId 指定段落；options.maxChars 截断长度
   */
  getContent<T = unknown>(fileId: string, options?: { paragraphId?: string; maxChars?: number }): Promise<T>
}

// ====== 插件协作层（services.shared / bus，需 capabilities.collaboration 授权） ======

/** 跨插件共享 KV：写仅限本插件命名空间；读本插件 + 受权读其他插件 */
export interface PluginSharedStore {
  /** 写入本插件命名空间下的 key（host 自动加 pluginId 前缀），同 key 覆盖 */
  set(key: string, value: unknown): Promise<void>
  /** 读取本插件命名空间下的 key */
  get<T = unknown>(key: string, defaultValue?: T): Promise<T | undefined>
  /** 读取指定插件的共享数据（需 collaboration.shared.read 能力） */
  getFrom<T = unknown>(pluginId: string, key: string, defaultValue?: T): Promise<T | undefined>
  /** 删除本插件命名空间下的 key */
  delete(key: string): Promise<void>
  /** 列出本插件命名空间所有 key */
  keys(): Promise<string[]>
  /** 列出所有插件命名空间的 key（需 collaboration.shared.read 能力） */
  keysAll(): Promise<string[]>
}

/** 跨插件 RPC：方法名统一为 '目标插件id:方法名'，host 路由到目标插件注册的 responder */
export interface PluginBusService {
  /** 注册可被其他插件调用的方法（host 自动加本插件 id 前缀），返回取消注册函数 */
  respond(method: string, handler: (payload: unknown) => unknown | Promise<unknown>): () => void
  /**
   * 调用目标插件方法（需 collaboration.call 白名单包含 '目标插件id:方法名'）。
   * 目标未注册该方法返回 rejected promise。
   */
  call<T = unknown>(targetMethod: string, payload?: unknown): Promise<T>
}

// ====== 模板任务运行（services.workflow，需 capabilities.workflow） ======

/** 节点类型 */
export type PluginWorkflowNodeType =
  | 'input' | 'agent' | 'review' | 'condition' | 'loop' | 'parallel' | 'human' | 'tool' | 'end'

export type PluginWorkflowRunStatus = 'pending' | 'running' | 'completed' | 'failed' | 'aborted'
export type PluginWorkflowNodeStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped'

/** 模板内联的临时数字员工（不落员工库，仅本次运行生效） */
export interface PluginWorkflowEphemeralRole {
  key: string
  name: string
  systemPrompt: string
  /** 宿主内置工具 id 列表 */
  tools?: string[]
  /** 技能 id 列表 */
  skills?: string[]
}

/**
 * review 节点判定规则（模板业务语义持有在插件侧，内核只做通用解析与出边路由）
 */
export interface PluginWorkflowVerdictRules {
  /** 附加在节点指令末尾的结构化结论契约文案（如 FINAL_VERDICT 标记约定） */
  contractSuffix?: string
  /** 结论标记正则源（捕获组 1 为标记结论，小写后与出边 when 匹配，'pass'/'fail' 参与路由） */
  markedPattern?: string
  /** 无标记命中时的兜底否定词（任一命中 → fail，否则取 defaultVerdict） */
  failKeywords?: string[]
  /** 解析不出结论时的默认判定 */
  defaultVerdict?: 'pass' | 'fail'
}

/** condition 节点表达式判定：插值结果命中 passKeywords（不区分大小写）为 pass，否则 fail */
export interface PluginWorkflowConditionRules {
  passKeywords?: string[]
}

export interface PluginWorkflowNodeSpec {
  id: string
  type: PluginWorkflowNodeType
  label: string
  /** 正式数字员工 id；与 ephemeralRole 二选一 */
  employeeId?: string
  ephemeralRole?: PluginWorkflowEphemeralRole
  /** 指令模板，支持 {{var}} / {{nodeId}} 变量插值 */
  instruction?: string
  providerId?: string
  modelId?: string
  /** loop 节点：最大回环轮次（达到上限后忽略回边，流程继续向下） */
  maxRounds?: number
  /** loop 节点：循环体起点节点 id */
  loopTargetId?: string
  /** review 节点判定规则 */
  review?: PluginWorkflowVerdictRules
  /** condition 节点判定规则 */
  condition?: PluginWorkflowConditionRules
}

export interface PluginWorkflowEdgeSpec {
  from: string
  to: string
  /** 条件分支标签：'pass' / 'fail' / 自定义 */
  when?: string
}

export interface PluginWorkflowGraphSpec {
  nodes: PluginWorkflowNodeSpec[]
  edges: PluginWorkflowEdgeSpec[]
  /** 入口节点 id；缺省取第一个无入边节点 */
  entryNodeId?: string
}

export interface PluginWorkflowRunParams {
  templateId?: string
  templateName?: string
  graph: PluginWorkflowGraphSpec
  /** 运行入参：变量名 → 文本或文件绝对路径 */
  variables?: Record<string, string>
  providerId?: string
  modelId?: string
  conversationId?: string
}

export interface PluginWorkflowArtifact {
  nodeId: string
  name: string
  path: string
  kind: 'file' | 'text'
}

/** Token 用量（与宿主 AgentRunTokenUsage 同构） */
export interface PluginWorkflowTokenUsage {
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
  cachedTokens?: number
}

/** 节点执行过程中的单条结构化事件（LLM 对话/工具调用 transcript） */
export type PluginWorkflowNodeEventType = 'prompt' | 'thinking' | 'text' | 'tool' | 'error'

export interface PluginWorkflowNodeEvent {
  type: PluginWorkflowNodeEventType
  /**
   * 事件在节点 events 数组中的稳定下标：
   * node:event 增量事件按此下标整体替换对应事件（流式文本/思考均为整槽位更新）。
   */
  index: number
  /** 所属循环轮次（loop 回流导致节点重复执行时区分各轮，首轮为 1） */
  round?: number
  /** prompt/thinking/text 的文本内容（已按上限截断） */
  text?: string
  /** tool：工具名 */
  name?: string
  /** tool：入参（JSON 字符串，已截断） */
  input?: string
  /** tool：输出文本（已截断） */
  output?: string
  /** tool：调用状态 */
  status?: 'running' | 'success' | 'failed'
  error?: string
  /** 毫秒时间戳（事件级耗时精度，区别于节点级 Unix 秒） */
  startedAt?: number
  endedAt?: number
}

export interface PluginWorkflowNodeRun {
  nodeId: string
  label: string
  type: PluginWorkflowNodeType
  status: PluginWorkflowNodeStatus
  /** 执行者展示名（数字员工 / 临时角色），供运行过程 UI 展示 */
  executor?: string
  round?: number
  verdict?: string
  output?: string
  error?: string
  /** 智能体节点对应的子会话 id（普通任务页可查的同构会话） */
  conversationId?: string
  /** 智能体节点对应的子运行 id（SubAgentRuntime runId） */
  childRunId?: string
  /** 本节点 LLM token 用量 */
  tokenUsage?: PluginWorkflowTokenUsage
  /** 执行过程 transcript：任务指令 / 思考 / 正文 / 工具调用 / 错误，按时间顺序 */
  events?: PluginWorkflowNodeEvent[]
  startedAt?: number
  endedAt?: number
}

export interface PluginWorkflowRun {
  runId: string
  templateId?: string
  templateName?: string
  conversationId?: string
  employeeId?: string
  status: PluginWorkflowRunStatus
  nodes: PluginWorkflowNodeRun[]
  artifacts: PluginWorkflowArtifact[]
  /** 本次运行的实际入参（变量名 → 值） */
  variables?: Record<string, string>
  error?: string
  startedAt?: number
  endedAt?: number
}

/** node:event 的载荷：按下标整体替换节点 events 中的对应事件 */
export interface PluginWorkflowNodeEventPayload {
  event: PluginWorkflowNodeEvent
}

export interface PluginWorkflowRunEvent {
  runId: string
  eventType: 'run:start' | 'node:start' | 'node:event' | 'node:end' | 'artifact' | 'run:end'
  nodeId?: string
  conversationId?: string
  data?: unknown
}

/** 删除运行记录的结果：ok=false 表示被拒绝（如运行中）；工作区非空时回传目录信息供渲染端询问是否一并删除 */
export interface PluginWorkflowDeleteRunResult {
  ok: boolean
  /** 运行工作区目录（仅当目录非空时回传） */
  taskDir?: string
  /** 工作区目录是否非空（为空时内核已直接清理） */
  taskDirNonEmpty?: boolean
}

/** 模板任务运行服务（需 capabilities.workflow 授权） */
export interface PluginWorkflowService {
  /** 启动一次模板任务运行，立即返回运行对象（含 runId，后台执行） */
  run(params: PluginWorkflowRunParams): Promise<PluginWorkflowRun>
  /** 查询运行详情 */
  getRun(runId: string): Promise<PluginWorkflowRun | null>
  /** 列出运行记录 */
  listRuns(filter?: { conversationId?: string; templateId?: string; limit?: number }): Promise<PluginWorkflowRun[]>
  /** 中止运行（级联中止其子会话） */
  abortRun(runId: string): Promise<boolean>
  /**
   * 删除运行记录（运行中的记录拒绝删除）。
   * 同时删除运行会话（级联其节点子会话），工作区目录非空时回传 taskDir 供渲染端二次确认。
   */
  deleteRun(runId: string): Promise<PluginWorkflowDeleteRunResult>
  /** 删除运行工作区目录（移至回收站）；仅允许删除数据目录 employees/ 下的路径 */
  deleteRunWorkspace(path: string): Promise<boolean>
  /**
   * 订阅运行事件。
   * 不传 runId 时订阅全部运行（插件自行按 event.runId 过滤）。
   * 返回取消订阅函数。
   */
  onRunEvent(runId: string | undefined, callback: (event: PluginWorkflowRunEvent) => void): () => void
}

/**
 * 宿主注入的共享服务聚合。
 * 未在 manifest capabilities 中声明的服务为 undefined（访问即报错便于发现）。
 */
export interface PluginServices {
  logger: PluginLogger
  /** 宿主路径（始终可用，无能力要求） */
  host: PluginHostPathsService
  /** 插件文案本地化（始终可用，无能力要求） */
  i18n: PluginI18nService
  /** 通用数据访问（需 capabilities.data 授权） */
  data?: PluginDataService
  /** KMS 数据查询（需 capabilities.kms 授权） */
  kms?: PluginKmsService
  /** 统一执行入口（需 capabilities.execute 授权） */
  execute?: PluginExecuteService
  /** 模板任务运行（需 capabilities.workflow 授权） */
  workflow?: PluginWorkflowService
  /** 事件总线（需 capabilities.events 授权） */
  events?: PluginEventService
  /** 插件协作：共享 KV + 跨插件 RPC（需 capabilities.collaboration 授权） */
  shared?: PluginSharedStore
  bus?: PluginBusService
  notification?: PluginNotificationService
  /** 插件私有密钥（需 capabilities.secrets 授权） */
  secrets?: PluginSecretsService
  scheduler?: PluginSchedulerService
  windows?: PluginWindowService
  native?: PluginNativeService
}
