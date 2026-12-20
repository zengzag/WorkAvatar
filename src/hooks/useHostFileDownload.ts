import { useCallback, useState } from 'react'
import { App } from 'antd'
import { useTranslation } from 'react-i18next'
import { downloadHostTargets, type HostDownloadTarget } from '../utils/host-file-download'

/** 浏览器远程模式下载宿主机文件/文件夹（单文件直下，多文件/目录 zip 打包），统一错误提示 */
export function useHostFileDownload() {
  const { message } = App.useApp()
  const { t } = useTranslation()
  const [downloading, setDownloading] = useState(false)

  const download = useCallback(async (targets: HostDownloadTarget[]) => {
    if (targets.length === 0 || downloading) return
    setDownloading(true)
    try {
      await downloadHostTargets(targets)
    } catch (err: any) {
      const code = String(err?.message || err)
      if (code === 'REMOTE_NEED_AUTH') return
      let text = t('workbench.hostFiles.downloadFailed', { error: code })
      if (code === 'RESTRICTED') text = t('workbench.hostFiles.errRestricted')
      else if (code === 'ZIP_TOO_LARGE') text = t('workbench.hostFiles.downloadTooLarge')
      else if (code === 'ZIP_TOO_MANY_FILES') text = t('workbench.hostFiles.downloadTooMany')
      else if (code === 'ZIP_EMPTY') text = t('workbench.hostFiles.downloadEmpty')
      else if (code === 'BUSY') text = t('workbench.hostFiles.downloadBusy')
      message.error(text)
    } finally {
      setDownloading(false)
    }
  }, [downloading, message, t])

  return { downloading, download }
}
