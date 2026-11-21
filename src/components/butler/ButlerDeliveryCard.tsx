import { memo } from 'react'
import { Button, Tooltip, theme } from 'antd'
import { useTranslation } from 'react-i18next'
import { CheckCircleOutlined, FileTextOutlined, MessageOutlined, WarningOutlined } from '@ant-design/icons'
import type { ButlerMessage } from '../../../electron/shared/channels/butler'
import type { GeneratedFileInfo } from '../../../electron/shared/types'

interface ButlerDeliveryCardProps {
  message: ButlerMessage
  onQuote: (message: ButlerMessage) => void
}

/** 交付卡：任务完成后的产物与状态，挂在交付消息下方 */
const ButlerDeliveryCardInner: React.FC<ButlerDeliveryCardProps> = ({ message, onQuote }) => {
  const { t } = useTranslation()
  const { token } = theme.useToken()
  const meta = message.meta || {}
  const status = String(meta.status || 'completed')
  const ok = status === 'completed'
  const files: GeneratedFileInfo[] = Array.isArray(meta.deliverables) ? meta.deliverables : []
  const title = String(meta.title || '')

  return (
    <div className="butler-delivery-card" data-testid="butler-delivery-card">
      <div className="butler-delivery-head">
        <span className="butler-delivery-icon" style={{ color: ok ? token.colorSuccess : token.colorWarning }}>
          {ok ? <CheckCircleOutlined /> : <WarningOutlined />}
        </span>
        <span className="butler-delivery-title">
          {title || t('butler.jobs.delivery')}
        </span>
        <span className="butler-delivery-status" style={{ color: token.colorTextTertiary }}>
          {t(`butler.jobs.status.${status}`, { defaultValue: status })}
        </span>
        <Tooltip title={t('butler.menu.quote')}>
          <Button type="text" size="small" icon={<MessageOutlined />} onClick={() => onQuote(message)} />
        </Tooltip>
      </div>
      {files.length > 0 && (
        <div className="butler-delivery-files">
          {files.slice(0, 6).map(file => (
            <span key={file.path} className="butler-job-file" title={file.path} style={{ color: token.colorTextSecondary }}>
              <FileTextOutlined />
              {file.name || file.path.split(/[\\/]/).pop()}
            </span>
          ))}
          {files.length > 6 && <span className="butler-delivery-more">+{files.length - 6}</span>}
        </div>
      )}
    </div>
  )
}

const ButlerDeliveryCard = memo(ButlerDeliveryCardInner)
export default ButlerDeliveryCard
