import { memo, useMemo, useState } from 'react'
import { Button, Tooltip, theme } from 'antd'
import { useTranslation } from 'react-i18next'
import {
  CheckCircleOutlined,
  CloseCircleOutlined,
  FileTextOutlined,
  LoadingOutlined,
  MessageOutlined,
  StopOutlined,
  UnorderedListOutlined,
  WarningOutlined,
} from '@ant-design/icons'
import type { ButlerJob, ButlerMessage } from '../../../electron/shared/channels/butler'

interface ButlerJobCardProps {
  message: ButlerMessage
  job?: ButlerJob
  onQuote: (message: ButlerMessage) => void
  onStop: (jobId: string) => void
  onOpenDetail: (jobId: string) => void
}

function elapsedText(job: ButlerJob): string {
  const end = job.completedAt || Math.floor(Date.now() / 1000)
  const minutes = Math.max(0, Math.round((end - job.createdAt) / 60))
  return minutes < 1 ? '<1m' : `${minutes}m`
}

/**
 * 任务卡：管家派发后的一等公民。
 * 折叠态只显示状态与阶段；展开可见执行者与当前产出。手动停止保留。
 */
const ButlerJobCardInner: React.FC<ButlerJobCardProps> = ({ message, job, onQuote, onStop, onOpenDetail }) => {
  const { t } = useTranslation()
  const { token } = theme.useToken()
  const [expanded, setExpanded] = useState(false)

  const status = job?.status || (message.meta?.status as ButlerJob['status']) || 'running'
  const title = job?.title || String(message.meta?.title || message.content || t('butler.jobs.untitled'))
  const stage = job?.stage || ''
  const executors = job?.executors || []
  const files = job?.deliverables || []
  const running = status === 'running'

  const statusLabel = t(`butler.jobs.status.${status}`, { defaultValue: status })
  const statusColor = useMemo(() => {
    if (status === 'running') return token.colorPrimary
    if (status === 'completed') return token.colorSuccess
    if (status === 'cancelled') return token.colorTextTertiary
    return token.colorWarning
  }, [status, token])

  const statusIcon = running
    ? <LoadingOutlined spin />
    : status === 'completed'
      ? <CheckCircleOutlined />
      : status === 'failed' || status === 'partial'
        ? <WarningOutlined />
        : <CloseCircleOutlined />

  return (
    <div className={`butler-job-card${running ? ' is-running' : ''}`} data-testid="butler-job-card" data-job-id={job?.id || message.jobId}>
      <div className="butler-job-card-head">
        <span className="butler-job-card-icon" style={{ color: statusColor }}>{statusIcon}</span>
        <button
          type="button"
          className="butler-job-card-title"
          onClick={() => onOpenDetail(job?.id || message.jobId || '')}
        >
          {title}
        </button>
        <span className="butler-job-card-status" style={{ color: statusColor }}>{statusLabel}</span>
        <span className="butler-job-card-elapsed">{job ? elapsedText(job) : ''}</span>
        <div className="butler-job-card-actions">
          <Tooltip title={t('butler.menu.quote')}>
            <Button
              type="text"
              size="small"
              icon={<MessageOutlined />}
              data-testid="butler-job-quote"
              onClick={() => onQuote(message)}
            />
          </Tooltip>
          <Tooltip title={t('butler.jobs.detail')}>
            <Button
              type="text"
              size="small"
              icon={<UnorderedListOutlined />}
              onClick={() => onOpenDetail(job?.id || message.jobId || '')}
            />
          </Tooltip>
          {running && job && (
            <Tooltip title={t('butler.jobs.stopHint')}>
              <Button
                type="text"
                size="small"
                danger
                icon={<StopOutlined />}
                data-testid="butler-job-stop"
                onClick={() => onStop(job.id)}
              />
            </Tooltip>
          )}
        </div>
      </div>

      <button type="button" className="butler-job-card-sub" onClick={() => setExpanded(v => !v)}>
        <span>
          {executors.length > 0
            ? executors.map(run => run.employeeName).join('、')
            : t('butler.jobs.noExecutors')}
        </span>
        {stage && <span className="butler-job-card-stage">· {stage}</span>}
        <span className="butler-job-card-toggle">
          {expanded ? t('butler.jobs.collapse') : t('butler.jobs.expand')}
        </span>
      </button>

      {expanded && (
        <div className="butler-job-card-body">
          {executors.length > 0 && (
            <div className="butler-job-card-executors">
              {executors.map(run => (
                <span key={run.employeeId} className="butler-job-chip">
                  {run.employeeName}
                  <span className="butler-job-chip-status">{t(`butler.jobs.status.${run.status}`, { defaultValue: run.status })}</span>
                </span>
              ))}
            </div>
          )}
          {job?.resultSummary && (
            <div className="butler-job-card-result" style={{ color: token.colorTextSecondary }}>
              {job.resultSummary.slice(0, 800)}
            </div>
          )}
          {files.length > 0 && (
            <div className="butler-job-card-files">
              {files.map(file => (
                <span key={file.path} className="butler-job-file" title={file.path}>
                  <FileTextOutlined />
                  {file.name || file.path.split(/[\\/]/).pop()}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

const ButlerJobCard = memo(ButlerJobCardInner)
export default ButlerJobCard
