/**
 * 常驻记忆准入规则（主进程注入与渲染端分组共用）。
 *
 * 常驻块每轮都会进入提示词，因此只收录「几乎每个任务都用得上」的通用信息：
 * - 置顶：用户显式指定，始终常驻（即使与具体项目相关）
 * - 关键：仅限与具体项目/事件无关的通用偏好与硬约束
 * 事实、踩坑、结论多与具体场景绑定，一律按需检索，不占用常驻预算。
 */

/** 关键记忆的置信度下限：证据不足的推断不进入常驻块 */
export const MEMORY_ALWAYS_ON_MIN_CONFIDENCE = 0.8

/** 常驻记忆准入所需的字段子集 */
export interface AlwaysOnMemoryLike {
  is_pinned?: number | boolean
  importance?: string
  memory_type?: string
  entity_id?: string | null
  confidence?: number
  valid_to?: number | null
}

/** 可常驻的通用记忆类型：偏好与硬约束 */
const GENERIC_MEMORY_TYPES = new Set(['preference', 'constraint'])

/** 判断一条记忆是否可以常驻注入 */
export function isAlwaysOnEligible(
  memory: AlwaysOnMemoryLike,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  if (typeof memory.valid_to === 'number' && memory.valid_to > 0 && memory.valid_to <= nowSeconds) return false
  if (memory.is_pinned) return true
  if (memory.importance !== 'critical') return false
  if (memory.entity_id) return false
  if (!GENERIC_MEMORY_TYPES.has(memory.memory_type || 'fact')) return false
  if (typeof memory.confidence === 'number' && memory.confidence < MEMORY_ALWAYS_ON_MIN_CONFIDENCE) return false
  return true
}
