import { IPC_CHANNELS } from '../../shared/ipc-channels'
import ButlerChatService from '../services/butler/butler-chat.service'
import { broadcastToRenderers, safeHandle } from './_shared'
import type { ButlerSendParams } from '../../shared/channels/butler'

/** OneAvatar 管家：独立轮次线程、任务单与事件流 */
export function registerButlerHandlers() {
  const service = ButlerChatService.getInstance()
  service.setEventEmitter((event) => broadcastToRenderers(IPC_CHANNELS.BUTLER_EVENT, event))
  service.setUiCommandEmitter((command) => broadcastToRenderers(IPC_CHANNELS.BUTLER_UI_COMMAND, command))
  service.init()

  safeHandle(IPC_CHANNELS.BUTLER_BOOTSTRAP, () => service.bootstrap())
  safeHandle(IPC_CHANNELS.BUTLER_SEND, (params: ButlerSendParams) => service.send(params))
  safeHandle(IPC_CHANNELS.BUTLER_HISTORY, (params?: { beforeSeq?: number; limit?: number }) => service.history(params || {}))
  safeHandle(IPC_CHANNELS.BUTLER_CANCEL_TURN, (turnId: string) => service.cancelTurn(turnId))
  safeHandle(IPC_CHANNELS.BUTLER_DELETE_MESSAGE, (messageId: string) => service.deleteMessage(messageId))
  safeHandle(IPC_CHANNELS.BUTLER_LIST_JOBS, (limit?: number) => service.listJobs(limit))
  safeHandle(IPC_CHANNELS.BUTLER_GET_JOB, (jobId: string) => service.getJob(jobId))
  safeHandle(IPC_CHANNELS.BUTLER_GET_JOB_RUNS, (jobId: string) => service.getJobRuns(jobId))
  safeHandle(IPC_CHANNELS.BUTLER_CANCEL_JOB, (jobId: string) => service.cancelJob(jobId))
  safeHandle(IPC_CHANNELS.BUTLER_ACK_JOB, (jobId: string) => service.ackJob(jobId))
  safeHandle(IPC_CHANNELS.BUTLER_LIST_TASKS, (limit?: number) => service.listTasks(limit))
  safeHandle(IPC_CHANNELS.BUTLER_CANCEL_TASK, (params: { jobId: string; runId: string }) =>
    service.cancelTask(params.jobId, params.runId))
}
