import { WORKSPACE_CHANNELS } from './workspace'
import { HOST_FS_CHANNELS } from './host-fs'
import { EMPLOYEE_CHANNELS } from './employee'
import { LLM_CHANNELS } from './llm'
import { TOOL_CHANNELS } from './tool'
import { APP_CHANNELS } from './app'
import { KMS_CHANNELS } from './kms'
import { RUNTIME_ENV_CHANNELS } from './runtime-env'
import { MCP_CHANNELS } from './mcp'
import { PLUGIN_CHANNELS } from './plugin'
import { NOTIFY_CHANNELS } from './notification'
import { ATTACHMENT_CHANNELS } from './attachment'
import { SHELL_BG_CHANNELS } from './shell-bg'
import { SUBAGENT_CHANNELS } from './subagent'
import { TERMINAL_CHANNELS } from './terminal'
import { SECRETARY_CHANNELS } from './secretary'
import { REMOTE_CHANNELS } from './remote'
import { BROWSER_CHANNELS } from './browser'

export const IPC_CHANNELS = {
  ...WORKSPACE_CHANNELS,
  ...HOST_FS_CHANNELS,
  ...EMPLOYEE_CHANNELS,
  ...LLM_CHANNELS,
  ...TOOL_CHANNELS,
  ...APP_CHANNELS,
  ...KMS_CHANNELS,
  ...RUNTIME_ENV_CHANNELS,
  ...MCP_CHANNELS,
  ...PLUGIN_CHANNELS,
  ...NOTIFY_CHANNELS,
  ...ATTACHMENT_CHANNELS,
  ...SHELL_BG_CHANNELS,
  ...SUBAGENT_CHANNELS,
  ...TERMINAL_CHANNELS,
  ...SECRETARY_CHANNELS,
  ...REMOTE_CHANNELS,
  ...BROWSER_CHANNELS,
} as const

export * from './workspace'
export * from './host-fs'
export * from './employee'
export * from './llm'
export * from './tool'
export * from './app'
export * from './kms'
export * from './runtime-env'
export * from './mcp'
export * from './plugin'
export * from './notification'
export * from './attachment'
export * from './shell-bg'
export * from './subagent'
export * from './terminal'
export * from './secretary'
export * from './remote'
export * from './browser'
