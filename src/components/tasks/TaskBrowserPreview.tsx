import { useEffect, useState } from 'react'
import { theme, Typography } from 'antd'
import { GlobalOutlined } from '@ant-design/icons'
import { useTranslation } from 'react-i18next'
import type { BrowserPreviewFrame } from '../../../electron/shared/ipc-channels'
import { usePageVisible } from '../common/page-visibility'

const { Text } = Typography

interface TaskBrowserPreviewProps {
  /** 当前任务会话 ID（与智能体工具上下文 sessionId 一致） */
  conversationId: string | null
  /** 标签是否处于激活态：隐藏时不订阅截帧，避免后台无谓消耗 */
  active: boolean
}

/**
 * 侧边栏浏览器实时预览：订阅当前会话的浏览器预览帧（主进程按 ~2fps 截取隐藏浏览器窗口），
 * 显示页面画面、标题/地址与多标签摘要。
 */
const TaskBrowserPreview: React.FC<TaskBrowserPreviewProps> = ({ conversationId, active }) => {
  const { token } = theme.useToken()
  const { t } = useTranslation()
  const pageVisible = usePageVisible()
  const [frame, setFrame] = useState<BrowserPreviewFrame | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setFrame(null)
    setError(null)
  }, [conversationId])

  const shouldSubscribe = active && pageVisible && !!conversationId
  useEffect(() => {
    if (!shouldSubscribe || !conversationId) return
    const api = window.electronAPI?.browser
    if (!api) return
    let cancelled = false
    let subscriptionId: number | null = null

    const off = api.onPreviewEvent((incoming: BrowserPreviewFrame) => {
      if (cancelled || incoming?.sessionId !== conversationId) return
      setFrame(incoming)
      setError(null)
    })

    void api.previewStart({ sessionId: conversationId }).then((result) => {
      if (!result?.ok || typeof result.subscriptionId !== 'number') {
        if (!cancelled) setError(result?.error || t('workbench.browserPreviewUnavailable'))
        return
      }
      if (cancelled) {
        void api.previewStop({ subscriptionId: result.subscriptionId }).catch(() => { /* ignore */ })
        return
      }
      subscriptionId = result.subscriptionId
    }).catch((err: any) => {
      if (!cancelled) setError(String(err?.message || err))
    })

    return () => {
      cancelled = true
      off?.()
      if (subscriptionId !== null) {
        void api.previewStop({ subscriptionId }).catch(() => { /* ignore */ })
      }
    }
  }, [shouldSubscribe, conversationId, t])

  const hasImage = !!frame?.dataUrl
  const tabs = frame?.tabs ?? []

  return (
    <div
      data-testid="browser-preview"
      style={{
        display: 'flex',
        flexDirection: 'column',
        flex: 1,
        minHeight: 0,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', flexShrink: 0 }}>
        <GlobalOutlined style={{ fontSize: 13, color: token.colorTextTertiary, flexShrink: 0 }} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <Text
            ellipsis={{ tooltip: frame?.title || '' }}
            style={{ display: 'block', fontSize: 12.5, fontWeight: 500 }}
          >
            {frame?.title || t('workbench.startBrowserTitle')}
          </Text>
          <Text
            type="secondary"
            ellipsis={{ tooltip: frame?.url || '' }}
            style={{ display: 'block', fontSize: 11 }}
          >
            {frame?.url || t('workbench.browserNoPage')}
          </Text>
        </div>
        {hasImage && (
          <span
            data-testid="browser-preview-live"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              flexShrink: 0,
              fontSize: 11,
              color: token.colorSuccess,
              whiteSpace: 'nowrap',
            }}
          >
            <span style={{
              width: 6,
              height: 6,
              borderRadius: '50%',
              background: token.colorSuccess,
              display: 'inline-block',
            }} />
            {t('workbench.browserLive')}
          </span>
        )}
      </div>

      {tabs.length > 1 && (
        <div style={{
          display: 'flex',
          gap: 4,
          padding: '0 12px 8px',
          flexShrink: 0,
          overflowX: 'auto',
        }}>
          {tabs.map((tab) => (
            <div
              key={tab.tabId}
              title={tab.title || tab.url}
              style={{
                display: 'flex',
                alignItems: 'center',
                maxWidth: 150,
                minWidth: 0,
                padding: '2px 8px',
                borderRadius: 6,
                fontSize: 11,
                lineHeight: '18px',
                flexShrink: 0,
                color: tab.active ? token.colorPrimary : token.colorTextSecondary,
                background: tab.active ? token.colorPrimaryBg : token.colorFillQuaternary,
                border: `1px solid ${tab.active ? token.colorPrimaryBorder : 'transparent'}`,
              }}
            >
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {tab.title || tab.url || tab.tabId}
              </span>
            </div>
          ))}
        </div>
      )}

      <div style={{
        flex: 1,
        minHeight: 0,
        overflow: 'auto',
        padding: '0 12px 12px',
        display: 'flex',
        alignItems: hasImage ? 'flex-start' : 'center',
        justifyContent: 'center',
      }}>
        {hasImage ? (
          <img
            data-testid="browser-preview-image"
            src={frame!.dataUrl}
            alt={frame?.title || frame?.url || 'browser preview'}
            draggable={false}
            style={{
              display: 'block',
              width: '100%',
              height: 'auto',
              borderRadius: 10,
              border: `1px solid ${token.colorBorderSecondary}`,
              boxShadow: token.boxShadowTertiary,
              background: token.colorBgContainer,
            }}
          />
        ) : (
          <div
            data-testid="browser-preview-empty"
            style={{
              textAlign: 'center',
              fontSize: 12,
              lineHeight: 1.7,
              color: token.colorTextTertiary,
              padding: '24px 8px',
            }}
          >
            <GlobalOutlined style={{ fontSize: 22, display: 'block', marginBottom: 8, color: token.colorTextQuaternary }} />
            {error || t('workbench.browserIdle')}
          </div>
        )}
      </div>
    </div>
  )
}

export default TaskBrowserPreview
