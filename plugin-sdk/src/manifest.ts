/**
 * 插件清单（manifest.json）类型定义（v2 协议）。
 * manifest 是宿主对插件的唯一信任入口：加载前先做 schema + engine 校验。
 * v2 用 capabilities（能力域授权）取代 v1 的 permissions（布尔开关）。
 */

/** 数据访问实体（services.data.query/mutate 可访问的宿主数据） */
export type PluginDataEntity =
  | 'conversations' // 对话
  | 'employees' // 数字员工
  | 'llmProviders' // 模型供应商
  | 'memories' // 员工记忆
  | 'settings' // 宿主设置（仅只读）
  | 'messages' // 对话消息（仅只读，filter.conversationId 获取某对话全部消息）

/** 数据访问权限：read 只读 / write 读写 */
export type PluginDataAccess = 'read' | 'write'

/** 统一执行入口类型（services.execute 的 kind） */
export type PluginExecuteKind =
  | 'agent-task' // 委派数字员工执行任务
  | 'agent-chat' // 底层对话流式执行
  | 'llm-chat' // 受控 LLM 单次调用
  | 'llm-stream' // 受控 LLM 流式调用

/** 系统能力特性（capabilities.system.features） */
export type PluginSystemFeature =
  | 'notification' // 系统通知
  | 'scheduler' // 后台定时任务
  | 'windows' // 创建插件窗口
  | 'native' // 租借宿主原生模块
  | 'globalShortcuts' // 全局快捷键
  | 'agentMiddleware' // 注册数字员工工具调用中间件（执行路径拦截）

/** KMS 数据查询类型（services.kms.query 白名单） */
export type PluginKmsQueryType = 'search' | 'content' | 'collections'

/** 内嵌网页视图的站点白名单条目（capabilities.webview.origins） */
export type PluginWebviewOrigin = string

/** UI 注入点（capabilities.ui.views） */
export type PluginViewPoint =
  | 'chat.toolbar' // 对话输入框工具栏
  | 'chat.quick' // 对话输入框上方快捷建议区（chips）
  | 'chat.header' // 任务对话页头部操作区
  | 'message.menu' // 对话消息操作菜单（Popover 菜单项）
  | 'message.bubble' // 对话消息气泡内操作区（与复制/删除同排）
  | 'sidebar.footer' // 底部导航栏底部
  | 'settings.tab' // 设置页 Tab

/** 能力域声明（manifest.capabilities 数组元素） */
export type PluginCapability =
  | { domain: 'data'; entities: PluginDataEntity[]; access: PluginDataAccess }
  | { domain: 'execute'; kinds: PluginExecuteKind[] }
  | { domain: 'kms'; query: PluginKmsQueryType[] }
  | {
      /**
       * 模板任务运行（services.workflow）：驱动宿主内置的流程编排引擎，
       * 用于模板任务（Workflow）插件按流程图逐节点执行数字员工/临时角色。
       */
      domain: 'workflow'
    }
  | { domain: 'events'; subscribe?: string[]; publish?: boolean }
  /**
   * 插件私有密钥读写（services.secrets）：宿主用 safeStorage 加密后存 settings，
   * 密钥按插件 id 隔离，禁止明文落库。
   */
  | { domain: 'secrets' }
  | { domain: 'ui'; views: PluginViewPoint[] }
  | { domain: 'system'; features: PluginSystemFeature[] }
  | {
      /**
       * 内嵌网页视图：允许插件在主窗口内用 `<webview>` 内嵌第三方网页。
       * 宿主据此收口 `will-attach-webview`：src 必须命中 origins 白名单（仅 https），
       * 且强制剥离 preload、禁止 nodeIntegration、开启 contextIsolation/sandbox。
       */
      domain: 'webview'
      /**
       * 允许嵌入的站点白名单。每项为主机名精确匹配（`chat.deepseek.com`）
       * 或 `*.` 前缀通配（`*.doubao.com` 命中该域及其任意子域）。协议恒为 https。
       */
      origins: PluginWebviewOrigin[]
      /**
       * 允许插件在运行时追加用户自定义站点域名（经 `ctx.webview.allowOrigins` 注册，
       * 仅精确主机名、恒 https）。声明为 true 后，插件才可把用户输入的网址交给宿主放行。
       * 未声明时运行时注册调用会被拒绝。
       */
      allowUserOrigins?: boolean
    }
  | {
      // 插件协作：共享 KV + 跨插件 RPC
      domain: 'collaboration'
      /** 共享数据：write 写本插件命名空间；read 可选读取所有插件命名空间 */
      shared?: { read?: boolean; write: boolean }
      /** 允许调用的目标插件方法白名单（形如 '目标插件id:方法名'），空则不授予调用能力 */
      call?: string[]
    }

