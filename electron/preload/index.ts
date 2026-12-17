import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { IPC_CHANNELS } from '../shared/ipc-channels'
import type { SecretaryCharacterId, SecretaryDockEdge, SecretaryNotifyDismissPayload, SecretaryNotifyPayload } from '../shared/channels/secretary'
import type {
  WorkspaceOpenInExplorerParams,
  WorkspaceListFilesParams,
  WorkspaceListFilesResult,
  TerminalExecParams,
  TerminalExecResult,
  TerminalEvent,
  EmployeeListParams,
  EmployeeCreateParams,
  EmployeeUpdateParams,
  EmployeeDeleteParams,
  EmployeeDuplicateParams,
  EmployeeSetEnabledParams,
  EmployeeSetMemoryEnabledParams,
  ConversationListParams,
  ConversationListWithEmployeeParams,
  ConversationCreateParams,
  ConversationSearchParams,
  AttachmentSaveResult,
  AttachmentCopyImageResult,
  AppShowOpenDialogParams,
  AppShowSaveDialogParams,
  StorageCategoryKey,
  LLMProviderCreateParams,
  LLMProviderUpdateParams,
  LLMTestConnectionParams,
  LLMChatParams,
  EmployeeChatStreamParams,
  SettingsGetParams,
  SettingsSetParams,
  EmployeeProfileAnalyzeParams,
  EmployeeProfileRefineParams,
  EmployeeGenerateDescriptionParams,
  ToolAssignParams,
  ToolCategoryAssignParams,
  ToolCategoryInfo,
  EmployeeExportConfigParams,
  EmployeeImportConfigParams,
  EmployeeExportPackageParams,
  EmployeeImportPackageParams,
  EmployeeMemoryListParams,
  EmployeeMemoryCreateParams,
  EmployeeMemoryUpdateParams,
  EmployeeMemorySearchParams,
  EmployeeMemoryExtractParams,
  EmployeeMemoryConsolidateParams,
  EmployeeMemoryStatsParams,
  EmployeeMemoryExtractConversationParams,
  MemoryEntityListParams,
  MemoryEntityGetParams,
  MemoryEntityCreateParams,
  MemoryEntityUpdateParams,
  MemoryEntityMergeParams,
  MemoryProjectBriefParams,
  MemoryProfileGetParams,
  MemoryProfileRefreshParams,
  MemoryProfileUpdateParams,
  MemoryCardListParams,
  MemoryCardGenerateParams,
  MemoryCardDeleteParams,
  MemoryCardsBackfillParams,
  MemoryWorkLogParams,
  MemoryWorkLogDeleteParams,
  MemoryWorkLogListParams,
  KMSAddDirParams,
  KMSUpdateDirParams,
  KMSAddSearchDirParams,
  KMSUpdateSearchDirParams,
  KMSTestEverythingParams,
  KMSSearchParams,
  KMSGetFileContentParams,
  KMSMCPSetConfigParams,
  KMSGetFileSummariesParams,
  KMSSetSettingsParams,
  KMSRecordSearchHistoryParams,
  KMSGetSearchHistoryParams,
  KMSCreateCollectionParams,
  KMSUpdateCollectionParams,
  KMSAddFileToCollectionParams,
  KMSAddFilesToCollectionParams,
  KMSRemoveFileFromCollectionParams,
  KMSSetCollectionSummaryParams,
  KMSSearchFilesParams,
  KMSGetKnowledgeCardsParams,
  KMSUpdateKnowledgeCardParams,
  KMSSearchKnowledgeCardsParams,
  KMSMCPToolCategoryInfo,
  KMSMCPExposedTool,
  RuntimeEnvInstallParams,
  RuntimeEnvInstallProgress,
  McpSaveParams,
  McpTestParams,
  NotifyPayload,
  PluginInfo,
  PluginRendererInfo,
  PluginChangedPayload,
  PluginEventPayload,
  PluginImportResult,
  PluginMessageActionInfo,
  PluginSettingsInfo,
  ShellBgKillResult,
  ShellBgTaskItem,
  SubAgentProfile,
  SubAgentProfileResult,
  SearchApiStatus,
  SearchApiSetKeyParams,
  SearchApiProviderId,
} from '../shared/ipc-channels'

