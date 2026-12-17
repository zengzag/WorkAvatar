import { ipcMain } from 'electron'
import { IPC_CHANNELS } from '../../shared/ipc-channels'
import type {
  EmployeeCreateParams,
  EmployeeUpdateParams,
  EmployeeDeleteParams,
  EmployeeDeleteResult,
  EmployeeDuplicateParams,
  EmployeeSetEnabledParams,
  EmployeeSetMemoryEnabledParams,
  ConversationListParams,
  ConversationListWithEmployeeParams,
  ConversationCreateParams,
  ConversationSearchParams,
  EmployeeProfileAnalyzeParams,
  EmployeeProfileRefineParams,
  EmployeeGenerateDescriptionParams,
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
  MemoryScope,
} from '../../shared/ipc-channels'
import type WorkspaceManagerService from '../services/workspace-manager.service'
import type EmployeeProfilingService from '../services/employee-profiling.service'
import type EmployeeExportService from '../services/employee-export.service'
import type EmployeeMemoryService from '../services/employee-memory.service'
import type { MemoryBucket } from '../services/employee-memory-types'
import EmployeeRegistryService from '../services/employee-registry.service'
import UnifiedInteractionService from '../services/unified-interaction.service'
import FilePermissionService from '../services/file-permission.service'
import MemoryRefinementService from '../services/memory-refinement.service'
import MemoryEntityService from '../services/memory/entity.service'
import MemoryProfileService from '../services/memory/profile.service'
import ConversationCardService from '../services/memory/conversation-card.service'
import PluginHostService from '../services/plugin/plugin-host.service'
import EmployeeAgentService from '../services/employee-agent.service'
import AttachmentService from '../services/attachment.service'
import BackgroundShellService from '../services/background-shell.service'
import { broadcastToRenderers, safeHandle } from './_shared'
import {
  getCompactMessagesJson,
  compactMessagesForView,
  findSegmentSubSegments,
} from '../services/conversation-messages.compact'

/** 删除某员工所有顶层会话及其子会话，并清理授权缓存和插件关联记录（与 CONVERSATION_DELETE 一致） */
function deleteAllConversationsOfEmployee(workspaceManager: WorkspaceManagerService, employeeId: string): void {
  const conversations = workspaceManager.getConversationList(employeeId)
  for (const conv of conversations) {
    const allConvIds = workspaceManager.getChildConversationIds(conv.id)
    for (const cid of allConvIds) {
      UnifiedInteractionService.getInstance().clearAllowedSources(cid)
      FilePermissionService.getInstance().clearAuthorizations(cid)
    }
    // 终止该批会话启动的后台终端任务，避免进程随会话删除成为孤儿
    BackgroundShellService.getInstance().killForOwners(allConvIds)
    try { PluginHostService.getInstance().notifyConversationDeleted(conv.id) } catch { /* ignore */ }
  }
}

/** 将 IPC 参数解析为记忆桶：scope='global' 走向全局桶，其余走向指定员工桶 */
function memoryBucket(params: { employee_id?: string; scope?: MemoryScope }): MemoryBucket {
  if (params.scope === 'global') return { scope: 'global' }
  return { scope: 'employee', employeeId: params.employee_id ?? '' }
}

