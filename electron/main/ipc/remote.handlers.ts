import { IPC_CHANNELS } from '../../shared/ipc-channels'
import type { RemotePolicy } from '../../shared/ipc-channels'
import RemoteGatewayService from '../services/remote/remote-gateway.service'
import RemoteAuthService from '../services/remote/remote-auth.service'
import { safeHandle } from './_shared'

/** 远程访问 IPC（A 端管理，本机窗口设置页） */
export function registerRemoteHandlers(): void {
  const gateway = RemoteGatewayService.getInstance()
  const auth = RemoteAuthService.getInstance()

  safeHandle(IPC_CHANNELS.REMOTE_GET_STATUS, () => gateway.getStatus())

  safeHandle(IPC_CHANNELS.REMOTE_SET_ENABLED, async (params: { enabled: boolean; port?: number }) => {
    try {
      await gateway.setEnabled(!!params?.enabled, typeof params?.port === 'number' ? params.port : undefined)
      return { success: true, status: gateway.getStatus() }
    } catch (err: any) {
      return { success: false, error: String(err?.message || err), status: gateway.getStatus() }
    }
  })

  safeHandle(IPC_CHANNELS.REMOTE_GENERATE_PAIRING, () => auth.generatePairingCode())

  safeHandle(IPC_CHANNELS.REMOTE_SET_FIXED_PAIR_CODE, (params: { code?: string }) => {
    const result = auth.setFixedPairCode(String(params?.code || ''))
    if (!result.success) return { success: false, error: result.error }
    return { success: true, status: gateway.getStatus() }
  })

  safeHandle(IPC_CHANNELS.REMOTE_CLEAR_FIXED_PAIR_CODE, () => {
    auth.clearFixedPairCode()
    auth.ensurePairingCode()
    return { success: true, status: gateway.getStatus() }
  })

  safeHandle(IPC_CHANNELS.REMOTE_LIST_DEVICES, () => auth.listDevices())

  safeHandle(IPC_CHANNELS.REMOTE_REVOKE_DEVICE, (params: { id: string }) => {
    const id = String(params?.id || '')
    if (id) {
      auth.revokeDevice(id)
      gateway.disconnectDevice(id)
    }
    return { success: true }
  })

  safeHandle(IPC_CHANNELS.REMOTE_DELETE_DEVICE, (params: { id: string }) => {
    const id = String(params?.id || '')
    const deleted = id ? auth.deleteDevice(id) : false
    if (id) gateway.disconnectDevice(id)
    return { success: true, deleted }
  })

  safeHandle(IPC_CHANNELS.REMOTE_REVOKE_ALL_DEVICES, () => {
    const count = auth.revokeAllDevices()
    gateway.disconnectAll(4003, 'device-revoked')
    return { success: true, count }
  })

  safeHandle(IPC_CHANNELS.REMOTE_DISCONNECT_ALL, () => {
    gateway.disconnectAll()
    return { success: true }
  })

  safeHandle(IPC_CHANNELS.REMOTE_LIST_AUDIT, (params?: { limit?: number }) => auth.listAudit(params?.limit))

  safeHandle(IPC_CHANNELS.REMOTE_GET_POLICY, () => auth.getPolicy())

  safeHandle(IPC_CHANNELS.REMOTE_SET_POLICY, (policy: RemotePolicy) => auth.setPolicy(policy))
}
