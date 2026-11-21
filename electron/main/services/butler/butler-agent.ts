import { BaseAgent } from '../agent/core/base-agent'
import type { AgentRunOptions } from '../agent/core/types'
import { BUTLER_SYSTEM_PROMPT } from './butler.prompt'

/** 管家智能体：BaseAgent 的独立特化，不复用员工提示词与员工配置。 */
export class ButlerAgent extends BaseAgent {
  protected buildSystemPrompt(_options: AgentRunOptions): string {
    return BUTLER_SYSTEM_PROMPT
  }
}
