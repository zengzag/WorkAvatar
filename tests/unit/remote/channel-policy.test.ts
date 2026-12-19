import { describe, it, expect } from 'vitest'
import { IPC_CHANNELS } from '../../../electron/shared/ipc-channels'
import {
  CHANNEL_POLICY,
  getChannelPolicy,
  REMOTE_EVENT_ALLOWLIST,
  REMOTE_LOCAL_OVERRIDES,
} from '../../../electron/shared/remote/channel-policy'

describe('channel-policy', () => {
  it('所有 IPC 通道都有明确分级', () => {
    for (const channel of Object.values(IPC_CHANNELS)) {
      expect(['local', 'deny', 'read', 'write', 'elevated']).toContain(
        (CHANNEL_POLICY as Record<string, string>)[channel],
      )
    }
    expect(getChannelPolicy('not-exist:channel')).toBe('deny')
  })

  it('高危与本地管理通道不会被远程直接调用', () => {
    const mustNotBeRemote = [
      IPC_CHANNELS.APP_CLEAR_ALL_DATA,
      IPC_CHANNELS.APP_RESTART,
      IPC_CHANNELS.PATH_SET_DATA_DIR,
      IPC_CHANNELS.PLUGIN_IMPORT,
      IPC_CHANNELS.RUNTIME_ENV_INSTALL,
      IPC_CHANNELS.MCP_ADD,
      IPC_CHANNELS.KMS_MCP_START,
      IPC_CHANNELS.SKILL_REGISTRY_INSTALL,
      IPC_CHANNELS.REMOTE_SET_ENABLED,
    ]
    for (const ch of mustNotBeRemote) {
      const policy = getChannelPolicy(ch)
      expect(['local', 'deny', 'elevated']).toContain(policy)
    }
    expect(getChannelPolicy(IPC_CHANNELS.REMOTE_SET_ENABLED)).toBe('local')
    expect(getChannelPolicy(IPC_CHANNELS.PLUGIN_IMPORT)).toBe('elevated')
  })

  it('核心任务/数据通道允许远程访问', () => {
    expect(getChannelPolicy(IPC_CHANNELS.EMPLOYEE_CHAT_STREAM)).toBe('write')
    expect(getChannelPolicy(IPC_CHANNELS.CONVERSATION_OPEN_VIEW)).toBe('read')
    expect(getChannelPolicy(IPC_CHANNELS.EMPLOYEE_LIST)).toBe('read')
    expect(getChannelPolicy(IPC_CHANNELS.TERMINAL_EXEC)).toBe('write')
    expect(getChannelPolicy(IPC_CHANNELS.INTERACTION_RESPONSE)).toBe('write')
  })

  it('事件白名单只包含服务端推送通道，且都存在于 IPC_CHANNELS', () => {
    const all = new Set<string>(Object.values(IPC_CHANNELS))
    const mustHave = [
      IPC_CHANNELS.LLM_CHAT_CHUNK,
      IPC_CHANNELS.LLM_CHAT_DONE,
      IPC_CHANNELS.AGENT_TOOL_CALL,
      IPC_CHANNELS.AGENT_RUN_EVENT,
      IPC_CHANNELS.INTERACTION_REQUEST,
      IPC_CHANNELS.INTERACTION_DISMISS,
      IPC_CHANNELS.TERMINAL_EVENT,
      IPC_CHANNELS.PLUGIN_EVENT,
      IPC_CHANNELS.CONVERSATION_CHANGED,
    ]
    for (const ch of mustHave) {
      expect(REMOTE_EVENT_ALLOWLIST.has(ch)).toBe(true)
      expect(all.has(ch)).toBe(true)
    }
    // 本机事件、请求类通道不得进入事件白名单
    expect(REMOTE_EVENT_ALLOWLIST.has(IPC_CHANNELS.WINDOW_ON_MAXIMIZED_CHANGE)).toBe(false)
    expect(REMOTE_EVENT_ALLOWLIST.has(IPC_CHANNELS.SECRETARY_OPEN_TASK)).toBe(false)
    expect(REMOTE_EVENT_ALLOWLIST.has(IPC_CHANNELS.EMPLOYEE_CHAT_STREAM)).toBe(false)
  })

  it('远程本地兜底覆盖返回值保持 UI 期望类型', () => {
    expect(REMOTE_LOCAL_OVERRIDES[IPC_CHANNELS.TAB_WINDOW_LIST]()).toEqual([])
    expect(REMOTE_LOCAL_OVERRIDES[IPC_CHANNELS.TAB_WINDOW_GET_OWN_TAB]()).toBeNull()
    expect(REMOTE_LOCAL_OVERRIDES[IPC_CHANNELS.APP_SHOW_OPEN_DIALOG]()).toEqual({ canceled: true, filePaths: [] })
    expect(REMOTE_LOCAL_OVERRIDES[IPC_CHANNELS.PATH_GET_DATA_DIR]()).toBe('')
  })
})
