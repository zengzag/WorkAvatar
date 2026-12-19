export const HOST_FS_CHANNELS = {
  HOST_FS_GET_ROOTS: 'host-fs:get-roots',
  HOST_FS_LIST_DIR: 'host-fs:list-dir',
} as const

export type HostFsRootKind = 'home' | 'desktop' | 'documents' | 'downloads' | 'drive' | 'custom'

export interface HostFsRoot {
  path: string
  kind: HostFsRootKind
  /** 自定义位置显示名，系统常用位置由前端按 kind 取文案 */
  name?: string
}

export interface HostFsRootsResult {
  roots: HostFsRoot[]
  /** 默认打开的目录（通常为用户主目录） */
  defaultPath: string
}

export interface HostFsEntry {
  name: string
  path: string
  isDirectory: boolean
  /** 扩展名（小写，不含点）；目录为空字符串 */
  ext: string
  size: number
  mtime: number
}

export interface HostFsListDirParams {
  /** 目录绝对路径；为空时打开用户主目录 */
  path?: string
}

export interface HostFsListDirResult {
  success: boolean
  path: string
  parent: string | null
  entries: HostFsEntry[]
  truncated?: boolean
  error?: string
}
