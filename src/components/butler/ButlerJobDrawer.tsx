import { useMemo } from 'react'
import { Button, Drawer, Spin, Tooltip, theme } from 'antd'
import { useTranslation } from 'react-i18next'
import {
  ArrowLeftOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  FileTextOutlined,
  InboxOutlined,
  LoadingOutlined,
  MessageOutlined,
  StopOutlined,
  WarningOutlined,
} from '@ant-design/icons'
import type { ButlerJob, ButlerJobRun, ButlerJobStatus, ButlerMessage } from '../../../electron/shared/channels/butler'

interface ButlerJobDrawerProps {
  open: boolean
  jobs: ButlerJob[]
  activeJobId: string | null
  runs: ButlerJobRun[]
  loadingRuns: boolean
  onSelectJob: (jobId: string | null) => void
  onStop: (jobId: string) => void
  onQuoteJob: (message: ButlerMessage) => void
  jobMessages: Record<string, ButlerMessage>
  onClose: () => void
}

function statusIcon(status: ButlerJobStatus) {
  if (status === 'running') return <LoadingOutlined spin />
  if (status === 'completed') return <CheckCircleOutlined />
  if (status === 'failed' || status === 'partial') return <WarningOutlined />
  return <CloseCircleOutlined />
}

/** 任务看板：只读概览 + 手动停止（用户明确要求保留） */
const ButlerJobDrawer: React.FC<ButlerJobDrawerProps> = ({
  open,
  jobs,
  activeJobId,
  runs,
  loadingRuns,
  onSelectJob,
  onStop,
  onQuoteJob,
  jobMessages,
  onClose,
}) => {
  const { t } = useTranslation()
  const { token } = theme.useToken()
  const activeJob = useMemo(() => jobs.find(job => job.id === activeJobId) || null, [jobs, activeJobId])

  const statusLabel = (status: ButlerJobStatus) => t(`butler.jobs.status.${status}`, { defaultValue: status })
  const statusColor = (status: ButlerJobStatus) => {
    if (status === 'running') return token.colorPrimary
    if (status === 'completed') return token.colorSuccess
    if (status === 'cancelled') return token.colorTextTertiary
    return token.colorWarning
  }

  const renderList = () => {
    if (jobs.length === 0) {
      return (
        <div className="butler-empty">
          <span className="butler-empty-icon"><InboxOutlined /></span>
          <div className="butler-empty-title">{t('butler.jobs.empty')}</div>
          <div className="butler-empty-hint">{t('butler.jobs.emptyHint')}</div>
        </div>
      )
    }
    const running = jobs.filter(job => job.status === 'running')
    const finished = jobs.filter(job => job.status !== 'running')
    return (
      <>
        {running.length > 0 && (
          <div className="butler-drawer-group">{t('butler.jobs.group.running')}<span>{running.length}</span></div>
        )}
        {running.map(job => renderRow(job))}
        {finished.length > 0 && (
          <div className="butler-drawer-group">{t('butler.jobs.group.finished')}<span>{finished.length}</span></div>
        )}
        {finished.map(job => renderRow(job))}
      </>
    )
  }

  const renderRow = (job: ButlerJob) => (
    <div key={job.id} className="butler-job-row" data-testid={`butler-job-row-${job.id}`}>
      <button type="button" className="butler-job-row-main" onClick={() => onSelectJob(job.id)}>
        <span className="butler-job-row-icon" style={{ color: statusColor(job.status) }}>{statusIcon(job.status)}</span>
        <span className="butler-job-row-body">
          <span className="butler-job-row-title">{job.title}</span>
          <span className="butler-job-row-meta" style={{ color: token.colorTextTertiary }}>
            {statusLabel(job.status)}
            {job.executors.length > 0 && ` · ${job.executors.map(run => run.employeeName).join('、')}`}
            {job.stage && ` · ${job.stage}`}
          </span>
        </span>
      </button>
      {job.status === 'running' && (
        <Tooltip title={t('butler.jobs.stopHint')}>
          <Button
            type="text"
            size="small"
            danger
            icon={<StopOutlined />}
            data-testid={`butler-job-row-stop-${job.id}`}
            onClick={() => onStop(job.id)}
          />
        </Tooltip>
      )}
    </div>
  )

  const renderDetail = (job: ButlerJob) => (
    <div className="butler-job-detail" data-testid="butler-job-detail">
      <button type="button" className="butler-job-back" onClick={() => onSelectJob(null)}>
        <ArrowLeftOutlined />
        {t('butler.jobs.back')}
      </button>
      <div className="butler-job-detail-title">{job.title}</div>
      <div className="butler-job-detail-status" style={{ color: statusColor(job.status) }}>
        {statusIcon(job.status)}
        {statusLabel(job.status)}
        {job.delivered && <span className="butler-job-detail-badge">{t('butler.jobs.delivered')}</span>}
      </div>
      {job.request && (
        <div className="butler-job-detail-request" style={{ color: token.colorTextSecondary }}>{job.request}</div>
      )}
      <div className="butler-job-detail-actions">
        {job.status === 'running' && (
          <Button
            danger
            size="small"
            icon={<StopOutlined />}
            data-testid="butler-job-detail-stop"
            onClick={() => onStop(job.id)}
          >
            {t('butler.jobs.stop')}
          </Button>
        )}
        {jobMessages[job.id] && (
          <Button
            size="small"
            icon={<MessageOutlined />}
            onClick={() => onQuoteJob(jobMessages[job.id])}
          >
            {t('butler.menu.handle')}
          </Button>
        )}
      </div>

      {loadingRuns && <div className="butler-job-runs-loading"><Spin size="small" /></div>}
      {!loadingRuns && runs.map(run => (
        <div key={run.id} className="butler-job-run">
          <div className="butler-job-run-head">
            <span className="butler-job-run-name">{run.employeeName}</span>
            <span className="butler-job-run-status" style={{ color: statusColor(run.status as ButlerJobStatus) }}>
              {t(`butler.jobs.status.${run.status}`, { defaultValue: run.status })}
            </span>
          </div>
          {run.error && <div className="butler-job-run-error" style={{ color: token.colorError }}>{run.error}</div>}
          {(run.summary || run.partial) && (
            <div className="butler-job-run-body" style={{ color: token.colorTextSecondary }}>
              {(run.summary || run.partial).slice(0, 1200)}
            </div>
          )}
          {run.files.length > 0 && (
            <div className="butler-job-run-files">
              {run.files.map(file => (
                <span key={file.path} className="butler-job-file" title={file.path}>
                  <FileTextOutlined />
                  {file.name || file.path.split(/[\\/]/).pop()}
                </span>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  )

  return (
    <Drawer
      open={open}
      onClose={onClose}
      placement="right"
      width={440}
      title={activeJob ? t('butler.jobs.detail') : t('butler.jobs.title')}
      data-testid="butler-job-drawer"
      styles={{ body: { padding: 0 } }}
    >
      {activeJob ? renderDetail(activeJob) : renderList()}
    </Drawer>
  )
}

export default ButlerJobDrawer
