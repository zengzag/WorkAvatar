import { Typography, Tooltip, theme } from 'antd'
import {
  TeamOutlined,
  LoadingOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  ClockCircleOutlined,
} from '@ant-design/icons'
import { useTranslation } from 'react-i18next'
import { useState, useRef, useEffect, useCallback } from 'react'
import type { MessageSegment, TokenUsage } from './types'
import { SegmentList } from './message-shared'
import { formatDuration } from '../../utils/format'
import SegmentRow from './SegmentRow'
import { getActiveWorkbenchConversation } from './active-conversation'
import { getCachedDelegationSubSegments, loadDelegationSubSegments } from './delegation-detail'

const { Text } = Typography

const formatNumber = (n: number | undefined | null): string => {
  if (n === undefined || n === null) return ''
  return n.toLocaleString('en-US')
}

function useElapsedTime(startTime: number | undefined, isComplete: boolean, completedAt?: number): string | null {
  const [elapsed, setElapsed] = useState<number | null>(null)
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(() => {
    if (!startTime) return
    if (isComplete) {
      const endTime = completedAt ?? Date.now()
      setElapsed((endTime - startTime) / 1000)
      return
    }
    setElapsed((Date.now() - startTime) / 1000)
    intervalRef.current = setInterval(() => {
      setElapsed((Date.now() - startTime) / 1000)
    }, 1000)
    return () => {
      if (intervalRef.current !== null) {
        clearInterval(intervalRef.current)
        intervalRef.current = null
      }
    }
  }, [startTime, isComplete, completedAt])

  if (elapsed === null) return null
  return formatDuration(elapsed)
}

