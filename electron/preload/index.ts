import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { createElectronAPI, type ElectronAPI } from './api-factory'

const electronAPI = createElectronAPI(ipcRenderer as any, {
  platform: process.platform,
  getWindowContext: async () => null,
  onConnectionState: () => () => {},
})

contextBridge.exposeInMainWorld('electronAPI', {
  ...electronAPI,
  getPathForFile: (file: File) => webUtils.getPathForFile(file),
})

export type { ElectronAPI }
