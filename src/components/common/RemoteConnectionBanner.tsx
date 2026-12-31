import { useEffect, useRef, useState } from 'react'
import { CheckCircleFilled, LoadingOutlined } from '@ant-design/icons'
import { useTranslation } from 'react-i18next'

type BannerState = 'hidden' | 'reconnecting' | 'restored'

const RESTORED_VISIBLE_MS = 2200

/**
 * 浏览器远程模式的全局连接状态横幅：
 * 断线时明确提示“正在重新连接”，恢复后短暂提示“连接已恢复”，
 * 避免移动端用户误以为页面卡死而反复刷新。
 */
const RemoteConnectionBanner: React.FC = () => {
  const { t } = useTranslation()
  const isBrowser = typeof window !== 'undefined' && window.electronAPI?.remote?.isBrowser === true
  const [banner, setBanner] = useState<BannerState>('hidden')
  const prevStateRef = useRef<string | null>(null)
  const restoredTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (!isBrowser) return
    let alive = true
    const handleState = (state: string | undefined) => {
      if (!state) return
      const prev = prevStateRef.current
      prevStateRef.current = state
      if (state === 'reconnecting' || state === 'disconnected' || state === 'error') {
        if (restoredTimerRef.current) {
          clearTimeout(restoredTimerRef.current)
          restoredTimerRef.current = null
        }
        setBanner('reconnecting')
        return
      }
      if (state === 'connected') {
        if (prev === 'reconnecting' || prev === 'error') {
          setBanner('restored')
          if (restoredTimerRef.current) clearTimeout(restoredTimerRef.current)
          restoredTimerRef.current = setTimeout(() => {
            if (alive) setBanner('hidden')
          }, RESTORED_VISIBLE_MS)
        } else if (prev === null) {
          setBanner('hidden')
        }
      }
    }
    window.electronAPI.remote.getWindowContext().then((ctx) => {
      if (!alive || prevStateRef.current !== null) return
      handleState(ctx?.state)
    }).catch(() => { /* ignore */ })
    const off = window.electronAPI.remote.onConnectionState((ctx) => {
      if (alive) handleState(ctx?.state)
    })
    return () => {
      alive = false
      if (restoredTimerRef.current) clearTimeout(restoredTimerRef.current)
      off?.()
    }
  }, [isBrowser])

  if (!isBrowser || banner === 'hidden') return null
  return (
    <div
      className={`wa-remote-conn-banner${banner === 'restored' ? ' is-restored' : ''}`}
      role="status"
      aria-live="polite"
      data-testid="remote-conn-banner"
    >
      {banner === 'reconnecting' ? <LoadingOutlined spin /> : <CheckCircleFilled />}
      <span>{banner === 'reconnecting' ? t('remoteWindow.reconnectingBanner') : t('remoteWindow.reconnectedBanner')}</span>
    </div>
  )
}

export default RemoteConnectionBanner
