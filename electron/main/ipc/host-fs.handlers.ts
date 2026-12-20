import { IPC_CHANNELS } from '../../shared/ipc-channels'
import type { HostFsListDirParams, HostFsListDirResult, HostFsRootsResult } from '../../shared/ipc-channels'
import { safeHandle } from './_shared'
import { getHostFsRoots, listHostDir } from '../services/host-fs.service'
import PathService from '../services/path.service'

export function registerHostFsHandlers() {
  safeHandle(IPC_CHANNELS.HOST_FS_GET_ROOTS, async (): Promise<HostFsRootsResult> => getHostFsRoots())
  safeHandle(IPC_CHANNELS.HOST_FS_LIST_DIR, async (params: HostFsListDirParams): Promise<HostFsListDirResult> => (
    listHostDir(params?.path, { dataDir: PathService.getInstance().getDataDir() })
  ))
}
