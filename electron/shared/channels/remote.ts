export const REMOTE_CHANNELS = {
  // A 端远程访问管理（本机窗口设置页）
  REMOTE_GET_STATUS: 'remote:get-status',
  REMOTE_SET_ENABLED: 'remote:set-enabled',
  REMOTE_GENERATE_PAIRING: 'remote:generate-pairing',
  REMOTE_SET_FIXED_PAIR_CODE: 'remote:set-fixed-pair-code',
  REMOTE_CLEAR_FIXED_PAIR_CODE: 'remote:clear-fixed-pair-code',
  REMOTE_LIST_DEVICES: 'remote:list-devices',
  REMOTE_REVOKE_DEVICE: 'remote:revoke-device',
  REMOTE_DELETE_DEVICE: 'remote:delete-device',
  REMOTE_REVOKE_ALL_DEVICES: 'remote:revoke-all-devices',
  REMOTE_DISCONNECT_ALL: 'remote:disconnect-all',
  REMOTE_LIST_AUDIT: 'remote:list-audit',
  REMOTE_GET_POLICY: 'remote:get-policy',
  REMOTE_SET_POLICY: 'remote:set-policy',
} as const

export type RemoteConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'error'

export interface RemotePolicy {
  /** 严格模式：拒绝“始终允许/本轮不再提醒”、禁止高危通道，默认开启 */
  strict: boolean
  /** 允许远程使用的高危通道（elevated），仅在 strict=false 或显式加入时生效 */
  allowElevated: string[]
}

export interface RemotePairingInfo {
  code: string
  expiresAt: number
}

export interface RemoteSessionSummary {
  sessionId: string
  deviceId: string
  deviceName: string
  address: string
  connectedAt: number
  appVersion?: string
}

export interface RemoteStatus {
  enabled: boolean
  running: boolean
  port: number
  addresses: string[]
  fingerprint: string
  pairing: RemotePairingInfo | null
  /** 是否已设置固定配对码（启用后以固定配对码登录，不再生成一次性配对码） */
  fixedPairCodeSet: boolean
  sessions: RemoteSessionSummary[]
  policy: RemotePolicy
  error?: string
}

export interface RemoteSetEnabledParams {
  enabled: boolean
  port?: number
}

export interface RemoteDeviceInfo {
  id: string
  name: string
  createdAt: number
  lastSeenAt: number | null
  lastIp: string
  revokedAt: number | null
  /** 设备登录凭证过期时间（unix 秒） */
  expiresAt: number | null
  /** 配对时的浏览器 User-Agent，用于识别设备 */
  userAgent: string
}

export interface RemoteAuditEntry {
  id: number
  deviceId: string
  sessionId: string
  kind: string
  channel: string
  summary: string
  createdAt: number
}

/** 浏览器直连会话上下文（用于标题栏连接状态显示） */
export interface RemoteWindowContext {
  connectionId: string
  name: string
  address: string
  state: RemoteConnectionState
  hostName?: string
  hostVersion?: string
  error?: string
}
