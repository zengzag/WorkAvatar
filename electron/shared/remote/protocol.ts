export const REMOTE_PROTOCOL_VERSION = 1
export const REMOTE_DEFAULT_PORT = 47820
/** 浏览器访问入口路径：直接访问根路径不返回页面，仅通过该路径进入 */
export const REMOTE_WEB_HOME_PATH = '/WorkAvatar'
/** 断线重连成功后派发给渲染端的页面事件：原地恢复流式状态，无需整页刷新 */
export const REMOTE_RECONNECTED_EVENT = 'wa:remote-reconnected'
/** 浏览器上传进度事件：桥在文件/图片上传过程中派发，供编辑器展示进度 */
export const REMOTE_UPLOAD_PROGRESS_EVENT = 'wa:remote-upload-progress'

/** 帧大小限制：控制帧 8MB，二进制帧由 ws maxPayload 兜底 */
export const REMOTE_MAX_CONTROL_FRAME_BYTES = 8 * 1024 * 1024

export type RemoteFrame =
  | {
      t: 'auth-ack'
      ok: boolean
      error?: string
      hostName?: string
      hostVersion?: string
    }
  | { t: 'req'; id: number; ch: string; args: unknown[] }
  | { t: 'res'; id: number; ok: boolean; data?: unknown; error?: string }
  | { t: 'fire'; ch: string; args: unknown[] }
  | { t: 'event'; ch: string; payload: unknown }
  | { t: 'ping' }
  | { t: 'pong' }

export const REMOTE_ERR = {
  NEED_AUTH: 'REMOTE_NEED_AUTH',
  AUTH_FAILED: 'REMOTE_AUTH_FAILED',
  PAIR_CODE_INVALID: 'REMOTE_PAIR_CODE_INVALID',
  PAIR_CODE_EXPIRED: 'REMOTE_PAIR_CODE_EXPIRED',
  PAIR_LOCKED: 'REMOTE_PAIR_LOCKED',
  FIXED_CODE_WEAK: 'REMOTE_FIXED_CODE_WEAK',
  TOO_MANY_ATTEMPTS: 'REMOTE_TOO_MANY_ATTEMPTS',
  DEVICE_REVOKED: 'REMOTE_DEVICE_REVOKED',
  DEVICE_EXPIRED: 'REMOTE_DEVICE_EXPIRED',
  FORBIDDEN: 'REMOTE_FORBIDDEN',
  POLICY_DENIED: 'REMOTE_POLICY_DENIED',
  FORBIDDEN_KEY: 'REMOTE_FORBIDDEN_KEY',
  NO_HANDLER: 'REMOTE_NO_HANDLER',
  UNSUPPORTED: 'REMOTE_UNSUPPORTED',
} as const
