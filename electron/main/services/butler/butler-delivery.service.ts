import { randomUUID } from 'crypto'
import ButlerStoreService from './butler-store.service'
import MemoryRefinementService from '../memory-refinement.service'
import { createPiProvider } from '../agent/llm/pi-provider-factory'
import { createLogger } from '../logger'
import type { ButlerJob, ButlerMessage } from '../../../shared/channels/butler'

const logger = createLogger('ButlerDelivery')

const MAX_RUN_SUMMARY = 2500
const MAX_FALLBACK_CHARS = 4000

/**
 * 管家自动交付：任务终态后生成一条精炼交付消息写入管家线程。
 * 取消的任务不生成交付；生成失败时用模板兜底，保证用户总能看到结果。
 */
class ButlerDeliveryService {
  private static instance: ButlerDeliveryService
  private store = ButlerStoreService.getInstance()
  private delivering = new Set<string>()
  private queue: Promise<void> = Promise.resolve()
  private emitted: ((message: ButlerMessage) => void) | null = null

  static getInstance(): ButlerDeliveryService {
    if (!ButlerDeliveryService.instance) {
      ButlerDeliveryService.instance = new ButlerDeliveryService()
    }
    return ButlerDeliveryService.instance
  }

  setEmitter(emitter: (message: ButlerMessage) => void): void {
    this.emitted = emitter
  }

  enqueue(job: ButlerJob): void {
    if (!job || job.delivered || job.status === 'cancelled') return
    if (this.delivering.has(job.id)) return
    this.delivering.add(job.id)
    this.queue = this.queue
      .then(() => this.deliver(job.id))
      .catch((err: any) => logger.warn(`交付任务单失败 ${job.id}:`, err?.message || err))
      .finally(() => { this.delivering.delete(job.id) })
  }

  private async deliver(jobId: string): Promise<void> {
    const job = this.store.getJob(jobId)
    if (!job || job.delivered || job.status === 'cancelled') return
    const runs = this.store.listJobRuns(jobId)

    let content = ''
    try {
      content = await this.generate(job, runs)
    } catch (err: any) {
      logger.warn(`生成交付消息失败 ${jobId}:`, err?.message || err)
    }
    if (!content.trim()) content = this.buildFallback(job, runs)

    const message = this.store.appendMessage({
      id: `bmsg_${randomUUID()}`,
      turnId: job.originTurnId,
      role: 'assistant',
      kind: 'delivery',
      content: content.trim(),
      jobId: job.id,
      meta: {
        title: job.title,
        status: job.status,
        deliverables: job.deliverables,
      },
    })
    this.store.updateJob(job.id, { delivered: true })
    try { this.emitted?.(message) } catch { /* ignore */ }
  }

  private async generate(job: ButlerJob, runs: ReturnType<ButlerStoreService['listJobRuns']>): Promise<string> {
    const model = await this.resolveModel()
    if (!model) return ''
    const provider = await createPiProvider(model.providerId, model.modelId)
    if (!provider) return ''

    const runBlocks = runs.map((run) => {
      const body = (run.summary || run.partial || '').trim().slice(0, MAX_RUN_SUMMARY)
      const files = run.files.map(file => `- ${file.path}`).join('\n')
      return [
        `执行者：${run.employeeName}（${run.status}）`,
        body || '(无文字结果)',
        files ? `产物：\n${files}` : '',
        run.error ? `问题：${run.error}` : '',
      ].filter(Boolean).join('\n')
    }).join('\n\n---\n\n')

    const messages = [
      {
        role: 'system' as const,
        content: [
          'You are OneAvatar, the user\'s workspace butler.',
          'A job you dispatched has finished. Write the delivery message the user will read in the chat.',
          'Lead with the outcome in one or two sentences.',
          'Then give the key results per executor and list the deliverable files (absolute paths are fine, keep it short).',
          'If something failed or is partial, say what is missing and offer one concrete next step.',
          'Do not mention tool names, run ids, logs, or your own reasoning.',
          'Keep it under 160 words. Use the language of the user request.',
        ].join('\n'),
      },
      {
        role: 'user' as const,
        content: [
          `Job title: ${job.title}`,
          `User request: ${job.request || '(not recorded)'}`,
          `Job status: ${job.status}`,
          '',
          'Executor results:',
          runBlocks || '(no executor output)',
        ].join('\n'),
      },
    ]

    const result = await provider.chat(messages, [], {
      maxTokens: 900,
      temperature: 0.3,
      logSource: 'butler_delivery',
    })
    return String(result?.content || '').trim()
  }

  private async resolveModel(): Promise<{ providerId: string; modelId?: string } | null> {
    const thread = this.store.getThread()
    if (thread.defaultModel?.providerId) {
      return { providerId: thread.defaultModel.providerId, modelId: thread.defaultModel.modelId }
    }
    try {
      return await MemoryRefinementService.getInstance().resolveEmployeeLLM(['default_model_workbench', 'default_model_memory'])
    } catch {
      return null
    }
  }

  private buildFallback(job: ButlerJob, runs: ReturnType<ButlerStoreService['listJobRuns']>): string {
    const statusText = job.status === 'completed' ? '已完成' : job.status === 'partial' ? '部分完成' : '执行结束'
    const lines = [`任务「${job.title}」${statusText}。`]
    for (const run of runs) {
      const body = (run.summary || run.partial || '').trim()
      if (body) lines.push(`\n${run.employeeName}：${body.slice(0, 1200)}`)
      if (run.error) lines.push(`\n${run.employeeName} 的问题：${run.error}`)
    }
    if (job.deliverables.length > 0) {
      lines.push('\n产物：')
      for (const file of job.deliverables) lines.push(`- ${file.path}`)
    }
    return lines.join('\n').slice(0, MAX_FALLBACK_CHARS)
  }
}

export default ButlerDeliveryService
