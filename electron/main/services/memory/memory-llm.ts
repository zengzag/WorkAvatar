import { createPiProvider } from '../agent/llm/pi-provider-factory'

/** 记忆后台任务统一 LLM 入口：独立 session 命名空间，避免污染用户会话 */
export async function memoryLlmChat(
  providerId: string,
  modelId: string | undefined,
  prompt: string,
  options: { maxTokens: number; logSource: string; sessionId: string },
): Promise<string> {
  const provider = await createPiProvider(providerId, modelId)
  if (!provider) throw new Error('LLM Provider not found')
  const response = await provider.chat(
    [{ role: 'user', content: prompt }],
    [],
    {
      temperature: 0.3,
      maxTokens: options.maxTokens,
      logSource: options.logSource,
      sessionId: options.sessionId,
    },
  )
  return response.content
}