export function registerEmployeeHandlers(
  workspaceManager: WorkspaceManagerService,
  profilingService: EmployeeProfilingService,
  employeeExportService: EmployeeExportService,
  memoryService: EmployeeMemoryService
) {
  safeHandle(IPC_CHANNELS.EMPLOYEE_LIST, () => {
    // DB 员工（用户创建）在前，注册员工（内置/插件，只读）追加在后；前端按来源分组展示。
    // 两者统一附加启用状态（KV 持久化），任务界面按 is_enabled 过滤不可选员工
    const registry = EmployeeRegistryService.getInstance()
    // 过滤注册员工的影子记录（is_registered=1，仅外键占位），避免与 registry.listRegistered() 重复展示
    const dbList = workspaceManager.getEmployeeList()
      .filter(e => !e.is_registered)
      .map(e => ({ ...e, is_enabled: registry.isEnabled(e.id) }))
    // 注册员工展示其独立工作区根目录（dataDir/employees/<sha1 前 8 位>，getRegistryWorkspaceRoot），供打开工作区按钮使用
    const registered = registry.listRegistered().map(e => ({
      ...e,
      workspace_path: workspaceManager.getRegistryWorkspaceRoot(e.id),
    }))
    return [...dbList, ...registered]
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_GET, (id: string) => {
    // 注册员工（内置/插件）优先返回注册表对象：DB 中仅存影子记录，缺少 source/source_key 等注册属性标记
    const registered = EmployeeRegistryService.getInstance().getRegistered(id)
    if (registered) {
      return { ...registered, workspace_path: workspaceManager.getRegistryWorkspaceRoot(id) }
    }
    const emp = workspaceManager.getEmployee(id)
    return emp
      ? { ...emp, is_enabled: EmployeeRegistryService.getInstance().isEnabled(id) }
      : null
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_CREATE, (params: EmployeeCreateParams) => {
    return workspaceManager.createEmployee(params.name, params.description, params.profile_json, params.rules)
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_UPDATE, (params: EmployeeUpdateParams) => {
    const { id, ...data } = params
    const result = workspaceManager.updateEmployee(id, data)
    // 员工配置变更后清除 Agent 缓存，避免使用过期的 system prompt / 配置
    if (result) {
      try { EmployeeAgentService.getInstance().clearAgentCache(id) } catch { /* ignore */ }
    }
    return result
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_DELETE, (params: EmployeeDeleteParams): EmployeeDeleteResult => {
    // 注册员工（内置/插件）只读，禁止删除
    if (EmployeeRegistryService.getInstance().isRegistered(params.id)) return { ok: false, transferred: 0 }
    let transferred = 0
    const action = params.conversation_action || 'keep'
    if (action === 'transfer') {
      // 转移对话历史到目标员工（含任务工作区迁移），再删除员工
      if (!params.transfer_to_employee_id || params.transfer_to_employee_id === params.id) return { ok: false, transferred: 0 }
      transferred = workspaceManager.transferConversations(params.id, params.transfer_to_employee_id)
    } else if (action === 'delete') {
      // 删除对话历史（清理授权缓存 + 插件关联记录，与 CONVERSATION_DELETE_ALL 一致）
      deleteAllConversationsOfEmployee(workspaceManager, params.id)
      // 对话删除后清理由该员工独占引用的附件文件
      try { AttachmentService.getInstance().scheduleOrphanPrune() } catch { /* ignore */ }
    }
    const ok = workspaceManager.deleteEmployee(params.id, params.delete_workspace || false)
    if (ok) {
      // 删除员工时清除关联的 Agent 缓存
      try { EmployeeAgentService.getInstance().clearAgentCache(params.id) } catch { /* ignore */ }
    }
    return { ok, transferred }
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_DUPLICATE, (params: EmployeeDuplicateParams) => {
    // 另存副本：注册员工（内置/插件）→ 用户员工（DB 落库），副本可自由编辑/删除/导出
    return EmployeeRegistryService.getInstance().duplicateAsUser(params.id)
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_SET_ENABLED, (params: EmployeeSetEnabledParams) => {
    // 启用/禁用开关：注册员工（内置/插件）与 user 员工均生效（KV 持久化）
    return EmployeeRegistryService.getInstance().setEnabled(params.id, params.enabled)
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_SET_MEMORY_ENABLED, (params: EmployeeSetMemoryEnabledParams) => {
    // 记忆开关仅对注册员工（内置/插件）生效（user 员工走 update.memory_enabled）
    return EmployeeRegistryService.getInstance().setMemoryEnabled(params.id, params.enabled)
  })

  safeHandle(IPC_CHANNELS.CONVERSATION_LIST, (params: ConversationListParams) => {
    return workspaceManager.getConversationList(params?.employee_id)
  })

  safeHandle(IPC_CHANNELS.CONVERSATION_LIST_ALL, (params?: ConversationListWithEmployeeParams) => {
    return workspaceManager.getAllConversationsWithEmployee(params)
  })

  safeHandle(IPC_CHANNELS.CONVERSATION_GET, (id: string) => {
    const conv = workspaceManager.getConversationWithMessages(id)
    if (!conv) return conv
    // 大任务会话只回传渲染所需视图：已完成委托的子过程按需拉取，避免十几 MB JSON 阻塞渲染进程
    return { ...conv, messages_json: getCompactMessagesJson(id, conv.messages_json || '[]') }
  })

  safeHandle(IPC_CHANNELS.CONVERSATION_OPEN_VIEW, (params: { id: string; limit?: number }) => {
    const conv = workspaceManager.getConversationMeta(params?.id)
    if (!conv) return null
    const page = workspaceManager.getConversationMessagesPage(params.id, params.limit ?? 40)
    compactMessagesForView(page.messages)
    const { messages_json: _omit, ...meta } = conv as any
    return { conversation: meta, ...page }
  })

  safeHandle(IPC_CHANNELS.CONVERSATION_LOAD_OLDER, (params: { id: string; before_seq: number; limit?: number }) => {
    if (!params?.id || params.before_seq === undefined) return { messages: [], total: 0, hasOlder: false, oldestSeq: null }
    const page = workspaceManager.getConversationMessagesPage(params.id, params.limit ?? 40, params.before_seq)
    compactMessagesForView(page.messages)
    return page
  })

  safeHandle(IPC_CHANNELS.CONVERSATION_GET_MESSAGES, (id: string) => {
    const messages = workspaceManager.getConversationMessages(id)
    compactMessagesForView(messages)
    return { messages, total: messages.length }
  })

  safeHandle(IPC_CHANNELS.CONVERSATION_APPEND_MESSAGE, (params: { id: string; message: any; last_message_at?: number }) => {
    if (!params?.id || !params?.message?.id) return { ok: false }
    const seq = workspaceManager.appendConversationMessage(params.id, params.message)
    if (params.last_message_at !== undefined) {
      workspaceManager.updateConversation(params.id, { last_message_at: params.last_message_at })
      // 首条消息落库后会话才进入任务列表（message_count > 0），且活跃时间决定排序：
      // 必须广播并携带活跃时间，任务列表据此立即置顶，不必等回复结束
      broadcastToRenderers(IPC_CHANNELS.CONVERSATION_CHANGED, { id: params.id, action: 'update', last_message_at: params.last_message_at })
    }
    return { ok: true, seq }
  })

  safeHandle(IPC_CHANNELS.CONVERSATION_UPSERT_MESSAGE, (params: { id: string; message: any; last_message_at?: number }) => {
    if (!params?.id || !params?.message?.id) return { ok: false }
    const seq = workspaceManager.upsertConversationMessage(params.id, params.message)
    if (params.last_message_at !== undefined) {
      workspaceManager.updateConversation(params.id, { last_message_at: params.last_message_at })
      broadcastToRenderers(IPC_CHANNELS.CONVERSATION_CHANGED, { id: params.id, action: 'update', last_message_at: params.last_message_at })
    }
    return { ok: true, seq }
  })

  safeHandle(IPC_CHANNELS.CONVERSATION_GET_ARTIFACTS, (id: string) => {
    if (!id) return []
    return workspaceManager.getConversationArtifacts(id)
  })

  safeHandle(IPC_CHANNELS.CONVERSATION_GET_DELEGATION_DETAIL, (params: { conversation_id: string; message_id: string; segment_id: string }) => {
    if (!params?.conversation_id || !params?.message_id || !params?.segment_id) return { subSegments: [] }
    const message = workspaceManager.getConversationMessage(params.conversation_id, params.message_id)
    if (!message) return { subSegments: [] }
    return { subSegments: findSegmentSubSegments([message], params.message_id, params.segment_id) || [] }
  })

  safeHandle(IPC_CHANNELS.CONVERSATION_CREATE, (params: ConversationCreateParams) => {
    const isCustomWorkspace = params.workspace_mode === 'custom'
    const conv = workspaceManager.createConversation(
      params.employee_id,
      params.skill_id,
      params.title,
      params.minimal_mode,
      undefined,
      // 复用已有工作区（分支任务）与用户指定目录互斥
      isCustomWorkspace ? undefined : params.workspace_path,
      isCustomWorkspace ? params.workspace_path : undefined,
    )
    broadcastToRenderers(IPC_CHANNELS.CONVERSATION_CHANGED, { id: conv.id, action: 'create' })
    return conv
  })

  safeHandle(IPC_CHANNELS.CONVERSATION_UPDATE, (params: { id: string; title?: string; messages_json?: string; message_count?: number; status?: string; minimal_mode?: boolean; last_message_at?: number; employee_id?: string; context_stats_json?: string; default_model_json?: string; collection_ids_json?: string }) => {
    const { id, ...data } = params
    // 消息全量写入由行存储处理：按消息 id 还原裁剪视图外置的子过程后再落库
    const ok = workspaceManager.updateConversation(id, data)
    // 只有影响任务列表展示的字段变更才广播：流式过程中每个 chunk 也会 update（写入 messages_json），
    // 若全部广播会让各窗口持续重拉列表
    if (ok && (data.title !== undefined || data.last_message_at !== undefined || data.employee_id !== undefined)) {
      broadcastToRenderers(IPC_CHANNELS.CONVERSATION_CHANGED, {
        id,
        action: 'update',
        ...(data.last_message_at !== undefined ? { last_message_at: data.last_message_at } : {}),
      })
    }
    return ok
  })

  safeHandle(IPC_CHANNELS.CONVERSATION_DELETE, (id: string) => {
    // 删除前先收集所有子会话 ID（含自身），用于清理授权缓存
    const allConvIds = workspaceManager.getChildConversationIds(id)
    // 删除前收集该批会话引用的附件（候选），删除后清理无引用的附件文件
    const attachmentCandidates = AttachmentService.getInstance().collectRefsForConversations(allConvIds)
    const result = workspaceManager.deleteConversation(id)
    if (result.ok) {
      // 清理该会话及其所有子会话的 allowAlways 授权缓存，避免授权残留
      for (const cid of allConvIds) {
        UnifiedInteractionService.getInstance().clearAllowedSources(cid)
        FilePermissionService.getInstance().clearAuthorizations(cid)
      }
      // 终止该会话及其子会话启动的后台终端任务，避免进程成为孤儿
      try { BackgroundShellService.getInstance().killForOwners(allConvIds) } catch { /* ignore */ }
      // 引用清理需全表扫描消息，延迟合并执行，避免拖慢删除响应
      try { AttachmentService.getInstance().schedulePruneRefs(attachmentCandidates) } catch { /* ignore */ }
      // 同步通知插件清理关联数据（如自动化执行历史：conversation 删除 → run 记录删除）
      try { PluginHostService.getInstance().notifyConversationDeleted(id) } catch { /* ignore */ }
      broadcastToRenderers(IPC_CHANNELS.CONVERSATION_CHANGED, { id, action: 'delete' })
    }
    return result
  })

  safeHandle(IPC_CHANNELS.CONVERSATION_DELETE_ALL, (employeeId: string) => {
    // 收集该员工下所有顶层会话及其子会话，清理授权缓存和自动化历史关联记录
    deleteAllConversationsOfEmployee(workspaceManager, employeeId)
    const result = workspaceManager.deleteAllConversations(employeeId)
    try { AttachmentService.getInstance().scheduleOrphanPrune() } catch { /* ignore */ }
    broadcastToRenderers(IPC_CHANNELS.CONVERSATION_CHANGED, { id: employeeId, action: 'delete-all' })
    return result
  })

  safeHandle(IPC_CHANNELS.CONVERSATION_SEARCH_GLOBAL, (params: ConversationSearchParams) => {
    return workspaceManager.searchConversationsGlobal({
      query: params.query,
      employeeIds: params.employee_ids,
      limit: params.limit,
    })
  })

  // 需要事件回调推送进度，保留 ipcMain.handle + try-catch
  ipcMain.handle(IPC_CHANNELS.EMPLOYEE_PROFILE_ANALYZE, async (event, params: EmployeeProfileAnalyzeParams) => {
    try {
      const result = await profilingService.analyzeForEmployee(
        'new',
        params.collection_ids,
        params.provider_id,
        params.model_id,
        params.additional_context,
        params.context_file,
        (data) => {
          event.sender.send(IPC_CHANNELS.EMPLOYEE_PROFILE_PROGRESS, data)
        }
      )
      return { success: true, profile: result.profile, analysisMethod: result.analysisMethod, warning: result.error, messages: result.messages }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      }
    }
  })

  ipcMain.handle(IPC_CHANNELS.EMPLOYEE_PROFILE_REFINE, async (event, params: EmployeeProfileRefineParams) => {
    try {
      const result = await profilingService.refineProfileForEmployee(
        params.previous_messages,
        params.previous_profile as any,
        params.feedback,
        params.provider_id,
        params.model_id,
        (data) => {
          event.sender.send(IPC_CHANNELS.EMPLOYEE_PROFILE_PROGRESS, data)
        }
      )
      return { success: true, profile: result.profile, messages: result.messages, warning: result.error }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      }
    }
  })

  // 用 LLM 根据名称、规则、工具与技能生成简短描述（结果由前端填入表单确认）
  ipcMain.handle(IPC_CHANNELS.EMPLOYEE_GENERATE_DESCRIPTION, async (_, params: EmployeeGenerateDescriptionParams) => {
    try {
      return await profilingService.generateEmployeeDescription(params)
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      }
    }
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_EXPORT_CONFIG, (params: EmployeeExportConfigParams) => {
    return employeeExportService.exportConfig(params.employee_id, params.export_path)
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_IMPORT_CONFIG, (params: EmployeeImportConfigParams) => {
    return employeeExportService.importConfig(params.import_path, params.conflict_strategy)
  })

  // 需要事件回调推送进度，保留 ipcMain.handle；try-catch 兜底确保返回统一错误协议
  ipcMain.handle(IPC_CHANNELS.EMPLOYEE_EXPORT_PACKAGE, async (event, params: EmployeeExportPackageParams) => {
    try {
      return await employeeExportService.exportPackage(
        params.employee_id,
        params.export_path,
        (stage, detail) => {
          if (!event.sender.isDestroyed()) {
            event.sender.send(IPC_CHANNELS.EMPLOYEE_EXPORT_PROGRESS, { employee_id: params.employee_id, stage, detail })
          }
        }
      )
    } catch (error: any) {
      return { success: false, error: error?.message || String(error) }
    }
  })

  ipcMain.handle(IPC_CHANNELS.EMPLOYEE_IMPORT_PACKAGE, async (event, params: EmployeeImportPackageParams) => {
    try {
      return await employeeExportService.importPackage(
        params.import_path,
        params.conflict_strategy,
        (stage, detail) => {
          if (!event.sender.isDestroyed()) {
            event.sender.send(IPC_CHANNELS.EMPLOYEE_IMPORT_PROGRESS, { stage, detail })
          }
        }
      )
    } catch (error: any) {
      return { success: false, error: error?.message || String(error) }
    }
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_MEMORY_LIST, (params: EmployeeMemoryListParams) => {
    const bucket = memoryBucket(params)
    return bucket.scope === 'global' ? memoryService.listGlobalMemories() : memoryService.listMemories(bucket.employeeId ?? '')
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_MEMORY_CREATE, (params: EmployeeMemoryCreateParams) => {
    return memoryService.createMemory(params)
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_MEMORY_UPDATE, (params: EmployeeMemoryUpdateParams) => {
    const { id, ...data } = params
    return memoryService.updateMemory(id, data)
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_MEMORY_DELETE, (id: string) => {
    return memoryService.deleteMemory(id)
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_MEMORY_TOGGLE_PIN, (id: string) => {
    return memoryService.togglePin(id)
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_MEMORY_SEARCH, (params: EmployeeMemorySearchParams) => {
    return memoryService.searchScopeMemories(memoryBucket(params), params.query, params.limit)
  })

  // 业务语义错误返回 { success: false, error }，与 safeHandle 的 { error } 不同，保留原 try-catch
  ipcMain.handle(IPC_CHANNELS.EMPLOYEE_MEMORY_EXTRACT, async (_, params: EmployeeMemoryExtractParams) => {
    try {
      // 前端可能未传 model_id，统一用 resolveEmployeeLLM 解析
      let providerId = params.provider_id
      let modelId = params.model_id
      if (!providerId || !modelId?.trim()) {
        const resolved = await MemoryRefinementService.getInstance().resolveEmployeeLLM()
        if (!resolved) {
          return { success: false, error: 'NO_LLM_PROVIDER' }
        }
        providerId = resolved.providerId
        modelId = resolved.modelId
      }
      const result = await memoryService.extractMemoriesFromConversation(
        params.employee_id,
        params.messages,
        providerId,
        modelId,
        params.conversation_id
      )
      return { success: true, memories: result }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      }
    }
  })

  ipcMain.handle(IPC_CHANNELS.EMPLOYEE_MEMORY_CONSOLIDATE, async (_, params: EmployeeMemoryConsolidateParams) => {
    try {
      // 前端可能未传 model_id（旧版调用方或 provider.model 为空），统一用 resolveEmployeeLLM 解析
      let providerId = params.provider_id
      let modelId = params.model_id
      if (!providerId || !modelId?.trim()) {
        const resolved = await MemoryRefinementService.getInstance().resolveEmployeeLLM()
        if (!resolved) {
          return { success: false, error: 'NO_LLM_PROVIDER' }
        }
        providerId = resolved.providerId
        modelId = resolved.modelId
      }
      const result = await memoryService.consolidateMemories(
        params.scope === 'global' ? { scope: 'global' } : (params.employee_id ?? ''),
        providerId,
        modelId
      )
      return { success: true, ...result }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      }
    }
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_MEMORY_STATS, (params: EmployeeMemoryStatsParams) => {
    return memoryService.getMemoryStats(memoryBucket(params))
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_MEMORY_LIST_TRASH, (params: EmployeeMemoryListParams) => {
    return memoryService.listTrashedMemories(memoryBucket(params))
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_MEMORY_RESTORE, (id: string) => {
    return memoryService.restoreMemory(id)
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_MEMORY_PURGE, (id: string) => {
    return memoryService.purgeMemory(id)
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_MEMORY_EMPTY_TRASH, (params: EmployeeMemoryListParams) => {
    return memoryService.emptyTrash(memoryBucket(params))
  })

  ipcMain.handle(IPC_CHANNELS.EMPLOYEE_MEMORY_EXTRACT_CONVERSATION, async (_, params: EmployeeMemoryExtractConversationParams) => {
    try {
      const result = await MemoryRefinementService.getInstance().extractManually(params.conversation_id)
      return result
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
    }
  })

  // ---------------------------------------------------------------- 分层记忆

  safeHandle(IPC_CHANNELS.EMPLOYEE_MEMORY_ENTITY_LIST, (params: MemoryEntityListParams) => {
    return MemoryEntityService.getInstance().listEntities(params?.employee_id, params?.limit ?? 50, params?.type)
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_MEMORY_ENTITY_GET, (id: MemoryEntityGetParams | string) => {
    const entityId = typeof id === 'string' ? id : id?.id
    return entityId ? MemoryEntityService.getInstance().getEntity(entityId) : null
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_MEMORY_ENTITY_CREATE, (params: MemoryEntityCreateParams) => {
    return MemoryEntityService.getInstance().upsertEntity({
      type: params.type ?? 'project',
      name: params.name,
      aliases: params.aliases,
      summary: params.summary,
      status: params.status,
      employeeId: params.employee_id,
      scope: params.employee_id ? 'employee' : 'user',
    })
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_MEMORY_ENTITY_UPDATE, (params: MemoryEntityUpdateParams) => {
    const { id, ...data } = params
    return MemoryEntityService.getInstance().updateEntity(id, data)
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_MEMORY_ENTITY_DELETE, (id: string) => {
    return MemoryEntityService.getInstance().deleteEntity(id)
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_MEMORY_ENTITY_MERGE, (params: MemoryEntityMergeParams) => {
    const entityService = MemoryEntityService.getInstance()
    const merged = entityService.mergeEntities(params?.source_id, params?.target_id)
    return merged || null
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_MEMORY_PROJECT_BRIEF, (params: MemoryProjectBriefParams) => {
    const entityService = MemoryEntityService.getInstance()
    const resolved = entityService.resolveEntity(params.name_or_id, params.employee_id)
    if (!resolved.entity) {
      return { entity: null, candidates: resolved.candidates, brief: null }
    }
    return {
      entity: resolved.entity,
      candidates: [],
      brief: entityService.getProjectBrief(resolved.entity.id) ?? null,
    }
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_MEMORY_PROFILE_GET, (params?: MemoryProfileGetParams) => {
    return MemoryProfileService.getInstance().getProfile(params?.employee_id)
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_MEMORY_PROFILE_UPDATE, (params: MemoryProfileUpdateParams) => {
    return MemoryProfileService.getInstance().saveProfile((params?.sections || {}) as any, params?.employee_id)
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_MEMORY_CARD_LIST, (params: MemoryCardListParams) => {
    return ConversationCardService.getInstance().listCards(params?.employee_id, params?.limit ?? 20)
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_MEMORY_CARD_DELETE, (params: MemoryCardDeleteParams) => {
    return ConversationCardService.getInstance().deleteCard(params.conversation_id)
  })

  ipcMain.handle(IPC_CHANNELS.EMPLOYEE_MEMORY_CARDS_BACKFILL, async (_, params: MemoryCardsBackfillParams) => {
    try {
      const result = await MemoryRefinementService.getInstance().backfillConversationCards(params?.limit ?? 10)
      return { success: true, ...result }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
    }
  })

  ipcMain.handle(IPC_CHANNELS.EMPLOYEE_MEMORY_PROFILE_REFRESH, async (_, params: MemoryProfileRefreshParams) => {
    try {
      let providerId = params?.provider_id
      let modelId = params?.model_id
      if (!providerId) {
        const resolved = await MemoryRefinementService.getInstance().resolveEmployeeLLM()
        providerId = resolved?.providerId
        modelId = resolved?.modelId
      }
      if (!providerId) return { success: false, error: 'NO_LLM_PROVIDER' }
      const profile = await MemoryProfileService.getInstance().refreshProfile(providerId, modelId, params?.employee_id)
      return { success: true, profile }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
    }
  })

  ipcMain.handle(IPC_CHANNELS.EMPLOYEE_MEMORY_CARD_GENERATE, async (_, params: MemoryCardGenerateParams) => {
    try {
      let providerId = params?.provider_id
      let modelId = params?.model_id
      if (!providerId) {
        const resolved = await MemoryRefinementService.getInstance().resolveEmployeeLLM().catch(() => null)
        providerId = resolved?.providerId
        modelId = resolved?.modelId
      }
      const card = await ConversationCardService.getInstance().generateForConversation(
        params.conversation_id,
        providerId,
        modelId,
      )
      return card ? { success: true, card } : { success: false, error: 'NO_MESSAGES' }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
    }
  })

  ipcMain.handle(IPC_CHANNELS.EMPLOYEE_MEMORY_WORK_LOG, async (_, params: MemoryWorkLogParams) => {
    try {
      let providerId = params?.provider_id
      let modelId = params?.model_id
      if (params?.use_llm !== false && !providerId) {
        const resolved = await MemoryRefinementService.getInstance().resolveEmployeeLLM().catch(() => null)
        providerId = resolved?.providerId
        modelId = resolved?.modelId
      }
      const digest = await MemoryProfileService.getInstance().getWorkLog(
        params?.period ?? 'week',
        params?.date,
        providerId,
        modelId,
        params?.employee_id,
      )
      return { success: true, digest }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
    }
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_MEMORY_WORK_LOG_DELETE, (params: MemoryWorkLogDeleteParams) => {
    if (params?.id) return MemoryProfileService.getInstance().deleteWorkLogById(params.id, params?.employee_id)
    return MemoryProfileService.getInstance().deleteWorkLog(params.period, params.date, params?.employee_id)
  })

  safeHandle(IPC_CHANNELS.EMPLOYEE_MEMORY_WORK_LOG_LIST, (params: MemoryWorkLogListParams) => {
    return MemoryProfileService.getInstance().listWorkLogs({
      limit: params?.limit,
      offset: params?.offset,
      employeeId: params?.employee_id,
    })
  })
}
