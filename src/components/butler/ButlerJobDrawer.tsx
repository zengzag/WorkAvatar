import { useMemo } from 'react'
import { Button, Drawer, Spin, Tooltip, theme } from 'antd'
import { useTranslation } from 'react-i18next'
import {
  ArrowLeftOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  ExportOutlined,
  InboxOutlined,
  LoadingOutlined,
  StopOutlined,
  WarningOutlined,
} from '@ant-design/icons'
import type { ButlerBoardTask } from '../../../electron/shared/channels/butler'

interface ButlerJobDrawerProps {
  open: boolean
  tasks: ButlerBoardTask[]
  activeJobId: string | null
  loading: boolean
  onSelectJob: (jobId: string | null) => void
  onJump: (task: ButlerBoardTask) => void
  onStop: (task: ButlerBoardTask) => void
  onClose: () => void
}

function statusIcon(status: string) {
  if (status === 'running') return <LoadingOutlined spin />
  if (status === 'completed') return <CheckCircleOutlined />
  if (status === 'failed' || status === 'partial') return <WarningOutlined />
  return <CloseCircleOutlined />
}

/**
 * 任务看板：条目与主窗口「任务」一一对应（一个执行会话 = 一个任务）。
 * 点击条目跳转到主窗口任务；运行中的任务可直接手动停止。
 */
const ButlerJobDrawer: React.FC<ButlerJobDrawerProps> = ({
  open,
  tasks,
  activeJobId,
  loading,
  onSelectJob,
  onJump,
  onStop,
  onClose,
}) => {
  const { t } = useTranslation()
  const { token } = theme.useToken()

  const visibleTasks = useMemo(
    () => (activeJobId ? tasks.filter(task => task.jobId === activeJobId) : tasks),
    [tasks, activeJobId],
  )
  const activeTitle = activeJobId
    ? (visibleTasks[0]?.title || tasks.find(task => task.jobId === activeJobId)?.title || '')
    : ''

  const statusLabel = (status: string) => t(`butler.jobs.status.${status}`, { defaultValue: status })
  const statusColor = (status: string) => {
    if (status === 'running') return token.colorPrimary
    if (status === 'completed') return token.colorSuccess
    if (status === 'cancelled') return token.colorTextTertiary
    return token.colorWarning
  }

  const renderRow = (task: ButlerBoardTask) => {
    const running = task.status === 'running'
    return (
      <div key={task.conversationId} className="butler-job-row" data-testid={`butler-job-row-${task.conversationId}`}>
        <button type="button" className="butler-job-row-main" onClick={() => onJump(task)}>
          <span className="butler-job-row-icon" style={{ color: statusColor(task.status) }}>{statusIcon(task.status)}</span>
          <span className="butler-job-row-body">
            <span className="butler-job-row-title">{task.title}</span>
            <span className="butler-job-row-meta" style={{ color: token.colorTextTertiary }}>
              {task.employeeName && `${task.employeeName} · `}
              {statusLabel(task.status)}
              {task.stage && ` · ${task.stage}`}
            </span>
          </span>
        </button>
        <Tooltip title={t('butler.jobs.jump')}>
          <Button
            type="text"
            size="small"
            icon={<ExportOutlined />}
            data-testid={`butler-job-row-jump-${task.conversationId}`}
            onClick={() => onJump(task)}
          />
        </Tooltip>
        {running && (
          <Tooltip title={t('butler.jobs.stopHint')}>
            <Button
              type="text"
              size="small"
              danger
              icon={<StopOutlined />}
              data-testid={`butler-job-row-stop-${task.conversationId}`}
              onClick={() => onStop(task)}
            />
          </Tooltip>
        )}
      </div>
    )
  }

  const renderList = () => {
    if (visibleTasks.length === 0) {
      return (
        <div className="butler-empty">
          <span className="butler-empty-icon"><InboxOutlined /></span>
          <div className="butler-empty-title">{t('butler.jobs.empty')}</div>
          <div className="butler-empty-hint">{t('butler.jobs.emptyHint')}</div>
        </div>
      )
    }
    const running = visibleTasks.filter(task => task.status === 'running')
    const finished = visibleTasks.filter(task => task.status !== 'running')
    return (
      <>
        {running.length > 0 && (
          <div className="butler-drawer-group">{t('butler.jobs.group.running')}<span>{running.length}</span></div>
        )}
        {running.map(renderRow)}
        {finished.length > 0 && (
          <div className="butler-drawer-group">{t('butler.jobs.group.finished')}<span>{finished.length}</span></div>
        )}
        {finished.map(renderRow)}
      </>
    )
  }

  return (
    <Drawer
      open={open}
      onClose={onClose}
      placement="right"
      width={440}
      title={activeJobId ? t('butler.jobs.detail') : t('butler.jobs.title')}
      data-testid="butler-job-drawer"
      styles={{ body: { padding: 0 } }}
    >
      {activeJobId ? (
        <div className="butler-job-detail">
          <button type="button" className="butler-job-back" onClick={() => onSelectJob(null)}>
            <ArrowLeftOutlined />
            {t('butler.jobs.back')}
          </button>
          {activeTitle && <div className="butler-job-detail-title">{activeTitle}</div>}
          {loading ? <div className="butler-job-runs-loading"><Spin size="small" /></div> : renderList()}
        </div>
      ) : (
        renderList()
      )}
    </Drawer>
  )
}

export default ButlerJobDrawer