const electronAPI = {
  workspace: {
    openInExplorer: (params: WorkspaceOpenInExplorerParams) => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_OPEN_IN_EXPLORER, params),
    deleteTaskDir: (path: string) => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_DELETE_TASK_DIR, path),
    listFiles: (params: WorkspaceListFilesParams) =>
      ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_LIST_FILES, params) as Promise<WorkspaceListFilesResult>,
  },

  // 任务侧边栏终端：命令级执行（非 PTY），cwd 由主进程延续
  terminal: {
    exec: (params: TerminalExecParams) =>
      ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_EXEC, params) as Promise<TerminalExecResult>,
    stop: (terminalId: string) => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_STOP, { terminalId }),
    onEvent: (callback: (event: TerminalEvent) => void) => {
      const handler = (_event: any, payload: TerminalEvent) => callback(payload)
      ipcRenderer.on(IPC_CHANNELS.TERMINAL_EVENT, handler)
      return () => { ipcRenderer.removeListener(IPC_CHANNELS.TERMINAL_EVENT, handler) }
    },
  },

  employee: {
    list: (params?: EmployeeListParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_LIST, params),
    get: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_GET, id),
    create: (params: EmployeeCreateParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_CREATE, params),
    update: (params: EmployeeUpdateParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_UPDATE, params),
    delete: (params: EmployeeDeleteParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_DELETE, params),
    duplicate: (params: EmployeeDuplicateParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_DUPLICATE, params),
    setEnabled: (params: EmployeeSetEnabledParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_SET_ENABLED, params),
    setMemoryEnabled: (params: EmployeeSetMemoryEnabledParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_SET_MEMORY_ENABLED, params),
    onChanged: (callback: (data: { ts: number }) => void) => {
      const handler = (_event: any, data: { ts: number }) => callback(data)
      ipcRenderer.on(IPC_CHANNELS.EMPLOYEE_ON_CHANGED, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.EMPLOYEE_ON_CHANGED, handler)
    },
    analyzeProfile: (params: EmployeeProfileAnalyzeParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_PROFILE_ANALYZE, params),
    refineProfile: (params: EmployeeProfileRefineParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_PROFILE_REFINE, params),
    generateDescription: (params: EmployeeGenerateDescriptionParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_GENERATE_DESCRIPTION, params),
    onProfileProgress: (callback: (data: { stage: string; detail?: string; chunk?: string }) => void) => {
      const handler = (_event: any, data: { stage: string; detail?: string; chunk?: string }) => callback(data)
      ipcRenderer.on(IPC_CHANNELS.EMPLOYEE_PROFILE_PROGRESS, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.EMPLOYEE_PROFILE_PROGRESS, handler)
    },
    exportConfig: (params: EmployeeExportConfigParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_EXPORT_CONFIG, params),
    importConfig: (params: EmployeeImportConfigParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_IMPORT_CONFIG, params),
    exportPackage: (params: EmployeeExportPackageParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_EXPORT_PACKAGE, params),
    importPackage: (params: EmployeeImportPackageParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_IMPORT_PACKAGE, params),
    onExportProgress: (callback: (data: { employee_id: string; stage: string; detail: string }) => void) => {
      const handler = (_event: any, data: { employee_id: string; stage: string; detail: string }) => callback(data)
      ipcRenderer.on(IPC_CHANNELS.EMPLOYEE_EXPORT_PROGRESS, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.EMPLOYEE_EXPORT_PROGRESS, handler)
    },
    onImportProgress: (callback: (data: { stage: string; detail: string }) => void) => {
      const handler = (_event: any, data: { stage: string; detail: string }) => callback(data)
      ipcRenderer.on(IPC_CHANNELS.EMPLOYEE_IMPORT_PROGRESS, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.EMPLOYEE_IMPORT_PROGRESS, handler)
    },
    listMemories: (params: EmployeeMemoryListParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_LIST, params),
    createMemory: (params: EmployeeMemoryCreateParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_CREATE, params),
    updateMemory: (params: EmployeeMemoryUpdateParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_UPDATE, params),
    deleteMemory: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_DELETE, id),
    togglePinMemory: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_TOGGLE_PIN, id),
    searchMemories: (params: EmployeeMemorySearchParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_SEARCH, params),
    extractMemories: (params: EmployeeMemoryExtractParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_EXTRACT, params),
    consolidateMemories: (params: EmployeeMemoryConsolidateParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_CONSOLIDATE, params),
    getMemoryStats: (params: EmployeeMemoryStatsParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_STATS, params),
    extractConversationMemories: (params: EmployeeMemoryExtractConversationParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_EXTRACT_CONVERSATION, params),
    listTrashedMemories: (params: EmployeeMemoryListParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_LIST_TRASH, params),
    restoreMemory: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_RESTORE, id),
    purgeMemory: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_PURGE, id),
    emptyTrash: (params: EmployeeMemoryListParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_EMPTY_TRASH, params),
    listMemoryEntities: (params?: MemoryEntityListParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_ENTITY_LIST, params),
    getMemoryEntity: (params: MemoryEntityGetParams | string) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_ENTITY_GET, params),
    createMemoryEntity: (params: MemoryEntityCreateParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_ENTITY_CREATE, params),
    updateMemoryEntity: (params: MemoryEntityUpdateParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_ENTITY_UPDATE, params),
    deleteMemoryEntity: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_ENTITY_DELETE, id),
    mergeMemoryEntities: (params: MemoryEntityMergeParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_ENTITY_MERGE, params),
    getProjectBrief: (params: MemoryProjectBriefParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_PROJECT_BRIEF, params),
    getMemoryProfile: (params?: MemoryProfileGetParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_PROFILE_GET, params),
    refreshMemoryProfile: (params?: MemoryProfileRefreshParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_PROFILE_REFRESH, params),
    updateMemoryProfile: (params: MemoryProfileUpdateParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_PROFILE_UPDATE, params),
    listMemoryCards: (params: MemoryCardListParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_CARD_LIST, params),
    generateMemoryCard: (params: MemoryCardGenerateParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_CARD_GENERATE, params),
    deleteMemoryCard: (params: MemoryCardDeleteParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_CARD_DELETE, params),
    backfillMemoryCards: (params?: MemoryCardsBackfillParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_CARDS_BACKFILL, params),
    getMemoryWorkLog: (params: MemoryWorkLogParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_WORK_LOG, params),
    deleteMemoryWorkLog: (params: MemoryWorkLogDeleteParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_WORK_LOG_DELETE, params),
    listMemoryWorkLogs: (params?: MemoryWorkLogListParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_MEMORY_WORK_LOG_LIST, params),
  },

  conversation: {
    list: (params: ConversationListParams) => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_LIST, params),
    listAll: (params?: ConversationListWithEmployeeParams) => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_LIST_ALL, params),
    get: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_GET, id),
    /** 打开会话：元信息 + 最近 N 条消息（切换任务恒定开销） */
    openView: (params: { id: string; limit?: number }) => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_OPEN_VIEW, params),
    /** 向上补载更早的消息 */
    loadOlder: (params: { id: string; before_seq: number; limit?: number }) => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_LOAD_OLDER, params),
    /** 读取全部消息（发送/编辑/分支/导出等需要完整历史的操作） */
    getMessages: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_GET_MESSAGES, id),
    /** 追加一条消息 */
    appendMessage: (params: { id: string; message: any; last_message_at?: number }) => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_APPEND_MESSAGE, params),
    /** 更新单条消息 */
    upsertMessage: (params: { id: string; message: any; last_message_at?: number }) => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_UPSERT_MESSAGE, params),
    /** 会话产物聚合（任务侧栏） */
    getArtifacts: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_GET_ARTIFACTS, id),
    /** 大任务会话裁剪视图的补充加载：指定消息/委托段的完整子过程 */
    getDelegationDetail: (params: { conversation_id: string; message_id: string; segment_id: string }) =>
      ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_GET_DELEGATION_DETAIL, params),
    create: (params: ConversationCreateParams) => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_CREATE, params),
    update: (params: { id: string; title?: string; messages_json?: string; message_count?: number; status?: string; minimal_mode?: boolean; last_message_at?: number; employee_id?: string; context_stats_json?: string; default_model_json?: string; collection_ids_json?: string }) =>
      ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_UPDATE, params),
    delete: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_DELETE, id),
    deleteAll: (employeeId: string) => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_DELETE_ALL, employeeId),
    searchGlobal: (params: ConversationSearchParams) => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_SEARCH_GLOBAL, params),
    /** 其他窗口创建的会话或列表相关字段变更（任务列表实时同步）；last_message_at 用于任务按活跃时间立即置顶 */
    onChanged: (callback: (data: { id: string; action: 'create' | 'update' | 'delete' | 'delete-all'; last_message_at?: number }) => void) => {
      const handler = (_event: any, data: { id: string; action: 'create' | 'update' | 'delete' | 'delete-all'; last_message_at?: number }) => callback(data)
      ipcRenderer.on(IPC_CHANNELS.CONVERSATION_CHANGED, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CONVERSATION_CHANGED, handler)
    },
  },

  attachment: {
    /** 批量把 base64 data URL 落盘为附件，返回 wa-attachment:// 引用（失败项为 null） */
    saveDataUrls: (dataUrls: string[]): Promise<AttachmentSaveResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.ATTACHMENT_SAVE_DATA_URLS, dataUrls),
    /** 把对话图片（data URL 或 wa-attachment:// 引用）写入系统剪贴板 */
    copyImage: (source: string): Promise<AttachmentCopyImageResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.ATTACHMENT_COPY_IMAGE, source),
  },

  llm: {
    getProviders: () => ipcRenderer.invoke(IPC_CHANNELS.LLM_PROVIDER_LIST),
    createProvider: (params: LLMProviderCreateParams) => ipcRenderer.invoke(IPC_CHANNELS.LLM_PROVIDER_CREATE, params),
    updateProvider: (params: LLMProviderUpdateParams) => ipcRenderer.invoke(IPC_CHANNELS.LLM_PROVIDER_UPDATE, params),
    deleteProvider: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.LLM_PROVIDER_DELETE, id),
    testConnection: (params: LLMTestConnectionParams) => ipcRenderer.invoke(IPC_CHANNELS.LLM_TEST_CONNECTION, params),
    chat: (params: LLMChatParams) => ipcRenderer.invoke(IPC_CHANNELS.LLM_CHAT, params),
    employeeChatStream: (params: EmployeeChatStreamParams) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_CHAT_STREAM, params),
    /** 原地重试：重新发起失败的那一次 LLM 请求 */
    resumeEmployeeChatStream: (conversationId: string) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_CHAT_RESUME, conversationId),
    compactConversation: (params: any) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_COMPACT_CONVERSATION, params),
    getContextStats: (params: any) => ipcRenderer.invoke(IPC_CHANNELS.EMPLOYEE_GET_CONTEXT_STATS, params),
    abortChat: (sessionId?: string) => ipcRenderer.invoke(IPC_CHANNELS.LLM_ABORT_CHAT, sessionId),
    listActiveSessions: (employeeId?: string) => ipcRenderer.invoke(IPC_CHANNELS.LLM_LIST_ACTIVE_SESSIONS, employeeId),
    /** 接入其他窗口发起的运行中会话（打开小秘书任务时同步接收流式事件） */
    attachSession: (sessionId: string) => ipcRenderer.invoke(IPC_CHANNELS.LLM_ATTACH_SESSION, sessionId),
    /** 运行中会话是否已有其他窗口接入（发起方据此让出收尾落库） */
    isSessionAttached: (sessionId: string) => ipcRenderer.invoke(IPC_CHANNELS.LLM_SESSION_ATTACHED, sessionId) as Promise<boolean>,
    /** 只读观察全部会话事件（小秘书显示主窗口任务执行细节，不参与接入判定） */
    observeSessionEvents: () => ipcRenderer.invoke(IPC_CHANNELS.LLM_OBSERVE_SESSION_EVENTS),
    unobserveSessionEvents: () => ipcRenderer.invoke(IPC_CHANNELS.LLM_UNOBSERVE_SESSION_EVENTS),
    /** 其他窗口发起了会话：已打开该任务的窗口据此接入并同步消息 */
    onSessionStarted: (callback: (data: { sessionId: string; employeeId?: string; conversationId?: string }) => void) => {
      const handler = (_event: any, data: { sessionId: string; employeeId?: string; conversationId?: string }) => callback(data)
      ipcRenderer.on(IPC_CHANNELS.LLM_SESSION_STARTED, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.LLM_SESSION_STARTED, handler)
    },
    onChunk: (callback: (data: { sessionId: string; chunk?: string; chunks?: string[] }) => void) => {
      const handler = (_event: any, data: { sessionId: string; chunk?: string; chunks?: string[] }) => callback(data)
      ipcRenderer.on(IPC_CHANNELS.LLM_CHAT_CHUNK, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.LLM_CHAT_CHUNK, handler)
    },
    onDone: (callback: (data: { sessionId: string; metadata?: any; attachedElsewhere?: boolean }) => void) => {
      const handler = (_event: any, data: { sessionId: string; metadata?: any; attachedElsewhere?: boolean }) => callback(data)
      ipcRenderer.on(IPC_CHANNELS.LLM_CHAT_DONE, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.LLM_CHAT_DONE, handler)
    },
    onError: (callback: (data: { sessionId: string; error: string; attachedElsewhere?: boolean }) => void) => {
      const handler = (_event: any, data: { sessionId: string; error: string; attachedElsewhere?: boolean }) => callback(data)
      ipcRenderer.on(IPC_CHANNELS.LLM_CHAT_ERROR, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.LLM_CHAT_ERROR, handler)
    },
    onThought: (callback: (data: { sessionId: string; thought: string }) => void) => {
      const handler = (_event: any, data: { sessionId: string; thought: string }) => callback(data)
      ipcRenderer.on(IPC_CHANNELS.LLM_THOUGHT, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.LLM_THOUGHT, handler)
    },
    onToolCall: (callback: (data: { sessionId: string; id: string; name: string; args: any; iteration?: number }) => void) => {
      const handler = (_event: any, data: { sessionId: string; id: string; name: string; args: any; iteration?: number }) => callback(data)
      ipcRenderer.on(IPC_CHANNELS.AGENT_TOOL_CALL, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.AGENT_TOOL_CALL, handler)
    },
    onToolCallDelta: (callback: (data: { sessionId: string; deltas: Array<{ index: number; id?: string; name?: string; arguments: string }> }) => void) => {
      const handler = (_event: any, data: { sessionId: string; deltas: Array<{ index: number; id?: string; name?: string; arguments: string }> }) => callback(data)
      ipcRenderer.on(IPC_CHANNELS.AGENT_TOOL_CALL_DELTA, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.AGENT_TOOL_CALL_DELTA, handler)
    },
    onToolResult: (callback: (data: { sessionId: string; name: string; result: any; rawResult?: any; resultRaw?: string; generatedFiles?: any; images?: string[]; success?: boolean }) => void) => {
      const handler = (_event: any, data: { sessionId: string; name: string; result: any; rawResult?: any; resultRaw?: string; generatedFiles?: any; images?: string[]; success?: boolean }) => callback(data)
      ipcRenderer.on(IPC_CHANNELS.AGENT_TOOL_RESULT, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.AGENT_TOOL_RESULT, handler)
    },
    onToolProgress: (callback: (data: { sessionId: string; toolCallId: string; name: string; progress: any }) => void) => {
      const handler = (_event: any, data: { sessionId: string; toolCallId: string; name: string; progress: any }) => callback(data)
      ipcRenderer.on(IPC_CHANNELS.AGENT_TOOL_PROGRESS, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.AGENT_TOOL_PROGRESS, handler)
    },
    /** 每次模型请求开始：渲染端据此记录失败重试的段回滚边界 */
    onIterationStart: (callback: (data: { sessionId: string; iteration: number }) => void) => {
      const handler = (_event: any, data: { sessionId: string; iteration: number }) => callback(data)
      ipcRenderer.on(IPC_CHANNELS.AGENT_ITERATION_START, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.AGENT_ITERATION_START, handler)
    },
    onRunEvent: (callback: (data: { parentSessionId: string; runId: string; eventType: string; data: any; parentConversationId?: string }) => void) => {
      const handler = (_event: any, data: { parentSessionId: string; runId: string; eventType: string; data: any; parentConversationId?: string }) => callback(data)
      ipcRenderer.on(IPC_CHANNELS.AGENT_RUN_EVENT, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.AGENT_RUN_EVENT, handler)
    },
    listActiveRuns: (params?: { employeeId?: string; parentConversationId?: string }) => ipcRenderer.invoke(IPC_CHANNELS.LLM_LIST_ACTIVE_RUNS, params),
    abortRun: (runId: string) => ipcRenderer.invoke(IPC_CHANNELS.LLM_ABORT_RUN, runId),
    getRunConversation: (runId: string) => ipcRenderer.invoke(IPC_CHANNELS.LLM_GET_RUN_CONVERSATION, runId),
  },

  settings: {
    get: (params: SettingsGetParams) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_GET, params),
    set: (params: SettingsSetParams) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_SET, params),
  },

  app: {
    showOpenDialog: (params: AppShowOpenDialogParams) => ipcRenderer.invoke(IPC_CHANNELS.APP_SHOW_OPEN_DIALOG, params),
    showSaveDialog: (params: AppShowSaveDialogParams) => ipcRenderer.invoke(IPC_CHANNELS.APP_SHOW_SAVE_DIALOG, params),
    getDataDir: () => ipcRenderer.invoke(IPC_CHANNELS.PATH_GET_DATA_DIR),
    setDataDir: (newDir: string) => ipcRenderer.invoke(IPC_CHANNELS.PATH_SET_DATA_DIR, newDir),
    getVersion: () => ipcRenderer.invoke(IPC_CHANNELS.APP_GET_VERSION),
    openLogDir: () => ipcRenderer.invoke(IPC_CHANNELS.APP_OPEN_LOG_DIR),
    clearLogs: () => ipcRenderer.invoke(IPC_CHANNELS.APP_CLEAR_LOGS),
    // 存储占用分类统计 / 打开指定分类目录（文件型分类在资源管理器中定位）
    getStorageUsage: () => ipcRenderer.invoke(IPC_CHANNELS.APP_GET_STORAGE_USAGE),
    openStoragePath: (key: StorageCategoryKey) => ipcRenderer.invoke(IPC_CHANNELS.APP_OPEN_STORAGE_PATH, { key }),
    clearAllData: () => ipcRenderer.invoke(IPC_CHANNELS.APP_CLEAR_ALL_DATA),
    restart: () => ipcRenderer.invoke(IPC_CHANNELS.APP_RESTART),
    // 防休眠：查询/设置"窗口未全部关闭时禁止系统熄屏/休眠"
    getPreventSleep: () => ipcRenderer.invoke(IPC_CHANNELS.POWER_SAVE_GET),
    setPreventSleep: (enabled: boolean) => ipcRenderer.invoke(IPC_CHANNELS.POWER_SAVE_SET, enabled),
    // 防休眠：查询/设置"小秘书浮窗显示时禁止系统熄屏/休眠"
    getSecretaryPreventSleep: () => ipcRenderer.invoke(IPC_CHANNELS.POWER_SAVE_SECRETARY_GET),
    setSecretaryPreventSleep: (enabled: boolean) => ipcRenderer.invoke(IPC_CHANNELS.POWER_SAVE_SECRETARY_SET, enabled),
    // 渲染进程日志转发（fire-and-forget），把 console 输出写入主进程日志文件
    log: (level: 'debug' | 'info' | 'warn' | 'error', message: string) =>
      ipcRenderer.send(IPC_CHANNELS.APP_RENDERER_LOG, { level, message }),
    // 系统右键"打开方式"或启动时传入 .md 文件参数时，主进程推送文件路径
    onOpenExternalFile: (callback: (absPath: string) => void) => {
      const handler = (_event: any, absPath: string) => callback(absPath)
      ipcRenderer.on(IPC_CHANNELS.APP_OPEN_EXTERNAL_FILE, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.APP_OPEN_EXTERNAL_FILE, handler)
    },
  },

  window: {
    minimize: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_MINIMIZE),
    toggleMaximize: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_TOGGLE_MAXIMIZE),
    close: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_CLOSE),
    isMaximized: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_IS_MAXIMIZED),
    onMaximizedChange: (callback: (isMaximized: boolean) => void) => {
      // 先订阅主进程事件
      ipcRenderer.send(IPC_CHANNELS.WINDOW_ON_MAXIMIZED_CHANGE)
      const handler = (_event: any, isMaximized: boolean) => callback(isMaximized)
      ipcRenderer.on(IPC_CHANNELS.WINDOW_ON_MAXIMIZED_CHANGE, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.WINDOW_ON_MAXIMIZED_CHANGE, handler)
    },
  },

  tabWindow: {
    // 分离 tab 为独立窗口（已存在则聚焦）
    open: (tabKey: string) => ipcRenderer.invoke(IPC_CHANNELS.TAB_WINDOW_OPEN, tabKey),
    // 关闭 tab 独立窗口（回归主窗口）
    returnToMain: (tabKey: string) => ipcRenderer.invoke(IPC_CHANNELS.TAB_WINDOW_RETURN, tabKey),
    // 查询当前已分离的 tab 列表
    list: () => ipcRenderer.invoke(IPC_CHANNELS.TAB_WINDOW_LIST),
    // 聚焦已存在的 tab 独立窗口，返回是否成功
    focus: (tabKey: string) => ipcRenderer.invoke(IPC_CHANNELS.TAB_WINDOW_FOCUS, tabKey),
    // 独立窗口渲染进程查询自己所属的 tabKey（主窗口渲染进程调用返回 null）
    getOwnTab: () => ipcRenderer.invoke(IPC_CHANNELS.TAB_WINDOW_GET_OWN_TAB),
    // 主进程 → 主窗口渲染进程：detached tabs 列表变化通知
    onDetachedChanged: (callback: (tabs: string[]) => void) => {
      const handler = (_event: any, tabs: string[]) => callback(tabs || [])
      ipcRenderer.on(IPC_CHANNELS.TAB_WINDOW_DETACHED_CHANGED, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.TAB_WINDOW_DETACHED_CHANGED, handler)
    },
  },

  // 小秘书浮窗：挂件窗与面板窗共用
  secretary: {
    getState: () => ipcRenderer.invoke(IPC_CHANNELS.SECRETARY_GET_STATE),
    showPanel: () => ipcRenderer.invoke(IPC_CHANNELS.SECRETARY_SHOW_PANEL),
    hidePanel: () => ipcRenderer.invoke(IPC_CHANNELS.SECRETARY_HIDE_PANEL),
    togglePanel: () => ipcRenderer.invoke(IPC_CHANNELS.SECRETARY_TOGGLE_PANEL),
    setSettings: (patch: Partial<{ enabled: boolean; size: number; opacity: number; hotkey: string; employeeId: string; character: SecretaryCharacterId }>) =>
      ipcRenderer.invoke(IPC_CHANNELS.SECRETARY_SET_SETTINGS, patch),
    /** 挂件拖动开始：主进程记录光标与窗口起点，后续按系统光标坐标移动 */
    dragStart: () => ipcRenderer.send(IPC_CHANNELS.SECRETARY_DRAG_START),
    /** 挂件拖动中：主进程自己读取光标屏幕坐标，不依赖渲染端的 screenX/Y */
    movePetTo: () => ipcRenderer.send(IPC_CHANNELS.SECRETARY_MOVE_PET),
    /** 拖动结束：主进程吸附到边缘并持久化位置 */
    dragEnd: () => ipcRenderer.send(IPC_CHANNELS.SECRETARY_DRAG_END),
    /** 面板拖拽边缘调整宽高；anchorX/anchorY 为保持不动的那条边 */
    setPanelSize: (size: { width?: number; height?: number; anchorX?: 'left' | 'right'; anchorY?: 'top' | 'bottom' }) =>
      ipcRenderer.send(IPC_CHANNELS.SECRETARY_SET_PANEL_SIZE, size),
    /** 挂件窗口透明区域的鼠标穿透开关 */
    setIgnoreMouse: (ignore: boolean) => ipcRenderer.send(IPC_CHANNELS.SECRETARY_SET_IGNORE_MOUSE, ignore),
    quit: () => ipcRenderer.invoke(IPC_CHANNELS.SECRETARY_QUIT),
    /** 挂件右键：主进程弹原生菜单 */
    showContextMenu: () => ipcRenderer.send(IPC_CHANNELS.SECRETARY_CONTEXT_MENU),
    /** 主进程请求主窗口打开「设置 → 小秘书」 */
    onOpenSettings: (callback: () => void) => {
      const handler = () => callback()
      ipcRenderer.on(IPC_CHANNELS.SECRETARY_OPEN_SETTINGS, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.SECRETARY_OPEN_SETTINGS, handler)
    },
    /** 打开主窗口并定位到任务详情 */
    openTask: (payload: { employeeId: string; conversationId: string }) =>
      ipcRenderer.invoke(IPC_CHANNELS.SECRETARY_OPEN_TASK, payload),
    onOpenTask: (callback: (payload: { employeeId: string; conversationId: string }) => void) => {
      const handler = (_event: any, payload: { employeeId: string; conversationId: string }) => callback(payload)
      ipcRenderer.on(IPC_CHANNELS.SECRETARY_OPEN_TASK, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.SECRETARY_OPEN_TASK, handler)
    },
    onPanelVisibility: (callback: (open: boolean) => void) => {
      const handler = (_event: any, open: boolean) => callback(!!open)
      ipcRenderer.on(IPC_CHANNELS.SECRETARY_PANEL_VISIBILITY, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.SECRETARY_PANEL_VISIBILITY, handler)
    },
    onSettingsChanged: (callback: (settings: { enabled: boolean; size: number; opacity: number; hotkey: string; employeeId: string; character: SecretaryCharacterId }) => void) => {
      const handler = (_event: any, settings: any) => callback(settings)
      ipcRenderer.on(IPC_CHANNELS.SECRETARY_SETTINGS_CHANGED, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.SECRETARY_SETTINGS_CHANGED, handler)
    },
    onSideChanged: (callback: (side: 'left' | 'right') => void) => {
      const handler = (_event: any, side: 'left' | 'right') => callback(side)
      ipcRenderer.on(IPC_CHANNELS.SECRETARY_SIDE_CHANGED, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.SECRETARY_SIDE_CHANGED, handler)
    },
    /** 主进程 → 挂件窗：贴边位置变化（null = 已脱离贴边） */
    onDockChanged: (callback: (edge: SecretaryDockEdge | null) => void) => {
      const handler = (_event: any, edge: SecretaryDockEdge | null) => callback(edge ?? null)
      ipcRenderer.on(IPC_CHANNELS.SECRETARY_DOCK_CHANGED, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.SECRETARY_DOCK_CHANGED, handler)
    },
    /** 贴边条展开 / 收起：主进程据此调整透明区域命中范围 */
    setDockExpanded: (expanded: boolean) =>
      ipcRenderer.send(IPC_CHANNELS.SECRETARY_SET_DOCK_EXPANDED, expanded),
    /** 宿主通知改由小秘书承接时推送到挂件窗/面板窗 */
    onNotify: (callback: (payload: SecretaryNotifyPayload) => void) => {
      const handler = (_event: any, payload: SecretaryNotifyPayload) => callback(payload)
      ipcRenderer.on(IPC_CHANNELS.SECRETARY_NOTIFY, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.SECRETARY_NOTIFY, handler)
    },
    /** 交互请求已被处理：按 clickId 撤回对应的通知条目与气泡 */
    onNotifyDismiss: (callback: (payload: SecretaryNotifyDismissPayload) => void) => {
      const handler = (_event: any, payload: SecretaryNotifyDismissPayload) => callback(payload)
      ipcRenderer.on(IPC_CHANNELS.SECRETARY_NOTIFY_DISMISS, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.SECRETARY_NOTIFY_DISMISS, handler)
    },
    /** 面板通知条目点击：聚焦主窗口并按 clickTarget/clickId 跳转（source 决定插件点击路由） */
    openNotice: (payload: { clickTarget?: string; clickId?: string; source?: string }) =>
      ipcRenderer.send(IPC_CHANNELS.SECRETARY_NOTIFY_CLICK, payload),
    /** 渲染端挂载完成：主进程据此开始投递通知（并补发加载期间积压的通知） */
    notifyReady: (kind: 'pet' | 'panel') =>
      ipcRenderer.send(IPC_CHANNELS.SECRETARY_WINDOW_READY, kind),
    /** 主窗口上报当前正在查看的任务会话：小秘书据此停止该任务的重复进度与交互提示 */
    setMainActiveTask: (conversationId: string | null) =>
      ipcRenderer.send(IPC_CHANNELS.SECRETARY_SET_MAIN_ACTIVE_TASK, conversationId),
    /** 主进程 → 面板窗：主窗口可查看的任务变化（隐藏 / 最小化 / 切换任务） */
    onMainActiveTaskChanged: (callback: (conversationId: string | null) => void) => {
      const handler = (_event: any, conversationId: string | null) => callback(conversationId ?? null)
      ipcRenderer.on(IPC_CHANNELS.SECRETARY_MAIN_ACTIVE_TASK_CHANGED, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.SECRETARY_MAIN_ACTIVE_TASK_CHANGED, handler)
    },
  },

  tool: {
    listBuiltin: () => ipcRenderer.invoke(IPC_CHANNELS.TOOL_LIST_BUILTIN),
    getCategories: () => ipcRenderer.invoke(IPC_CHANNELS.TOOL_GET_CATEGORIES),
    assignToEmployee: (params: ToolAssignParams) => ipcRenderer.invoke(IPC_CHANNELS.TOOL_ASSIGN_TO_EMPLOYEE, params),
    getEmployeeToolCategories: (params: { employee_id: string }) =>
      ipcRenderer.invoke(IPC_CHANNELS.TOOL_GET_EMPLOYEE_TOOL_CATEGORIES, params) as Promise<ToolCategoryInfo[]>,
    assignCategoryToEmployee: (params: ToolCategoryAssignParams) =>
      ipcRenderer.invoke(IPC_CHANNELS.TOOL_ASSIGN_CATEGORY_TO_EMPLOYEE, params),
  },

  searchWindow: {
    getEngines: () => ipcRenderer.invoke(IPC_CHANNELS.SEARCH_GET_ENGINES),
    open: (engine: string) => ipcRenderer.invoke(IPC_CHANNELS.SEARCH_OPEN_WINDOW, { engine }),
    close: (engine: string) => ipcRenderer.invoke(IPC_CHANNELS.SEARCH_CLOSE_WINDOW, { engine }),
  },

  searchApi: {
    // 搜索后端配置状态（模式、当前服务商、各服务商是否已配置密钥）
    getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.SEARCH_API_GET_STATUS) as Promise<SearchApiStatus>,
    // 保存/清除 API Key（主进程加密存储，渲染层不可回读明文）
    setKey: (params: SearchApiSetKeyParams) => ipcRenderer.invoke(IPC_CHANNELS.SEARCH_API_SET_KEY, params),
    clearKey: (provider: SearchApiProviderId) =>
      ipcRenderer.invoke(IPC_CHANNELS.SEARCH_API_CLEAR_KEY, { provider }),
  },

  skillRegistry: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.SKILL_REGISTRY_LIST),
    install: (params: { source: 'directory' | 'zip'; path: string }) => ipcRenderer.invoke(IPC_CHANNELS.SKILL_REGISTRY_INSTALL, params),
    uninstall: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.SKILL_REGISTRY_UNINSTALL, id),
    getEmployeeSkills: (params: { employee_id: string }) => ipcRenderer.invoke(IPC_CHANNELS.SKILL_REGISTRY_GET_EMPLOYEE_SKILLS, params),
    assignToEmployee: (params: { employee_id: string; skill_id: string }) => ipcRenderer.invoke(IPC_CHANNELS.SKILL_REGISTRY_ASSIGN_TO_EMPLOYEE, params),
    removeFromEmployee: (params: { employee_id: string; skill_id: string }) => ipcRenderer.invoke(IPC_CHANNELS.SKILL_REGISTRY_REMOVE_FROM_EMPLOYEE, params),
    toggleForEmployee: (params: { employee_id: string; skill_id: string; enabled: boolean }) => ipcRenderer.invoke(IPC_CHANNELS.SKILL_REGISTRY_TOGGLE_FOR_EMPLOYEE, params),
    // 技能安装/卸载/员工技能启停变更通知，返回取消订阅函数
    onChanged: (callback: () => void) => {
      const handler = () => callback()
      ipcRenderer.on(IPC_CHANNELS.SKILL_REGISTRY_CHANGED, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.SKILL_REGISTRY_CHANGED, handler)
    },
  },

  runtimeEnv: {
    // 检测所有受支持运行时的安装状态
    list: () => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_ENV_LIST),
    // 一键安装指定运行时（uv / python / node / pip）
    install: (params: RuntimeEnvInstallParams) => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_ENV_INSTALL, params),
    // 取消正在进行的安装
    cancelInstall: () => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_ENV_CANCEL_INSTALL),
    // 订阅安装进度事件（主进程 → 渲染进程），返回取消订阅函数
    onProgress: (callback: (progress: RuntimeEnvInstallProgress) => void) => {
      const handler = (_event: any, progress: RuntimeEnvInstallProgress) => callback(progress)
      ipcRenderer.on(IPC_CHANNELS.RUNTIME_ENV_PROGRESS, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.RUNTIME_ENV_PROGRESS, handler)
    },
  },

  mcp: {
    // 列出指定员工的所有 MCP server（含状态与缓存工具列表）
    list: (employeeId: string) => ipcRenderer.invoke(IPC_CHANNELS.MCP_LIST, { employee_id: employeeId }),
    // 新增 MCP server
    add: (params: McpSaveParams) => ipcRenderer.invoke(IPC_CHANNELS.MCP_ADD, params),
    // 更新 MCP server 配置
    update: (params: McpSaveParams) => ipcRenderer.invoke(IPC_CHANNELS.MCP_UPDATE, params),
    // 删除 MCP server
    delete: (params: { id: string; employee_id: string }) => ipcRenderer.invoke(IPC_CHANNELS.MCP_DELETE, params),
    // 启用 / 禁用 MCP server
    toggle: (params: { id: string; enabled: boolean; employee_id: string }) => ipcRenderer.invoke(IPC_CHANNELS.MCP_TOGGLE, params),
    // 测试连接（不依赖已缓存的 client，每次新建临时 client）
    test: (params: McpTestParams) => ipcRenderer.invoke(IPC_CHANNELS.MCP_TEST, params),
    // 刷新指定 server 的工具缓存（主动重新连接并 listTools）
    refreshTools: (params: { id: string; employee_id: string }) => ipcRenderer.invoke(IPC_CHANNELS.MCP_REFRESH_TOOLS, params),
  },

  kms: {
    listDirs: () => ipcRenderer.invoke(IPC_CHANNELS.KMS_LIST_DIRS),
    addDir: (params: KMSAddDirParams) => ipcRenderer.invoke(IPC_CHANNELS.KMS_ADD_DIR, params),
    updateDir: (params: KMSUpdateDirParams) => ipcRenderer.invoke(IPC_CHANNELS.KMS_UPDATE_DIR, params),
    deleteDir: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_DELETE_DIR, id),
    search: (params: KMSSearchParams) => ipcRenderer.invoke(IPC_CHANNELS.KMS_SEARCH, params),
    searchFiles: (params: KMSSearchFilesParams) => ipcRenderer.invoke(IPC_CHANNELS.KMS_SEARCH_FILES, params),
    listSearchDirs: () => ipcRenderer.invoke(IPC_CHANNELS.KMS_LIST_SEARCH_DIRS),
    addSearchDir: (params: KMSAddSearchDirParams) => ipcRenderer.invoke(IPC_CHANNELS.KMS_ADD_SEARCH_DIR, params),
    updateSearchDir: (params: KMSUpdateSearchDirParams) => ipcRenderer.invoke(IPC_CHANNELS.KMS_UPDATE_SEARCH_DIR, params),
    deleteSearchDir: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_DELETE_SEARCH_DIR, id),
    refreshSearchDir: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_REFRESH_SEARCH_DIR, id),
    testEverything: (params?: KMSTestEverythingParams) => ipcRenderer.invoke(IPC_CHANNELS.KMS_TEST_EVERYTHING, params || {}),
    getFileContent: (params: KMSGetFileContentParams) => ipcRenderer.invoke(IPC_CHANNELS.KMS_GET_FILE_CONTENT, params),
    getFileSummary: (fileId: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_GET_FILE_SUMMARY, fileId),
    getFileFullContent: (fileId: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_GET_FILE_FULL_CONTENT, fileId),
    openFile: (filePath: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_OPEN_FILE, filePath),
    openFileDir: (filePath: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_OPEN_FILE_DIR, filePath),
    buildIndex: (providerId?: string, withEmbedding: boolean = true, resetHotData: boolean = false) => { ipcRenderer.send(IPC_CHANNELS.KMS_BUILD_INDEX, providerId, withEmbedding, resetHotData); return Promise.resolve({ success: true }) },
    incrementalIndex: (providerId?: string, withEmbedding: boolean = true) => { ipcRenderer.send(IPC_CHANNELS.KMS_INCREMENTAL_INDEX, providerId, withEmbedding); return Promise.resolve({ success: true }) },
    rebuildDirIndex: (dirId: string, providerId?: string, withEmbedding: boolean = true, resetHotData: boolean = false) => { ipcRenderer.send(IPC_CHANNELS.KMS_REBUILD_DIR_INDEX, dirId, providerId, withEmbedding, resetHotData); return Promise.resolve({ success: true }) },
    cancelIndex: () => { ipcRenderer.send(IPC_CHANNELS.KMS_CANCEL_INDEX); return Promise.resolve({ success: true }) },
    getStats: () => ipcRenderer.invoke(IPC_CHANNELS.KMS_GET_STATS),
    onIndexProgress: (callback: (progress: {
      phase: string
      current: number
      total: number
      message: string
      fileId?: string
      fileName?: string
      collectionId?: string
      collectionName?: string
      startedAt?: number
      cancelled?: boolean
    }) => void) => {
      const handler = (_event: any, progress: any) => callback(progress)
      ipcRenderer.on(IPC_CHANNELS.KMS_INDEX_PROGRESS, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.KMS_INDEX_PROGRESS, handler)
    },
    getSettings: () => ipcRenderer.invoke(IPC_CHANNELS.KMS_GET_SETTINGS),
    setSettings: (params: KMSSetSettingsParams) => ipcRenderer.invoke(IPC_CHANNELS.KMS_SET_SETTINGS, params),
    getAutoIndexStatus: () => ipcRenderer.invoke(IPC_CHANNELS.KMS_GET_AUTO_INDEX_STATUS),
    runAutoIndexCheck: () => ipcRenderer.invoke(IPC_CHANNELS.KMS_RUN_AUTO_INDEX_CHECK),
    getDirSummaries: () => ipcRenderer.invoke(IPC_CHANNELS.KMS_GET_DIR_SUMMARIES),
    getFileSummaries: (params: KMSGetFileSummariesParams) => ipcRenderer.invoke(IPC_CHANNELS.KMS_GET_FILE_SUMMARIES, params),
    getFileParagraphs: (fileId: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_GET_FILE_PARAGRAPHS, fileId),
    getFileToc: (fileId: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_GET_FILE_TOC, fileId),
    getParagraphContent: (paragraphId: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_GET_PARAGRAPH_CONTENT, paragraphId),
    recordSearchHistory: (params: KMSRecordSearchHistoryParams) => ipcRenderer.invoke(IPC_CHANNELS.KMS_RECORD_SEARCH_HISTORY, params),
    getSearchHistory: (params?: KMSGetSearchHistoryParams) => ipcRenderer.invoke(IPC_CHANNELS.KMS_GET_SEARCH_HISTORY, params || {}),
    clearSearchHistory: (searchMode?: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_CLEAR_SEARCH_HISTORY, searchMode),
    deleteSearchHistory: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_DELETE_SEARCH_HISTORY, id),
    listCollections: () => ipcRenderer.invoke(IPC_CHANNELS.KMS_LIST_COLLECTIONS),
    createCollection: (params: KMSCreateCollectionParams) => ipcRenderer.invoke(IPC_CHANNELS.KMS_CREATE_COLLECTION, params),
    updateCollection: (params: KMSUpdateCollectionParams) => ipcRenderer.invoke(IPC_CHANNELS.KMS_UPDATE_COLLECTION, params),
    deleteCollection: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_DELETE_COLLECTION, id),
    onCollectionsChanged: (callback: () => void) => {
      const handler = () => callback()
      ipcRenderer.on(IPC_CHANNELS.KMS_COLLECTIONS_CHANGED, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.KMS_COLLECTIONS_CHANGED, handler)
    },
    getCollection: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_GET_COLLECTION, id),
    addFileToCollection: (params: KMSAddFileToCollectionParams) => ipcRenderer.invoke(IPC_CHANNELS.KMS_ADD_FILE_TO_COLLECTION, params),
    addFilesToCollection: (params: KMSAddFilesToCollectionParams) => ipcRenderer.invoke(IPC_CHANNELS.KMS_ADD_FILES_TO_COLLECTION, params),
    removeFileFromCollection: (params: KMSRemoveFileFromCollectionParams) => ipcRenderer.invoke(IPC_CHANNELS.KMS_REMOVE_FILE_FROM_COLLECTION, params),
    listFilesInCollection: (collectionId: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_LIST_FILES_IN_COLLECTION, collectionId),
    getCollectionStats: (collectionId: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_GET_COLLECTION_STATS, collectionId),
    getCollectionSummary: (collectionId: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_GET_COLLECTION_SUMMARY, collectionId),
    setCollectionSummary: (params: KMSSetCollectionSummaryParams) => ipcRenderer.invoke(IPC_CHANNELS.KMS_SET_COLLECTION_SUMMARY, params),
    deleteCollectionSummary: (collectionId: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_DELETE_COLLECTION_SUMMARY, collectionId),
    generateCollectionSummary: (collectionId: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_GENERATE_COLLECTION_SUMMARY, collectionId),
    scanDirFiles: (dirPath: string, extensions?: string[]) => ipcRenderer.invoke(IPC_CHANNELS.KMS_SCAN_DIR_FILES, { dirPath, extensions }),
    processCollectionDeep: (collectionId: string, incremental: boolean = true) => ipcRenderer.send(IPC_CHANNELS.KMS_PROCESS_COLLECTION_DEEP, collectionId, incremental),
    cancelCollectionDeepProcess: () => ipcRenderer.send(IPC_CHANNELS.KMS_CANCEL_COLLECTION_DEEP),
    processFileDeep: (fileId: string, collectionId?: string) => ipcRenderer.send(IPC_CHANNELS.KMS_PROCESS_FILE_DEEP, fileId, collectionId),
    generateDirSummary: (dirId: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_GENERATE_DIR_SUMMARY, dirId),
    generateFileSummary: (fileId: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_GENERATE_FILE_SUMMARY, fileId),
    rebuildFileIndex: (fileId: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_REBUILD_FILE_INDEX, fileId),
    getDatabaseStats: () => ipcRenderer.invoke(IPC_CHANNELS.KMS_GET_DATABASE_STATS),
    cleanupDatabase: () => ipcRenderer.invoke(IPC_CHANNELS.KMS_CLEANUP_DATABASE),
    getKeywordStats: (params?: { limit?: number; minCount?: number; recentDays?: number }) => ipcRenderer.invoke(IPC_CHANNELS.KMS_GET_KEYWORD_STATS, params || {}),
    getKnowledgeCards: (params: KMSGetKnowledgeCardsParams) => ipcRenderer.invoke(IPC_CHANNELS.KMS_GET_KNOWLEDGE_CARDS, params),
    getKnowledgeCard: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_GET_KNOWLEDGE_CARD, id),
    generateKnowledgeCard: (keyword: string, requirement?: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_GENERATE_KNOWLEDGE_CARD, keyword, requirement),
    onKnowledgeCardProgress: (callback: (step: { phase: string; action: string; detail?: string; durationMs?: number; type: 'info' | 'llm' | 'search' | 'read' | 'plan' | 'result' }) => void) => {
      const handler = (_event: any, step: any) => callback(step)
      ipcRenderer.on(IPC_CHANNELS.KMS_KNOWLEDGE_CARD_PROGRESS, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.KMS_KNOWLEDGE_CARD_PROGRESS, handler)
    },
    refreshKnowledgeCard: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_REFRESH_KNOWLEDGE_CARD, id),
    updateKnowledgeCard: (params: KMSUpdateKnowledgeCardParams) => ipcRenderer.invoke(IPC_CHANNELS.KMS_UPDATE_KNOWLEDGE_CARD, params),
    deleteKnowledgeCard: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_DELETE_KNOWLEDGE_CARD, id),
    disableKnowledgeCard: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_DISABLE_KNOWLEDGE_CARD, id),
    enableKnowledgeCard: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_ENABLE_KNOWLEDGE_CARD, id),
    pinKnowledgeCard: (id: string, pinned: boolean) => ipcRenderer.invoke(IPC_CHANNELS.KMS_PIN_KNOWLEDGE_CARD, { id, pinned }),
    searchKnowledgeCards: (params: KMSSearchKnowledgeCardsParams) => ipcRenderer.invoke(IPC_CHANNELS.KMS_SEARCH_KNOWLEDGE_CARDS, params),
    getStopWords: (params?: { source?: 'manual' | 'auto_idf'; limit?: number; offset?: number }) => ipcRenderer.invoke(IPC_CHANNELS.KMS_GET_STOP_WORDS, params || {}),
    addStopWord: (word: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_ADD_STOP_WORD, word),
    deleteStopWord: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.KMS_DELETE_STOP_WORD, id),
    clearAutoStopWords: () => ipcRenderer.invoke(IPC_CHANNELS.KMS_CLEAR_AUTO_STOP_WORDS),
    // 敏感内容控制（AI 排除级别）
    setFileAiExclusion: (params: { fileId: string; level: 0 | 1 | 2 }) => ipcRenderer.invoke(IPC_CHANNELS.KMS_SET_FILE_AI_EXCLUSION, params),
    setDirAiExclusion: (params: { dirId: string; level: 0 | 1 | 2 }) => ipcRenderer.invoke(IPC_CHANNELS.KMS_SET_DIR_AI_EXCLUSION, params),
    listAiExclusions: (params?: { dirId?: string }) => ipcRenderer.invoke(IPC_CHANNELS.KMS_LIST_AI_EXCLUSIONS, params),
    purgeArchivedVectors: () => ipcRenderer.invoke(IPC_CHANNELS.KMS_PURGE_ARCHIVED_VECTORS),
  },

  kmsMcp: {
    start: () => ipcRenderer.invoke(IPC_CHANNELS.KMS_MCP_START),
    stop: () => ipcRenderer.invoke(IPC_CHANNELS.KMS_MCP_STOP),
    getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.KMS_MCP_GET_STATUS),
    getConfig: () => ipcRenderer.invoke(IPC_CHANNELS.KMS_MCP_GET_CONFIG),
    setConfig: (params: KMSMCPSetConfigParams) => ipcRenderer.invoke(IPC_CHANNELS.KMS_MCP_SET_CONFIG, params),
    resetApiKey: () => ipcRenderer.invoke(IPC_CHANNELS.KMS_MCP_RESET_API_KEY),
    listCategories: () => ipcRenderer.invoke(IPC_CHANNELS.KMS_MCP_LIST_CATEGORIES) as Promise<KMSMCPToolCategoryInfo[]>,
    listExposedTools: (params?: { tool_categories?: string[] }) =>
      ipcRenderer.invoke(IPC_CHANNELS.KMS_MCP_LIST_EXPOSED_TOOLS, params) as Promise<KMSMCPExposedTool[]>,
  },

  interaction: {
    onRequest: (callback: (request: any) => void) => {
      const handler = (_event: any, request: any) => callback(request)
      ipcRenderer.on(IPC_CHANNELS.INTERACTION_REQUEST, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.INTERACTION_REQUEST, handler)
    },
    /** 主进程侧请求已失效（超时/会话结束）：按 id 关闭对应弹窗 */
    onDismiss: (callback: (payload: { id: string }) => void) => {
      const handler = (_event: any, payload: { id: string }) => callback(payload)
      ipcRenderer.on(IPC_CHANNELS.INTERACTION_DISMISS, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.INTERACTION_DISMISS, handler)
    },
    respond: (response: { id: string; confirmed?: boolean; selectedValue?: string; inputValue?: string; cancelled: boolean; allowAlways?: boolean; allowAlwaysDir?: boolean; taskHighPermission?: boolean }) =>
      ipcRenderer.invoke(IPC_CHANNELS.INTERACTION_RESPONSE, response),
    /** 关闭/开启"本轮任务不再提醒"高权限模式（conversationId 优先，无 DB 会话时传 sessionId） */
    setTaskHighPermission: (params: { conversationId?: string; sessionId?: string; enabled: boolean }) =>
      ipcRenderer.invoke(IPC_CHANNELS.INTERACTION_SET_TASK_PERMISSION, params),
  },

  // 后台终端任务：列出当前会话运行中的长跑命令并手动终止（agent 异常中止后的用户侧兜底）
  shellBg: {
    list: (conversationId?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.SHELL_BG_LIST, { conversationId }) as Promise<ShellBgTaskItem[]>,
    kill: (taskId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.SHELL_BG_KILL, { taskId }) as Promise<ShellBgKillResult>,
    onChanged: (callback: () => void) => {
      const handler = () => callback()
      ipcRenderer.on(IPC_CHANNELS.SHELL_BG_CHANGED, handler)
      return () => { ipcRenderer.removeListener(IPC_CHANNELS.SHELL_BG_CHANGED, handler) }
    },
  },

  // 宿主通用通知（自动化完成 / ask_user 交互等）：插件通知（日历提醒）经插件桥广播，不占宿主通道
  notification: {
    onNotify: (callback: (payload: NotifyPayload) => void) => {
      const handler = (_event: any, payload: NotifyPayload) => callback(payload)
      ipcRenderer.on(IPC_CHANNELS.CALENDAR_NOTIFY, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CALENDAR_NOTIFY, handler)
    },
    onNotifyClick: (callback: (payload: { target?: string; id?: string }) => void) => {
      const handler = (_event: any, payload: { target?: string; id?: string }) => callback(payload)
      ipcRenderer.on(IPC_CHANNELS.CALENDAR_NOTIFY_CLICK, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CALENDAR_NOTIFY_CLICK, handler)
    },
    // 渲染进程主动请求系统通知
    sendNotification: (payload: NotifyPayload) => ipcRenderer.invoke(IPC_CHANNELS.NOTIFY_SEND, payload),
  },

  // 插件通用桥：preload 不随插件膨胀，所有插件调用经 invoke(pluginId, channel) 路由
  plugin: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_LIST) as Promise<{
      plugins: PluginInfo[]
      rendererPlugins: PluginRendererInfo[]
    }>,
    invoke: <T = unknown,>(pluginId: string, channel: string, payload?: unknown) =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_INVOKE, { pluginId, channel, payload }) as Promise<T>,
    // 主进程插件事件推送（ctx.ipc.broadcast）：按 pluginId 过滤，回调收到 { event, payload }
    onEvent: (pluginId: string, callback: (message: { event: string; payload: unknown }) => void) => {
      const handler = (_event: any, message: PluginEventPayload) => {
        if (message?.pluginId === pluginId) callback({ event: message.event, payload: message.payload })
      }
      ipcRenderer.on(IPC_CHANNELS.PLUGIN_EVENT, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.PLUGIN_EVENT, handler)
    },
    setEnabled: (pluginId: string, enabled: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_SET_ENABLED, { pluginId, enabled }),
    remove: (pluginId: string) => ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_DELETE, { pluginId }),
    import: (overwrite?: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_IMPORT, { overwrite: !!overwrite }) as Promise<PluginImportResult>,
    // 插件集合变更通知（导入/启停/删除/重新扫描后主进程广播最新 rendererPlugins，
    // 渲染端据此增量加载/卸载插件渲染端，免整页 reload）
    onPluginsChanged: (callback: (payload: PluginChangedPayload) => void) => {
      const handler = (_event: any, payload: PluginChangedPayload) => callback(payload)
      ipcRenderer.on(IPC_CHANNELS.PLUGIN_CHANGED, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.PLUGIN_CHANGED, handler)
    },
    listMessageActions: () =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_LIST_MESSAGE_ACTIONS) as Promise<PluginMessageActionInfo[]>,
    listViews: () =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_LIST_VIEWS) as Promise<Array<{ pluginId: string; view: string; component: unknown }>>,
    listCommands: () =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_LIST_COMMANDS) as Promise<Array<{ pluginId: string; id: string; title: string }>>,
    resolveFileOwner: (extension: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_RESOLVE_FILE_OWNER, { extension }) as Promise<string | null>,
    getSettings: (pluginId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_GET_SETTINGS, { pluginId }) as Promise<PluginSettingsInfo>,
    setSettings: (pluginId: string, values: Record<string, unknown>) =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_SET_SETTINGS, { pluginId, values }) as Promise<PluginSettingsInfo>,
    openPluginsDir: () => ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_OPEN_DIR),
  },

  // 子智能体模板（SubAgentProfile）管理
  subagent: {
    listProfiles: () => ipcRenderer.invoke(IPC_CHANNELS.SUBAGENT_PROFILE_LIST) as Promise<SubAgentProfile[]>,
    deleteProfile: (id: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.SUBAGENT_PROFILE_DELETE, id) as Promise<SubAgentProfileResult>,
  },
}

contextBridge.exposeInMainWorld('electronAPI', {
  ...electronAPI,
  getPathForFile: (file: File) => webUtils.getPathForFile(file),
})

export type ElectronAPI = typeof electronAPI & {
  getPathForFile: (file: File) => string
  interaction: {
    onRequest: (callback: (request: any) => void) => () => void
    onDismiss: (callback: (payload: { id: string }) => void) => () => void
    respond: (response: { id: string; confirmed?: boolean; selectedValue?: string; inputValue?: string; cancelled: boolean; allowAlways?: boolean; allowAlwaysDir?: boolean; taskHighPermission?: boolean }) => Promise<{ success: boolean }>
    setTaskHighPermission: (params: { conversationId?: string; sessionId?: string; enabled: boolean }) => Promise<{ success: boolean; error?: string }>
  }
}

declare global {
  interface Window {
    electronAPI: ElectronAPI
  }
}