const DelegationSegmentInner: React.FC<{
  seg: MessageSegment
  msgId: string
  onToggle: (msgId: string, segId: string) => void
  getToolDisplayName: (name: string) => string
}> = ({ seg, msgId, onToggle, getToolDisplayName }) => {
  const { token } = theme.useToken()
  const { t } = useTranslation()
  const isExpanded = seg.collapsed === false
  const status = seg.delegationStatus || 'streaming'

  const isError = status === 'failed' || status === 'timed_out'
  const isCancelled = status === 'cancelled'
  const isQueued = status === 'queued'
  const isDone = status === 'completed'
  const isRunning = !isError && !isCancelled && !isDone

  const duration = useElapsedTime(seg.timestamp, !isRunning, seg.completedAt)
  const usage: TokenUsage | undefined = seg.delegationTokenUsage
  const totalTokens = usage?.totalTokens

  // 状态指示：图标 + 弱色文本，仅失败保留醒目色
  const statusEl = isError ? (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: token.colorError }}>
      <CloseCircleOutlined /> {t('workbench.delegationFailed')}
    </span>
  ) : isCancelled ? (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: token.colorTextTertiary }}>
      <ClockCircleOutlined /> {t('workbench.runCancelled')}
    </span>
  ) : isDone ? (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: token.colorTextQuaternary }}>
      <CheckCircleOutlined /> {t('workbench.delegationCompleted')}
    </span>
  ) : isQueued ? (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: token.colorTextTertiary }}>
      <ClockCircleOutlined /> {t('workbench.runQueued')}
    </span>
  ) : (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: token.colorTextTertiary }}>
      <LoadingOutlined spin /> {t('workbench.delegationRunning')}
    </span>
  )

  const subSegments = seg.subSegments || []
  const instruction = seg.instruction || ''
  const summary = seg.resultSummary || seg.runResult?.summary || ''

  // 大任务会话的子过程被外置：展开时才按需拉取，避免切换任务时解析十几 MB JSON
  const subSegmentsOmitted = !!seg.subSegmentsOmitted && subSegments.length === 0
  const [lazySubSegments, setLazySubSegments] = useState<MessageSegment[] | null>(null)
  const [lazyLoading, setLazyLoading] = useState(false)
  // 外置子段不在消息状态里，展开态由组件本地维护（与消息状态的折叠树互不影响）
  const [lazyExpanded, setLazyExpanded] = useState<Set<string>>(new Set())

  useEffect(() => {
    if (!isExpanded || !subSegmentsOmitted) return
    const conversationId = getActiveWorkbenchConversation()
    if (!conversationId) return
    const cached = getCachedDelegationSubSegments(conversationId, msgId, seg.id)
    if (cached) {
      setLazySubSegments(cached)
      return
    }
    let alive = true
    setLazyLoading(true)
    loadDelegationSubSegments(conversationId, msgId, seg.id)
      .then((subs) => { if (alive) setLazySubSegments(subs) })
      .finally(() => { if (alive) setLazyLoading(false) })
    return () => { alive = false }
  }, [isExpanded, subSegmentsOmitted, msgId, seg.id])

  const effectiveSubSegments = subSegmentsOmitted ? (lazySubSegments || []) : subSegments
  const effectiveHasSubContent = effectiveSubSegments.length > 0

  const handleToggleLazySub = useCallback((subSegId: string) => {
    setLazyExpanded(prev => {
      const next = new Set(prev)
      if (next.has(subSegId)) next.delete(subSegId)
      else next.add(subSegId)
      return next
    })
  }, [])

  // 折叠态预览：子员工最新输出（写满一行后整行跳到下一行）
  const lastContentful = [...subSegments].reverse().find(
    s => (s.type === 'thinking' || s.type === 'answer') && s.content
  )
  const preview = isRunning ? (lastContentful?.content || '') : ''

  const header = (
    <SegmentRow
      expanded={isExpanded}
      icon={<TeamOutlined />}
      title={(
        <>
          {t('workbench.delegationTo')}{' '}
          <span style={{ color: token.colorText, fontWeight: 500 }}>
            {seg.targetEmployeeName || t('workbench.delegationUnknown')}
          </span>
          {seg.targetEmployeeId?.startsWith('inline:') && (
            <Tooltip title={t('workbench.delegationEphemeral')}>
              <span style={{
                marginLeft: 6,
                fontSize: 10,
                lineHeight: '16px',
                padding: '0 5px',
                borderRadius: 4,
                color: token.colorPrimary,
                border: `1px solid ${token.colorPrimaryBorder}`,
                background: token.colorPrimaryBg,
              }}>
                {t('workbench.delegationEphemeral')}
              </span>
            </Tooltip>
          )}
        </>
      )}
      detail={isRunning && preview ? preview : instruction}
      detailTitle={instruction || undefined}
      meta={(
        <>
          {duration !== null && <span>{t('workbench.executionTime', { time: duration })}</span>}
          {totalTokens !== undefined && <span>{formatNumber(totalTokens)} tokens</span>}
        </>
      )}
      status={statusEl}
      onClick={() => onToggle(msgId, seg.id)}
    />
  )

  if (isExpanded) {
    return (
      <div data-testid="delegation-segment" data-status={status} data-target={seg.targetEmployeeName || ''} style={{ marginBottom: 2 }}>
        {header}
        <div className="wa-seg-body">
          {/* 委托指令：子员工实际收到的输入提示词，展开时完整展示（折叠态可悬浮标题行查看） */}
          {instruction && (
            <div style={{
              marginBottom: 6,
              padding: '6px 8px',
              borderRadius: 4,
              background: token.colorFillQuaternary,
              border: `1px solid ${token.colorBorderSecondary}`,
            }}>
              <div style={{ fontSize: 11, color: token.colorTextTertiary, marginBottom: 2 }}>
                {t('workbench.delegationInstruction')}
              </div>
              <div style={{
                fontSize: 12,
                lineHeight: '18px',
                color: token.colorTextSecondary,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                maxHeight: 180,
                overflowY: 'auto',
                userSelect: 'text',
              }}>
                {instruction}
              </div>
            </div>
          )}
          {effectiveHasSubContent ? (
            <>
              <SegmentList
                segments={subSegmentsOmitted
                  ? effectiveSubSegments.map(ss => ({
                      ...ss,
                      collapsed: lazyExpanded.has(ss.id) ? false : (ss.collapsed ?? true),
                    }))
                  : effectiveSubSegments}
                msgId={`${msgId}_del_${seg.id}`}
                isError={false}
                onToggleSegment={(_subMsgId, subSegId) => {
                  // 外置子段不在消息状态里：走本地展开态，避免父级折叠树找不到该段
                  if (subSegmentsOmitted) handleToggleLazySub(subSegId)
                  else onToggle(msgId, `${seg.id}__sub__${subSegId}`)
                }}
                getToolDisplayName={getToolDisplayName}
                isStreaming={seg.delegationStatus === 'streaming'}
              />
              {usage && (usage.promptTokens !== undefined || usage.completionTokens !== undefined) && (
                <div style={{
                  marginTop: 6,
                  fontSize: 11,
                  color: token.colorTextQuaternary,
                  borderTop: `1px solid ${token.colorBorderSecondary}`,
                  paddingTop: 6,
                  display: 'flex',
                  gap: 12,
                }}>
                  <span>{t('workbench.delegationSubCost')}:</span>
                  {usage.promptTokens !== undefined && <span>input {formatNumber(usage.promptTokens)}</span>}
                  {usage.completionTokens !== undefined && <span>output {formatNumber(usage.completionTokens)}</span>}
                  {usage.cachedTokens !== undefined && usage.cachedTokens > 0 && <span>cache {formatNumber(usage.cachedTokens)}</span>}
                </div>
              )}
              {/* 失败时在子段下方补充错误详情 */}
              {(isError || isCancelled) && seg.toolError && (
                <div style={{
                  marginTop: 6,
                  padding: '6px 10px',
                  fontSize: 12,
                  color: token.colorError,
                  background: token.colorErrorBg,
                  borderRadius: 4,
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                }}>
                  {seg.toolError}
                </div>
              )}
            </>
          ) : (isError || isCancelled) && seg.toolError ? (
            <div style={{
              padding: '6px 10px',
              fontSize: 12,
              color: token.colorError,
              background: token.colorErrorBg,
              borderRadius: 4,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}>
              {seg.toolError}
            </div>
          ) : subSegmentsOmitted && lazyLoading ? (
            <Text type="secondary" style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <LoadingOutlined spin style={{ fontSize: 11 }} />
              {t('workbench.delegationLoadingDetail')}
            </Text>
          ) : (
            <Text type="secondary" style={{ fontSize: 12 }}>
              {isRunning ? t('workbench.delegationWaiting') : t('workbench.delegationNoOutput')}
            </Text>
          )}
        </div>
      </div>
    )
  }

  return (
    <div data-testid="delegation-segment" data-status={status} data-target={seg.targetEmployeeName || ''} style={{ marginBottom: 2 }}>
      {header}
      {/* 折叠态：失败/取消显示错误信息 */}
      {(() => {
        if (!isError && !isCancelled) return null
        const errText = seg.toolError || summary
        if (!errText) return null
        return (
          <div style={{
            padding: '0 10px 5px 18px',
            fontSize: 12,
            lineHeight: '18px',
            color: token.colorError,
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
          }}>
            {errText.length > 150 ? errText.slice(0, 150) + '…' : errText}
          </div>
        )
      })()}
    </div>
  )
}

export const DelegationSegment = DelegationSegmentInner
