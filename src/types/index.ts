export type {
  Employee,
  EmployeeSource,
  Skill,
  Conversation,
  ParseResult,
  LLMProviderType,
  LLMApiFormat,
  LLMModelCategory,
  LLMModelConfig,
  LLMProvider,
  GeneratedFileInfo,
  ThinkingLevel,
  EmployeeDelegationConfig,
} from '../../electron/shared/types'

export { parseEmployeeDelegation } from '../../electron/shared/types'

export interface Message {
  id: string
  role: 'user' | 'assistant' | 'system'
  content: string
  timestamp: number
  isStreaming?: boolean
  isError?: boolean
  /** 共享主会话的消息来源：main / secretary / feishu（缺省按 main） */
  source?: 'main' | 'secretary' | 'feishu'
}