/** 宿主设置页可渲染的设置项类型（无界面插件借此暴露可配置参数） */
export type PluginSettingType = 'string' | 'textarea' | 'number' | 'boolean' | 'select'

export interface PluginSettingOption {
  value: string
  /** 展示文案或插件 locale 中的 i18n key */
  label: string
}

/**
 * 插件设置项声明：宿主在「设置 → 插件」按此渲染表单，值存内核 settings 表，
 * 插件经 `ctx.settings.get/getAll` 读取，并在 `onSettingsChanged` 或 `ctx.settings.onChanged` 中应用。
 */
export interface PluginSettingField {
  /** 设置键：/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/ */
  key: string
  type: PluginSettingType
  /** 展示文案或插件 locale 中的 i18n key */
  label: string
  /** 说明文案或 i18n key */
  description?: string
  placeholder?: string
  /** 默认值（缺省时按类型取空值：boolean=false、select=首项、其余为空） */
  default?: string | number | boolean
  /** 保存时校验非空（仅 string/textarea/select 生效） */
  required?: boolean
  /** number 类型取值范围与步长 */
  min?: number
  max?: number
  step?: number
  /** select 类型的可选项（value 必须是字符串） */
  options?: PluginSettingOption[]
}

export interface PluginNavContribution {
  /** 导航标签文案或 i18n key（由插件 locale 提供） */
  label: string
  /** SVG 图标字符串（16x16 单色，宿主侧渲染） */
  icon?: string
  /** 排序权重，默认 100（内核任务/员工在前、设置固定在尾） */
  order?: number
  /** 是否允许分离为独立窗口，默认 false */
  detachable?: boolean
}

/**
 * 插件声明的内置数字员工（manifest.employees 元素）。
 * 插件激活成功后注册进员工库「插件」分组，只读展示，用户可另存副本。
 */
export interface PluginManifestEmployee {
  /** 插件内唯一 key：/^[a-z][a-z0-9-]{1,63}$/，宿主自动拼接为 plugin:<插件id>:<key> */
  key: string
  /** 员工名称 */
  name: string
  /** 简短描述（复用员工描述规则） */
  description?: string
  /** 系统提示词 / 角色规则（复用员工 rules 的权威语义） */
  systemPrompt: string
  /** 默认启用的工具 id 列表（含本插件注册的 agent 工具与宿主内置工具），缺省按宿主默认模式 */
  defaultTools?: string[]
  avatarType?: string
}

/**
 * vendor 目录声明（构建期指令，宿主运行时不读取）。
 * 用于把自带 code-split chunk / Web Worker / 二进制资源、无法单文件 bundle 的
 * 第三方产物原样拷入插件目录（如 `vendor/xxx`），构建脚本 `--zip` 时一并打包。
 */
export interface PluginVendorEntry {
  /** 源目录（相对插件根目录，通常指向 node_modules 内的包产物） */
  from: string
  /** 目标目录（相对插件根目录） */
  to: string
  /** 可选后处理脚本（相对插件根目录），默认导出 (destDir: string) => void，用于改写产物 */
  patch?: string
}

export interface PluginManifest {
  /** 唯一 id：/^[a-z][a-z0-9-]{1,63}$/，不可用保留字 settings/tasks/employees */
  id: string
  name: string
  /** semver */
  version: string
  /** 宿主协议兼容范围（semver range），不满足则拒绝加载并提示 */
  engine: string
  description?: string
  author?: string
  /** 主进程入口（相对插件根目录，cjs），须导出 activate */
  main: string
  /** 渲染端入口（ESM），纯后台插件可省略 */
  renderer?: string
  /** locale 目录（相对根目录），含 zh-CN.json / en-US.json */
  locale?: string
  /** 允许注册的 IPC 通道名列表（通配 '*'）；宿主强制 plugin:<id>: 前缀并做范围校验 */
  ipc?: string[]
  /** 能力域授权声明（v2，取代 v1 的 permissions 布尔开关） */
  capabilities?: PluginCapability[]
  /**
   * 插件依赖（pluginId → semver range）。宿主激活前校验：
   * 依赖必须已安装、已启用、版本满足，并按拓扑顺序先激活依赖方。
   */
  dependencies?: Record<string, string>
  /** 内置数字员工声明（激活成功后注册进员工库「插件」分组，用户可另存副本） */
  employees?: PluginManifestEmployee[]
  /** 宿主设置页渲染的插件参数表单（无界面插件的主要配置入口） */
  settings?: PluginSettingField[]
  /**
   * vendor 目录声明（**构建期**指令，宿主运行时不读取）：
   * 把无法单文件 bundle 的第三方产物（code-split chunk / Web Worker / 二进制资源）
   * 原样拷入插件目录，随 `.wap` 一并分发。
   */
  vendor?: PluginVendorEntry[]
  nav?: PluginNavContribution
}
