import type { ToolDefinition, ToolCallResult, ToolHandlerContext, ToolPermission } from './types'
import UnifiedInteractionService from '../../unified-interaction.service'
import mainUiI18n from '../../ui-i18n.service'
import { createLogger } from '../../logger'

const logger = createLogger('ToolPermission')

/**
 * 工具权限策略（单一事实来源）：
 * - 声明级别：工具通过 `permission` 声明 safe / requires_confirmation / dangerous，未声明按 safe 处理
 *   （内置工具默认安全；插件/技能等外部来源未声明时打警告，但不改变既有行为，避免插件工具每次调用都弹窗）
 * - 自授权工具（selfAuthorized）：handler 内部已统一经 FilePermissionService 判定（区内放行、
 *   区外/敏感路径弹窗），前置门不再重复弹窗，避免双重确认
 *
 * 执行路径有两条，但都源自本文件的策略：
 *   1) 前置门 ToolPermissionGate（挂在 ToolDispatcher，先于所有中间件，含插件中间件，不可绕过）
 *      —— 负责工具级确认（如 run_skill_script）
 *   2) FilePermissionService —— 负责路径/脚本级确认（敏感路径强制逐次确认）
 */

/** 未声明 permission 时的来源默认级别 */
function defaultPermissionBySource(_source: ToolDefinition['source']): ToolPermission {
  return 'safe'
}

export function resolveToolPermission(tool: ToolDefinition): ToolPermission {
  return tool.permission ?? defaultPermissionBySource(tool.source)
}

/** 注册时校验：外部来源（插件/技能）未声明 permission 时提示，属声明缺失而非运行时错误 */
export function warnUndeclaredPermission(tool: ToolDefinition): void {
  if (tool.permission) return
  if (tool.source === 'plugin' || tool.source === 'skill' || tool.source === 'dynamic') {
    logger.warn(`工具 "${tool.name}"（来源 ${tool.source}）未声明 permission，按 safe 处理；涉及副作用请显式声明`)
  }
}

/**
 * 前置权限门：在 ToolDispatcher.dispatch 中先于中间件链执行，
 * 返回非 null 即短路本次调用（拒绝）。返回 null 表示放行。
 */
export interface ToolPermissionGate {
  check(tool: ToolDefinition, args: Record<string, any>, context?: ToolHandlerContext): Promise<ToolCallResult | null>
}

export function createToolPermissionGate(): ToolPermissionGate {
  return {
    async check(tool) {
      const level = resolveToolPermission(tool)
      if (level === 'safe' || tool.selfAuthorized) return null

      let response
      try {
        response = await UnifiedInteractionService.getInstance().request({
          type: 'confirm',
          title: mainUiI18n.t('toolConfirmTitle'),
          message: mainUiI18n.t('toolConfirmMessage', { name: tool.title || tool.name }),
          danger: true,
          source: `security:tool:${tool.name}`,
        })
      } catch {
        return { success: false, error: `工具 "${tool.name}" 的授权确认失败，调用已取消`, toolName: tool.name }
      }

      if (response.cancelled || response.confirmed !== true) {
        return {
          success: false,
          error: `用户未授权执行工具 "${tool.name}"${response.timedOut ? '（等待确认超时）' : ''}，调用已取消`,
          toolName: tool.name,
        }
      }
      return null
    },
  }
}
