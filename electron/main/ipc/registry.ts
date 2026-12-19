import { ipcMain } from 'electron'

type IpcListener = (event: any, ...args: any[]) => any

const handleMap = new Map<string, IpcListener>()
const listenerMap = new Map<string, IpcListener[]>()
let patched = false

/**
 * 拦截 ipcMain.handle / ipcMain.on 的注册，把本地 handler 同时登记到内存表，
 * 供远程网关复用同一份分发逻辑（避免为远程复制业务实现）。
 * 必须在任何 handler 注册之前调用：main/index.ts 顶部 import 本模块即触发。
 */
function patchIpcMain(): void {
  if (patched) return
  patched = true
  const ipc = ipcMain as any
  const rawHandle = ipc.handle.bind(ipcMain)
  const rawOn = ipc.on.bind(ipcMain)
  ipc.handle = (channel: string, listener: IpcListener) => {
    handleMap.set(channel, listener)
    return rawHandle(channel, listener)
  }
  ipc.on = (channel: string, listener: IpcListener) => {
    const list = listenerMap.get(channel) ?? []
    list.push(listener)
    listenerMap.set(channel, list)
    return rawOn(channel, listener)
  }
}

patchIpcMain()

export function getRegisteredHandleChannels(): string[] {
  return Array.from(handleMap.keys())
}

export function hasHandleHandler(channel: string): boolean {
  return handleMap.has(channel)
}

/**
 * 以合成 sender（RemoteSessionSink）调用已注册的 invoke handler。
 * 返回结构与 IPC 本地调用保持一致：业务错误留在 data（例如 { error }），
 * 仅未注册通道或 handler 抛异常时走 ok=false。
 */
export async function invokeRemoteChannel(
  channel: string,
  args: unknown[],
  sender: any,
): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  const handler = handleMap.get(channel)
  if (!handler) return { ok: false, error: 'REMOTE_NO_HANDLER' }
  try {
    const data = await handler({ sender }, ...args)
    return { ok: true, data }
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) }
  }
}

/** 以合成 sender 调用 ipcMain.on 注册的 fire-and-forget 监听 */
export function fireRemoteChannel(channel: string, args: unknown[], sender: any): boolean {
  const list = listenerMap.get(channel)
  if (!list || list.length === 0) return false
  for (const listener of list) {
    try {
      listener({ sender }, ...args)
    } catch {
      /* 单个监听异常不影响其他监听 */
    }
  }
  return true
}
