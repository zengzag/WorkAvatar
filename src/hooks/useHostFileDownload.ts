import { useCallback, useState } from 'react'
import { App } from 'antd'
import { useTranslation } from 'react-i18next'
import { downloadHostTargets, type HostDownloadTarget } from '../utils/host-file-download'

/** 浏览器远程模式下载宿主机文件（单文件原生流式下载，多文件/目录 zip 打包），统一错误与进度提示 */
export function useHostFileDownload() {
  const { message } = App.useApp()
  const { t } = useTranslation()
  const [downloading, setDownloading] = useState(false)
  const [progress, setProgress] = useState<number | null>(null)

  const download = useCallback(async (targets: HostDownloadTarget[]) => {
    if (targets.length === 0 || downloading) return
    setDownloading(true)
    const isSingle = targets.length === 1 && !targets[0].isDirectory
    const toastKey = `host-download-${Date.now()}`
    let toastShown = false
    try {
      if (!isSingle) {
        message.open({ key: toastKey, type: 'loading', content: t('workbench.hostFiles.downloading'), duration: 0 })
        toastShown = true
      }
      await downloadHostTargets(targets, {
        onProgress: (loaded, total) => {
          const percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : null
          setProgress(percent !== null ? percent / 100 : null)
          if (toastShown) {
            message.open({
              key: toastKey,
              type: 'loading',
              content: percent !== null
                ? t('workbench.hostFiles.downloadingProgress', { percent })
                : t('workbench.hostFiles.downloading'),
              duration: 0,
            })
          }
        },
      })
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
      if (toastShown) message.destroy(toastKey)
      setProgress(null)
      setDownloading(false)
    }
  }, [downloading, message, t])

  return { downloading, progress, download }
}
