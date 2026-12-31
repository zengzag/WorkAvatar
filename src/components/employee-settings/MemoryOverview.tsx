import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Alert,
  App,
  Button,
  Card,
  Drawer,
  Dropdown,
  Empty,
  Form,
  Input,
  Modal,
  Segmented,
  Select,
  Space,
  Spin,
  Tag,
  Tooltip,
  Typography,
  theme,
} from 'antd'
import {
  ReloadOutlined,
  ProjectOutlined,
  BulbOutlined,
  EditOutlined,
  DeleteOutlined,
  MoreOutlined,
  SyncOutlined,
  PlusOutlined,
  UserOutlined,
  MessageOutlined,
  CalendarOutlined,
  HistoryOutlined,
  MergeCellsOutlined,
  SearchOutlined,
  DownOutlined,
  RightOutlined,
} from '@ant-design/icons'

const { Text, Paragraph } = Typography

type Period = 'day' | 'week' | 'month'

const PROJECT_PREVIEW_COUNT = 3
const CARD_PREVIEW_COUNT = 2
const WORK_LOG_PAGE_SIZE = 20

const PROJECT_STATUS_COLORS: Record<string, string> = {
  active: 'green',
  paused: 'orange',
  done: 'blue',
  archived: 'default',
}

interface ProfileSections {
  identity?: string
  role?: string
  organization?: string
  domains?: string[]
  goals?: string[]
  active_projects?: Array<{ name: string; status?: string; summary?: string }>
  preferences?: string[]
  constraints?: string[]
  artifact_expectations?: string[]
  interests?: string[]
  people?: string[]
  tools?: string[]
}

interface MemoryEntity {
  id: string
  type: string
  name: string
  aliases: string[]
  summary: string
  status: string
  updated_at: number
  last_seen_at?: number | null
}

interface ConversationCard {
  conversation_id: string
  employee_id?: string
  employee_name?: string
  title: string
  summary: string
  outcome: string
  tags: string[]
  conversation_at: number
  updated_at: number
}

interface ProjectBrief {
  entity: MemoryEntity
  facts: Array<{ id: string; content: string; topic: string }>
  cards: ConversationCard[]
  artifacts: Array<{ name?: string; path?: string }>
}

interface WorkDigest {
  id: string
  period_type: Period
  period_key: string
  summary: string
  highlights: string[]
  open_items: string[]
  projects: Array<{ name: string; status?: string }>
  updated_at: number
}

interface MemoryOverviewProps {
  employeeId?: string
  readonly?: boolean
}

function formatDate(ts: number): string {
  if (!ts) return ''
  const d = new Date(ts * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function formatDateTime(ts?: number | null): string {
  if (!ts) return ''
  const d = new Date(ts * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const PROFILE_LIST_FIELDS = [
  'domains',
  'goals',
  'preferences',
  'constraints',
  'artifact_expectations',
  'interests',
  'people',
  'tools',
] as const

function splitLines(value?: string): string[] {
  return (value || '')
    .split(/\r?\n|,|，/)
    .map(item => item.trim())
    .filter(Boolean)
}

function joinLines(values?: string[]): string {
  return (values || []).join('\n')
}

/**
 * 记忆中心概览：首屏只放「用户画像 / 项目 / 工作日志 / 最近会话」的精简摘要，
 * 完整条目统一收进各自的抽屉（二次菜单，默认隐藏），避免信息过载。
 */
const MemoryOverview: React.FC<MemoryOverviewProps> = ({ employeeId, readonly }) => {
  const { t } = useTranslation()
  const { message, modal } = App.useApp()
  const { token } = theme.useToken()
  const [profile, setProfile] = useState<ProfileSections | null>(null)
  const [entities, setEntities] = useState<MemoryEntity[]>([])
  const [cards, setCards] = useState<ConversationCard[]>([])
  const [digest, setDigest] = useState<WorkDigest | null>(null)
  const [period, setPeriod] = useState<Period>('week')
  const [loading, setLoading] = useState(false)
  const [logLoading, setLogLoading] = useState(false)
  const [logGenerating, setLogGenerating] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [brief, setBrief] = useState<ProjectBrief | null>(null)
  const [briefOpen, setBriefOpen] = useState(false)
  const [profileModalOpen, setProfileModalOpen] = useState(false)
  const [profileSaving, setProfileSaving] = useState(false)
  const [profileDetailOpen, setProfileDetailOpen] = useState(false)
  const [projectsDetailOpen, setProjectsDetailOpen] = useState(false)
  const [cardsDetailOpen, setCardsDetailOpen] = useState(false)
  const [workLogHistoryOpen, setWorkLogHistoryOpen] = useState(false)
  const [workLogs, setWorkLogs] = useState<WorkDigest[]>([])
  const [workLogsTotal, setWorkLogsTotal] = useState(0)
  const [workLogsHasMore, setWorkLogsHasMore] = useState(false)
  const [workLogsLoading, setWorkLogsLoading] = useState(false)
  const [workLogsLoadingMore, setWorkLogsLoadingMore] = useState(false)
  const [expandedLogs, setExpandedLogs] = useState<Record<string, boolean>>({})
  const [projectQuery, setProjectQuery] = useState('')
  const [projectModalOpen, setProjectModalOpen] = useState(false)
  const [editingProject, setEditingProject] = useState<MemoryEntity | null>(null)
  const [projectSaving, setProjectSaving] = useState(false)
  const [mergeSource, setMergeSource] = useState<MemoryEntity | null>(null)
  const [mergeTargetId, setMergeTargetId] = useState<string | undefined>(undefined)
  const [merging, setMerging] = useState(false)
  const [backfilling, setBackfilling] = useState(false)
  const [regeneratingId, setRegeneratingId] = useState<string | null>(null)
  const [profileForm] = Form.useForm()
  const [projectForm] = Form.useForm()

  const loadOverview = useCallback(async () => {
    setLoading(true)
    try {
      const [profileResult, entityResult, cardResult] = await Promise.all([
        window.electronAPI.employee.getMemoryProfile({ employee_id: employeeId }),
        window.electronAPI.employee.listMemoryEntities({ employee_id: employeeId, type: 'project', limit: 200 }),
        window.electronAPI.employee.listMemoryCards({ employee_id: employeeId, limit: 50 }),
      ])
      setProfile(profileResult?.sections || null)
      setEntities(Array.isArray(entityResult) ? entityResult.filter(entity => entity.type === 'project') : [])
      setCards(Array.isArray(cardResult) ? cardResult : [])
    } catch {
      message.error(t('employeeSettings.memoryLoadFailed'))
    } finally {
      setLoading(false)
    }
  }, [employeeId, message, t])

  const loadWorkLog = useCallback(async (nextPeriod: Period, useLlm = false) => {
    if (useLlm) setLogGenerating(true)
    else setLogLoading(true)
    try {
      const result = await window.electronAPI.employee.getMemoryWorkLog({
        period: nextPeriod,
        use_llm: useLlm,
        employee_id: employeeId,
      })
      setDigest(result?.success ? result.digest : null)
    } catch {
      setDigest(null)
    } finally {
      if (useLlm) setLogGenerating(false)
      else setLogLoading(false)
    }
  }, [employeeId])

  const fetchWorkLogsPage = useCallback(async (offset: number, append: boolean) => {
    if (append) setWorkLogsLoadingMore(true)
    else setWorkLogsLoading(true)
    try {
      const result = await window.electronAPI.employee.listMemoryWorkLogs({
        employee_id: employeeId,
        limit: WORK_LOG_PAGE_SIZE,
        offset,
      })
      const items = Array.isArray(result?.items) ? result.items : []
      const total = typeof result?.total === 'number' ? result.total : items.length
      setWorkLogs(prev => (append ? [...prev, ...items] : items))
      setWorkLogsTotal(total)
      setWorkLogsHasMore(Boolean(result?.hasMore))
    } catch {
      if (!append) {
        setWorkLogs([])
        setWorkLogsTotal(0)
        setWorkLogsHasMore(false)
      }
    } finally {
      if (append) setWorkLogsLoadingMore(false)
      else setWorkLogsLoading(false)
    }
  }, [employeeId])

  const loadWorkLogHistory = useCallback(async () => {
    setExpandedLogs({})
    await fetchWorkLogsPage(0, false)
  }, [fetchWorkLogsPage])

  const loadMoreWorkLogs = useCallback(() => {
    if (workLogsLoadingMore || !workLogsHasMore) return
    void fetchWorkLogsPage(workLogs.length, true)
  }, [fetchWorkLogsPage, workLogs.length, workLogsLoadingMore, workLogsHasMore])

  const toggleLogExpanded = useCallback((id: string) => {
    setExpandedLogs(prev => ({ ...prev, [id]: !prev[id] }))
  }, [])

  useEffect(() => {
    loadOverview()
  }, [loadOverview])

  useEffect(() => {
    loadWorkLog(period)
  }, [period, loadWorkLog])

  const handleRefreshProfile = useCallback(async () => {
    setRefreshing(true)
    try {
      const result = await window.electronAPI.employee.refreshMemoryProfile({ employee_id: employeeId })
      if (result?.success) {
        setProfile(result.profile?.sections || profile)
        message.success(t('employeeSettings.memoryRefreshSuccess'))
      } else {
        message.error(result?.error === 'NO_LLM_PROVIDER'
          ? t('employeeSettings.memoryNoProvider')
          : t('employeeSettings.memoryRefreshFailed'))
      }
    } catch {
      message.error(t('employeeSettings.memoryRefreshFailed'))
    } finally {
      setRefreshing(false)
    }
  }, [message, profile, t])

  const openBrief = useCallback(async (entity: MemoryEntity) => {
    try {
      const result = await window.electronAPI.employee.getProjectBrief({
        name_or_id: entity.id,
        employee_id: employeeId,
      })
      setBrief(result?.brief || null)
      setBriefOpen(true)
    } catch {
      message.error(t('employeeSettings.memoryLoadFailed'))
    }
  }, [employeeId, message, t])

  const openProfileEditor = useCallback(() => {
    const values: Record<string, unknown> = {
      identity: profile?.identity || '',
      role: profile?.role || '',
      organization: profile?.organization || '',
    }
    for (const field of PROFILE_LIST_FIELDS) {
      values[field] = joinLines(profile?.[field])
    }
    profileForm.setFieldsValue(values)
    setProfileModalOpen(true)
  }, [profile, profileForm])

  const saveProfile = useCallback(async () => {
    try {
      const values = await profileForm.validateFields()
      const sections: Record<string, unknown> = {
        ...(profile || {}),
        identity: values.identity || '',
        role: values.role || '',
        organization: values.organization || '',
      }
      for (const field of PROFILE_LIST_FIELDS) {
        sections[field] = splitLines(values[field])
      }
      setProfileSaving(true)
      const result = await window.electronAPI.employee.updateMemoryProfile({ sections, employee_id: employeeId })
      if (result?.sections) setProfile(result.sections)
      message.success(t('employeeSettings.memoryProfileUpdated'))
      setProfileModalOpen(false)
    } catch (err: any) {
      if (err?.errorFields) return
      message.error(t('common.saveFailed'))
    } finally {
      setProfileSaving(false)
    }
  }, [message, profile, profileForm, t])

  const openProjectEditor = useCallback((entity?: MemoryEntity) => {
    setEditingProject(entity ?? null)
    projectForm.resetFields()
    if (entity) {
      projectForm.setFieldsValue({
        name: entity.name,
        status: entity.status,
        aliases: joinLines(entity.aliases),
        summary: entity.summary,
      })
    }
    setProjectModalOpen(true)
  }, [projectForm])

  const saveProject = useCallback(async () => {
    try {
      const values = await projectForm.validateFields()
      setProjectSaving(true)
      if (editingProject) {
        await window.electronAPI.employee.updateMemoryEntity({
          id: editingProject.id,
          name: values.name,
          status: values.status || '',
          aliases: splitLines(values.aliases),
          summary: values.summary || '',
        })
      } else {
        await window.electronAPI.employee.createMemoryEntity({
          type: 'project',
          name: values.name,
          status: values.status || 'active',
          aliases: splitLines(values.aliases),
          summary: values.summary || '',
          employee_id: employeeId,
        })
      }
      message.success(t(editingProject ? 'employeeSettings.memoryProjectUpdated' : 'employeeSettings.memoryProjectCreated'))
      setProjectModalOpen(false)
      setEditingProject(null)
      loadOverview()
    } catch (err: any) {
      if (err?.errorFields) return
      message.error(t('common.saveFailed'))
    } finally {
      setProjectSaving(false)
    }
  }, [editingProject, loadOverview, message, projectForm, t])

  const deleteProject = useCallback((entity: MemoryEntity) => {
    modal.confirm({
      title: t('employeeSettings.memoryConfirmDeleteProject'),
      content: entity.name,
      okText: t('common.delete'),
      cancelText: t('common.cancel'),
      okButtonProps: { danger: true },
      onOk: async () => {
        await window.electronAPI.employee.deleteMemoryEntity(entity.id)
        message.success(t('employeeSettings.memoryProjectDeleted'))
        loadOverview()
      },
    })
  }, [loadOverview, message, modal, t])

  const openMergeModal = useCallback((entity: MemoryEntity) => {
    setMergeSource(entity)
    setMergeTargetId(undefined)
  }, [])

  const closeMergeModal = useCallback(() => {
    if (merging) return
    setMergeSource(null)
    setMergeTargetId(undefined)
  }, [merging])

  const confirmMerge = useCallback(async () => {
    if (!mergeSource || !mergeTargetId) {
      message.warning(t('employeeSettings.memoryMergeTargetRequired'))
      return
    }
    setMerging(true)
    try {
      const result = await window.electronAPI.employee.mergeMemoryEntities({
        source_id: mergeSource.id,
        target_id: mergeTargetId,
      })
      if (result) {
        message.success(t('employeeSettings.memoryMergeSuccess'))
        setMergeSource(null)
        setMergeTargetId(undefined)
        await loadOverview()
      } else {
        message.error(t('employeeSettings.memoryMergeFailed'))
      }
    } catch {
      message.error(t('employeeSettings.memoryMergeFailed'))
    } finally {
      setMerging(false)
    }
  }, [loadOverview, mergeSource, mergeTargetId, message, t])

  const regenerateCard = useCallback(async (card: ConversationCard) => {
    setRegeneratingId(card.conversation_id)
    try {
      const result = await window.electronAPI.employee.generateMemoryCard({
        conversation_id: card.conversation_id,
      })
      if (result?.success) {
        message.success(t('employeeSettings.memoryCardRegenerated'))
        loadOverview()
      } else {
        message.error(t('employeeSettings.memoryCardRegenerateFailed'))
      }
    } catch {
      message.error(t('employeeSettings.memoryCardRegenerateFailed'))
    } finally {
      setRegeneratingId(null)
    }
  }, [loadOverview, message, t])

  const deleteCard = useCallback((card: ConversationCard) => {
    modal.confirm({
      title: t('employeeSettings.memoryConfirmDeleteCard'),
      content: card.title,
      okText: t('common.delete'),
      cancelText: t('common.cancel'),
      okButtonProps: { danger: true },
      onOk: async () => {
        await window.electronAPI.employee.deleteMemoryCard({ conversation_id: card.conversation_id })
        message.success(t('employeeSettings.memoryCardDeleted'))
        loadOverview()
      },
    })
  }, [loadOverview, message, modal, t])

  const backfillCards = useCallback(async () => {
    setBackfilling(true)
    try {
      const result = await window.electronAPI.employee.backfillMemoryCards({ limit: 10 })
      if (result?.success) {
        message.success(t('employeeSettings.memoryBackfillResult', { count: result.generated ?? 0 }))
        loadOverview()
      } else {
        message.error(t('employeeSettings.memoryBackfillFailed'))
      }
    } catch {
      message.error(t('employeeSettings.memoryBackfillFailed'))
    } finally {
      setBackfilling(false)
    }
  }, [loadOverview, message, t])

  const deleteWorkLog = useCallback(() => {
    modal.confirm({
      title: t('employeeSettings.memoryConfirmDeleteWorkLog'),
      okText: t('common.delete'),
      cancelText: t('common.cancel'),
      okButtonProps: { danger: true },
      onOk: async () => {
        await window.electronAPI.employee.deleteMemoryWorkLog({ period, employee_id: employeeId })
        message.success(t('employeeSettings.memoryWorkLogDeleted'))
        await loadWorkLog(period)
      },
    })
  }, [employeeId, loadWorkLog, message, modal, period, t])

  const openWorkLogHistory = useCallback(() => {
    setWorkLogHistoryOpen(true)
    loadWorkLogHistory()
  }, [loadWorkLogHistory])

  const deleteHistoryWorkLog = useCallback((item: WorkDigest) => {
    modal.confirm({
      title: t('employeeSettings.memoryConfirmDeleteWorkLog'),
      content: `${item.period_key} · ${item.summary}`,
      okText: t('common.delete'),
      cancelText: t('common.cancel'),
      okButtonProps: { danger: true },
      onOk: async () => {
        await window.electronAPI.employee.deleteMemoryWorkLog({
          period: item.period_type,
          id: item.id,
          employee_id: employeeId,
        })
        message.success(t('employeeSettings.memoryWorkLogDeleted'))
        loadWorkLogHistory()
        if (digest?.id === item.id) loadWorkLog(period)
      },
    })
  }, [digest?.id, employeeId, loadWorkLog, loadWorkLogHistory, message, modal, period, t])

  const profileTags = useMemo(() => {
    if (!profile) return []
    const groups: Array<{ label: string; values: string[] }> = [
      { label: t('employeeSettings.memoryProfileField_goals'), values: profile.goals || [] },
      { label: t('employeeSettings.memoryProfileField_preferences'), values: profile.preferences || [] },
      { label: t('employeeSettings.memoryProfileField_constraints'), values: profile.constraints || [] },
      { label: t('employeeSettings.memoryProfileField_artifact_expectations'), values: profile.artifact_expectations || [] },
      { label: t('employeeSettings.memoryProfileField_interests'), values: profile.interests || [] },
      { label: t('employeeSettings.memoryProfileField_people'), values: profile.people || [] },
      { label: t('employeeSettings.memoryProfileField_tools'), values: profile.tools || [] },
    ]
    return groups.filter(group => group.values.length > 0)
  }, [profile, t])

  const metaItems = useMemo(() => {
    if (!profile) return []
    return [
      { label: t('employeeSettings.memoryProfileIdentity'), value: profile.identity },
      { label: t('employeeSettings.memoryProfileRole'), value: profile.role },
      { label: t('employeeSettings.memoryProfileOrganization'), value: profile.organization },
    ].filter(item => Boolean(item.value))
  }, [profile, t])

  const hasProfile = Boolean(
    profile && (
      metaItems.length > 0
      || (profile.domains || []).length > 0
      || profileTags.length > 0
    )
  )

  const previewProjects = useMemo(() => entities.slice(0, PROJECT_PREVIEW_COUNT), [entities])
  const previewCards = useMemo(() => cards.slice(0, CARD_PREVIEW_COUNT), [cards])

  const filteredProjects = useMemo(() => {
    const q = projectQuery.trim().toLowerCase()
    if (!q) return entities
    return entities.filter(entity =>
      entity.name.toLowerCase().includes(q)
      || entity.summary.toLowerCase().includes(q)
      || (entity.aliases || []).some(alias => alias.toLowerCase().includes(q))
    )
  }, [entities, projectQuery])

  const mergeOptions = useMemo(() => entities
    .filter(entity => entity.id !== mergeSource?.id)
    .map(entity => ({
      value: entity.id,
      label: `${entity.name}${entity.status ? ` (${entity.status})` : ''}`,
    })), [entities, mergeSource?.id])

  /** 长文本用可换行的胶囊承载（antd Tag 是 nowrap，长句会撑破容器） */
  const renderChip = (value: string, accent = false) => (
    <span
      key={value}
      className="wa-memory-chip"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        padding: '1px 10px',
        borderRadius: 999,
        border: `1px solid ${accent ? token.colorPrimaryBorder : token.colorBorderSecondary}`,
        background: accent ? token.colorPrimaryBg : token.colorFillQuaternary,
        color: accent ? token.colorPrimary : token.colorText,
        fontSize: 12,
        lineHeight: '20px',
      }}
    >
      {value}
    </span>
  )

  const renderEmptyBlock = (text: string, action?: React.ReactNode) => (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 8,
        padding: '14px 12px',
        borderRadius: 10,
        border: `1px dashed ${token.colorBorderSecondary}`,
        background: token.colorFillQuaternary,
        textAlign: 'center',
      }}
    >
      <Text type="secondary" style={{ fontSize: 12 }}>{text}</Text>
      {action}
    </div>
  )

  const renderProjectRow = (entity: MemoryEntity, inDrawer = false) => (
    <div
      key={entity.id}
      data-testid="memory-project-card"
      data-project-id={entity.id}
      className="wa-memory-card wa-memory-card--interactive"
      role="button"
      tabIndex={0}
      onClick={() => openBrief(entity)}
      onKeyDown={event => { if (event.key === 'Enter') openBrief(entity) }}
      style={{
        padding: inDrawer ? '10px 12px' : '8px 10px',
        borderRadius: 8,
        border: `1px solid ${token.colorBorderSecondary}`,
        background: token.colorBgContainer,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <Text strong style={{ fontSize: 13 }}>{entity.name}</Text>
            {entity.status && (
              <Tag color={PROJECT_STATUS_COLORS[entity.status] || 'default'} style={{ margin: 0 }}>
                {entity.status}
              </Tag>
            )}
          </div>
          <Paragraph
            type="secondary"
            style={{ margin: inDrawer ? '4px 0 0' : '2px 0 0', fontSize: 12 }}
            ellipsis={{ rows: inDrawer ? 2 : 1 }}
          >
            {entity.summary || t('employeeSettings.memoryProjectNoBrief')}
          </Paragraph>
        </div>
        <Dropdown
          trigger={['click']}
          menu={{
            items: [
              { key: 'edit', label: t('common.edit'), icon: <EditOutlined /> },
              {
                key: 'merge',
                label: t('employeeSettings.memoryProjectMerge'),
                icon: <MergeCellsOutlined />,
                disabled: entities.length < 2,
              },
              { type: 'divider' },
              { key: 'delete', label: t('common.delete'), icon: <DeleteOutlined />, danger: true },
            ],
            onClick: ({ key, domEvent }) => {
              domEvent.stopPropagation()
              if (key === 'edit') openProjectEditor(entity)
              else if (key === 'merge') openMergeModal(entity)
              else deleteProject(entity)
            },
          }}
        >
          <Button
            data-testid="memory-project-menu"
            type="text"
            size="small"
            icon={<MoreOutlined />}
            onClick={event => event.stopPropagation()}
            disabled={readonly}
          />
        </Dropdown>
      </div>
      <div style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        marginTop: 4,
        fontSize: 11,
        color: token.colorTextTertiary,
      }}>
        <span>
          {t('employeeSettings.memoryLastActive')} {formatDateTime(entity.last_seen_at || entity.updated_at)}
        </span>
        {inDrawer
          ? (entity.aliases || []).length > 0 && (
              <span style={{ textAlign: 'right', overflowWrap: 'anywhere' }}>
                {t('employeeSettings.memoryProjectAliases')} · {(entity.aliases || []).join(' / ')}
              </span>
            )
          : (entity.aliases || []).length > 0 && (
              <span style={{ flexShrink: 0 }}>
                {t('employeeSettings.memoryProjectAliases')} · {(entity.aliases || []).length}
              </span>
            )}
      </div>
    </div>
  )

  const renderCardRow = (card: ConversationCard, inDrawer = false) => (
    <div
      key={card.conversation_id}
      data-testid="memory-card-item"
      data-conversation-id={card.conversation_id}
      className="wa-memory-card"
      style={{
        padding: inDrawer ? '10px 12px' : '8px 0',
        borderRadius: 8,
        border: inDrawer ? `1px solid ${token.colorBorderSecondary}` : 'none',
        background: inDrawer ? token.colorBgContainer : 'transparent',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' }}>
            <Text strong style={{ fontSize: 13 }}>{card.title}</Text>
            {!employeeId && card.employee_name && (
              <Tag style={{ margin: 0 }}>{card.employee_name}</Tag>
            )}
            <Text type="secondary" style={{ fontSize: 11 }}>
              {formatDate(card.conversation_at || card.updated_at)}
            </Text>
          </div>
          <Paragraph type="secondary" style={{ margin: '3px 0 0', fontSize: 12 }} ellipsis={{ rows: inDrawer ? 3 : 1 }}>
            {card.outcome || card.summary}
          </Paragraph>
          {inDrawer && (card.tags || []).length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 6 }}>
              {card.tags.map(tag => <Tag key={tag} style={{ margin: 0 }}>{tag}</Tag>)}
            </div>
          )}
        </div>
        {inDrawer && (
          <Space size={0} style={{ flexShrink: 0 }}>
            <Tooltip title={t('employeeSettings.memoryRegenerateCard')}>
              <Button
                data-testid="memory-card-regenerate"
                type="text"
                size="small"
                icon={<SyncOutlined spin={regeneratingId === card.conversation_id} />}
                onClick={() => regenerateCard(card)}
                disabled={readonly}
              />
            </Tooltip>
            <Tooltip title={t('employeeSettings.memoryDeleteCard')}>
              <Button
                data-testid="memory-card-delete"
                type="text"
                size="small"
                danger
                icon={<DeleteOutlined />}
                onClick={() => deleteCard(card)}
                disabled={readonly}
              />
            </Tooltip>
          </Space>
        )}
      </div>
    </div>
  )

  const periodLabel = (value: Period) => value === 'day'
    ? t('employeeSettings.memoryWorkLogDay')
    : value === 'week'
      ? t('employeeSettings.memoryWorkLogWeek')
      : t('employeeSettings.memoryWorkLogMonth')

  const cardTitle = (icon: React.ReactNode, label: string, count?: number) => (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      {icon}
      {label}
      {typeof count === 'number' && (
        <Text type="secondary" style={{ fontSize: 11, fontWeight: 400 }}>{count}</Text>
      )}
    </span>
  )

  return (
    <div data-testid="memory-overview" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div className="wa-memory-bento">
        <Card
          data-testid="memory-profile-card"
          className="wa-memory-bento__wide"
          size="small"
          title={cardTitle(<UserOutlined style={{ color: token.colorPrimary }} />, t('employeeSettings.memoryProfileTitle'))}
          extra={(
            <Space size={2}>
              <Tooltip title={t('employeeSettings.memoryEditProfile')}>
                <Button
                  data-testid="memory-edit-profile"
                  type="text"
                  size="small"
                  icon={<EditOutlined />}
                  onClick={openProfileEditor}
                  disabled={readonly}
                />
              </Tooltip>
              <Tooltip title={t('employeeSettings.memoryRefreshProfile')}>
                <Button
                  data-testid="memory-refresh-profile"
                  type="text"
                  size="small"
                  icon={<ReloadOutlined />}
                  loading={refreshing}
                  onClick={handleRefreshProfile}
                  disabled={readonly}
                />
              </Tooltip>
              <Button
                data-testid="memory-profile-detail"
                type="link"
                size="small"
                style={{ paddingInline: 4 }}
                onClick={() => setProfileDetailOpen(true)}
              >
                {t('employeeSettings.memoryViewDetails')}
              </Button>
            </Space>
          )}
        >
          {loading ? (
            <div style={{ padding: 12, textAlign: 'center' }}><Spin size="small" /></div>
          ) : !hasProfile ? (
            renderEmptyBlock(t('employeeSettings.memoryProfileEmpty'))
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {metaItems.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 18px', alignItems: 'baseline' }}>
                  {metaItems.map(item => (
                    <span key={item.label} style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                      <Text type="secondary" style={{ fontSize: 11, marginRight: 4 }}>{item.label}</Text>
                      <Text strong style={{ fontSize: 13 }}>{item.value}</Text>
                    </span>
                  ))}
                </div>
              )}
              {(profile?.domains || []).length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {(profile?.domains || []).slice(0, 4).map(domain => renderChip(domain, true))}
                  {(profile?.domains || []).length > 4 && (
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      +{(profile?.domains || []).length - 4}
                    </Text>
                  )}
                </div>
              )}
              {profileTags.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '2px 14px' }}>
                  {profileTags.map(group => (
                    <Text key={group.label} type="secondary" style={{ fontSize: 12 }}>
                      {group.label} · {group.values.length}
                    </Text>
                  ))}
                </div>
              )}
            </div>
          )}
        </Card>

        <Card
          data-testid="memory-projects-card"
          size="small"
          title={cardTitle(<ProjectOutlined style={{ color: token.colorPrimary }} />, t('employeeSettings.memoryProjectsTitle'), entities.length)}
          extra={(
            <Space size={2}>
              <Tooltip title={t('employeeSettings.memoryAddProject')}>
                <Button
                  data-testid="memory-add-project"
                  type="text"
                  size="small"
                  icon={<PlusOutlined />}
                  onClick={() => openProjectEditor()}
                  disabled={readonly}
                />
              </Tooltip>
              <Button
                data-testid="memory-projects-all"
                type="link"
                size="small"
                style={{ paddingInline: 4 }}
                onClick={() => { setProjectQuery(''); setProjectsDetailOpen(true) }}
              >
                {t('employeeSettings.memoryProjectsAll', { count: entities.length })}
              </Button>
            </Space>
          )}
        >
          {entities.length === 0 ? (
            renderEmptyBlock(t('employeeSettings.memoryProjectsEmpty'))
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {previewProjects.map(entity => renderProjectRow(entity))}
              {entities.length > previewProjects.length && (
                <Button
                  type="link"
                  size="small"
                  style={{ padding: 0, height: 20, alignSelf: 'flex-start', fontSize: 12 }}
                  onClick={() => { setProjectQuery(''); setProjectsDetailOpen(true) }}
                >
                  {t('employeeSettings.memoryShowMore', { count: entities.length - previewProjects.length })}
                </Button>
              )}
            </div>
          )}
        </Card>

        <Card
          data-testid="memory-worklog"
          size="small"
          title={cardTitle(<CalendarOutlined style={{ color: token.colorPrimary }} />, t('employeeSettings.memoryWorkLogTitle'))}
          extra={(
            <Space size={2}>
              <Segmented
                size="small"
                value={period}
                onChange={value => setPeriod(value as Period)}
                options={[
                  { label: t('employeeSettings.memoryWorkLogDay'), value: 'day' },
                  { label: t('employeeSettings.memoryWorkLogWeek'), value: 'week' },
                  { label: t('employeeSettings.memoryWorkLogMonth'), value: 'month' },
                ]}
              />
              <Tooltip title={t('employeeSettings.memoryGenerateSummary')}>
                <Button
                  data-testid="memory-generate-summary"
                  type="text"
                  size="small"
                  icon={<BulbOutlined />}
                  loading={logGenerating}
                  onClick={() => loadWorkLog(period, true)}
                  disabled={readonly}
                />
              </Tooltip>
              <Tooltip title={t('employeeSettings.memoryWorkLogHistory')}>
                <Button
                  data-testid="memory-worklog-history"
                  type="text"
                  size="small"
                  icon={<HistoryOutlined />}
                  onClick={openWorkLogHistory}
                />
              </Tooltip>
              <Tooltip title={t('employeeSettings.memoryDeleteWorkLog')}>
                <Button
                  data-testid="memory-delete-worklog"
                  type="text"
                  size="small"
                  danger
                  icon={<DeleteOutlined />}
                  onClick={deleteWorkLog}
                  disabled={readonly}
                />
              </Tooltip>
            </Space>
          )}
        >
          {logLoading ? (
            <div style={{ padding: 12, textAlign: 'center' }}><Spin size="small" /></div>
          ) : !digest ? (
            renderEmptyBlock(t('employeeSettings.memoryWorkLogEmpty'))
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{
                padding: '8px 10px',
                borderRadius: 8,
                borderLeft: `3px solid ${token.colorPrimary}`,
                background: token.colorFillQuaternary,
              }}>
                <Text style={{ fontSize: 13 }}>{digest.summary}</Text>
              </div>
              {digest.highlights.length > 0 && (
                <ul className="wa-memory-compact-list">
                  {digest.highlights.slice(0, 3).map(item => <li key={item}>{item}</li>)}
                </ul>
              )}
              {digest.highlights.length > 3 && (
                <Text type="secondary" style={{ fontSize: 11 }}>+{digest.highlights.length - 3}</Text>
              )}
              {digest.open_items.length > 0 && (
                <Text type="secondary" style={{ fontSize: 11 }}>
                  {t('employeeSettings.memoryOpenItems')} · {digest.open_items.length}
                </Text>
              )}
            </div>
          )}
        </Card>

        <Card
          data-testid="memory-recent-cards"
          className="wa-memory-bento__wide"
          size="small"
          title={cardTitle(<MessageOutlined style={{ color: token.colorPrimary }} />, t('employeeSettings.memoryRecentCardsTitle'), cards.length)}
          extra={(
            <Space size={2}>
              <Tooltip title={t('employeeSettings.memoryBackfillCards')}>
                <Button
                  data-testid="memory-backfill-cards"
                  type="text"
                  size="small"
                  icon={<PlusOutlined />}
                  loading={backfilling}
                  onClick={backfillCards}
                  disabled={readonly}
                />
              </Tooltip>
              <Button
                data-testid="memory-cards-all"
                type="link"
                size="small"
                style={{ paddingInline: 4 }}
                onClick={() => setCardsDetailOpen(true)}
              >
                {t('employeeSettings.memoryCardsAll', { count: cards.length })}
              </Button>
            </Space>
          )}
        >
          {cards.length === 0 ? (
            renderEmptyBlock(t('employeeSettings.memoryRecentCardsEmpty'))
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column' }}>
              {previewCards.map((card, index) => (
                <div key={card.conversation_id} style={{ borderTop: index > 0 ? `1px solid ${token.colorBorderSecondary}` : 'none' }}>
                  {renderCardRow(card)}
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>

      <Drawer
        title={t('employeeSettings.memoryProfileTitle')}
        open={profileDetailOpen}
        onClose={() => setProfileDetailOpen(false)}
        width={560}
        destroyOnHidden
        extra={(
          <Button
            data-testid="memory-profile-drawer-edit"
            size="small"
            icon={<EditOutlined />}
            onClick={openProfileEditor}
            disabled={readonly}
          >
            {t('employeeSettings.memoryEditProfile')}
          </Button>
        )}
      >
        <div data-testid="memory-profile-detail-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {!hasProfile ? (
            <Empty description={t('employeeSettings.memoryProfileEmpty')} />
          ) : (
            <>
              {metaItems.length > 0 && (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 10 }}>
                  {metaItems.map(item => (
                    <div key={item.label} style={{ minWidth: 0 }}>
                      <Text type="secondary" style={{ fontSize: 11 }}>{item.label}</Text>
                      <div style={{ fontSize: 13, fontWeight: 500, lineHeight: '20px', overflowWrap: 'anywhere' }}>
                        {item.value}
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {(profile?.domains || []).length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {(profile?.domains || []).map(domain => renderChip(domain, true))}
                </div>
              )}
              {profileTags.map(group => (
                <div key={group.label} style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginBottom: 6 }}>
                    <Text type="secondary" style={{ fontSize: 12 }}>{group.label}</Text>
                    <Text type="secondary" style={{ fontSize: 11, opacity: 0.7 }}>{group.values.length}</Text>
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {group.values.map(value => renderChip(value))}
                  </div>
                </div>
              ))}
            </>
          )}
        </div>
      </Drawer>

      <Drawer
        title={cardTitle(<ProjectOutlined style={{ color: token.colorPrimary }} />, t('employeeSettings.memoryProjectsDrawerTitle'), entities.length)}
        open={projectsDetailOpen}
        onClose={() => setProjectsDetailOpen(false)}
        width={600}
        destroyOnHidden
        extra={(
          <Button
            data-testid="memory-drawer-add-project"
            size="small"
            type="primary"
            icon={<PlusOutlined />}
            onClick={() => openProjectEditor()}
            disabled={readonly}
          >
            {t('employeeSettings.memoryAddProject')}
          </Button>
        )}
      >
        <div data-testid="memory-projects-detail" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <Input
            data-testid="memory-projects-search"
            prefix={<SearchOutlined />}
            allowClear
            placeholder={t('employeeSettings.memoryProjectsSearchPlaceholder')}
            value={projectQuery}
            onChange={event => setProjectQuery(event.target.value)}
          />
          {filteredProjects.length === 0 ? (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={entities.length > 0
                ? t('employeeSettings.memoryProjectsNoMatch')
                : t('employeeSettings.memoryProjectsEmpty')}
            />
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {filteredProjects.map(entity => renderProjectRow(entity, true))}
            </div>
          )}
        </div>
      </Drawer>

      <Drawer
        title={cardTitle(<MessageOutlined style={{ color: token.colorPrimary }} />, t('employeeSettings.memoryCardsDrawerTitle'), cards.length)}
        open={cardsDetailOpen}
        onClose={() => setCardsDetailOpen(false)}
        width={620}
        destroyOnHidden
        extra={(
          <Button
            data-testid="memory-drawer-backfill-cards"
            size="small"
            icon={<PlusOutlined />}
            loading={backfilling}
            onClick={backfillCards}
            disabled={readonly}
          >
            {t('employeeSettings.memoryBackfillCards')}
          </Button>
        )}
      >
        <div data-testid="memory-cards-detail" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {cards.length === 0 ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t('employeeSettings.memoryRecentCardsEmpty')} />
          ) : cards.map(card => renderCardRow(card, true))}
        </div>
      </Drawer>

      <Drawer
        title={(
          <Space size={8}>
            <span>{t('employeeSettings.memoryWorkLogHistoryTitle')}</span>
            <Text type="secondary" style={{ fontSize: 12, fontWeight: 400 }}>
              {t('employeeSettings.memoryCount', { count: workLogsTotal })}
            </Text>
          </Space>
        )}
        open={workLogHistoryOpen}
        onClose={() => setWorkLogHistoryOpen(false)}
        width={600}
        destroyOnHidden
      >
        <div data-testid="memory-worklog-history-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {workLogsLoading ? (
            <div style={{ padding: 24, textAlign: 'center' }}><Spin /></div>
          ) : workLogs.length === 0 ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t('employeeSettings.memoryWorkLogHistoryEmpty')} />
          ) : workLogs.map(item => {
            const expanded = Boolean(expandedLogs[item.id])
            return (
              <div
                key={item.id}
                data-testid="memory-worklog-history-item"
                data-digest-id={item.id}
                style={{
                  padding: '10px 12px',
                  borderRadius: 10,
                  border: `1px solid ${token.colorBorderSecondary}`,
                  background: token.colorBgContainer,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <button
                    type="button"
                    className="wa-memory-group-toggle"
                    onClick={() => toggleLogExpanded(item.id)}
                    style={{ minWidth: 0, flex: 1 }}
                  >
                    {expanded
                      ? <DownOutlined style={{ fontSize: 10, flexShrink: 0 }} />
                      : <RightOutlined style={{ fontSize: 10, flexShrink: 0 }} />}
                    <Tag color="blue" style={{ margin: 0 }}>{periodLabel(item.period_type)}</Tag>
                    <Text strong style={{ fontSize: 13 }}>{item.period_key}</Text>
                    <Text type="secondary" style={{ fontSize: 11 }}>
                      {t('employeeSettings.memoryWorkLogUpdatedAt')} {formatDate(item.updated_at)}
                    </Text>
                  </button>
                  <Tooltip title={t('employeeSettings.memoryDeleteWorkLog')}>
                    <Button
                      size="small"
                      type="text"
                      danger
                      icon={<DeleteOutlined />}
                      onClick={() => deleteHistoryWorkLog(item)}
                      disabled={readonly}
                    />
                  </Tooltip>
                </div>
                <Paragraph
                  style={{ margin: '6px 0 0', fontSize: 12 }}
                  ellipsis={expanded ? undefined : { rows: 2 }}
                >
                  {item.summary}
                </Paragraph>
                {expanded && (
                  <>
                    {item.highlights.length > 0 && (
                      <div style={{ marginTop: 6 }}>
                        <Text type="secondary" style={{ fontSize: 11 }}>{t('employeeSettings.memoryHighlights')}</Text>
                        <ul className="wa-memory-compact-list">
                          {item.highlights.map(highlight => <li key={highlight}>{highlight}</li>)}
                        </ul>
                      </div>
                    )}
                    {item.open_items.length > 0 && (
                      <div style={{ marginTop: 6 }}>
                        <Text type="secondary" style={{ fontSize: 11 }}>{t('employeeSettings.memoryOpenItems')}</Text>
                        <ul className="wa-memory-compact-list">
                          {item.open_items.map(openItem => <li key={openItem}>{openItem}</li>)}
                        </ul>
                      </div>
                    )}
                    {item.projects.length > 0 && (
                      <div style={{ marginTop: 6 }}>
                        <Text type="secondary" style={{ fontSize: 11 }}>{t('employeeSettings.memoryProjectsTitle')}</Text>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
                          {item.projects.map(project => (
                            <Tag key={project.name} style={{ margin: 0 }}>
                              {project.name}{project.status ? ` · ${project.status}` : ''}
                            </Tag>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            )
          })}
          {workLogsHasMore && (
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, paddingTop: 4 }}>
              <Button
                data-testid="memory-worklog-history-more"
                size="small"
                loading={workLogsLoadingMore}
                onClick={loadMoreWorkLogs}
              >
                {t('employeeSettings.memoryLoadMore')}
              </Button>
              <Text type="secondary" style={{ fontSize: 11 }}>
                {t('employeeSettings.memoryHistoryProgress', { loaded: workLogs.length, total: workLogsTotal })}
              </Text>
            </div>
          )}
        </div>
      </Drawer>

      <Drawer
        title={t('employeeSettings.memoryProjectBriefTitle')}
        open={briefOpen}
        onClose={() => setBriefOpen(false)}
        width={560}
        destroyOnHidden
      >
        {!brief ? (
          <Empty description={t('employeeSettings.memoryProjectNoBrief')} />
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div>
              <Space size={8} wrap>
                <Text strong>{brief.entity.name}</Text>
                {brief.entity.status && <Tag>{brief.entity.status}</Tag>}
                <Text type="secondary" style={{ fontSize: 12 }}>
                  {t('employeeSettings.memoryLastActive')} {formatDateTime(brief.entity.last_seen_at || brief.entity.updated_at)}
                </Text>
              </Space>
              <Paragraph style={{ margin: '8px 0 0' }}>{brief.entity.summary}</Paragraph>
            </div>
            {brief.facts.length > 0 && (
              <div>
                <Text strong>{t('employeeSettings.memoryProjectFacts')}</Text>
                <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                  {brief.facts.map(fact => <li key={fact.id}>{fact.content}</li>)}
                </ul>
              </div>
            )}
            {brief.artifacts.length > 0 && (
              <div>
                <Text strong>{t('employeeSettings.memoryProjectArtifacts')}</Text>
                <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                  {brief.artifacts.map((artifact, index) => (
                    <li key={`${artifact.path || artifact.name}-${index}`}>
                      {artifact.name || artifact.path}
                      {artifact.path && <Text type="secondary" style={{ fontSize: 12 }}> {artifact.path}</Text>}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {brief.cards.length > 0 && (
              <div>
                <Text strong>{t('employeeSettings.memoryProjectRecentWork')}</Text>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
                  {brief.cards.map(card => (
                    <div
                      key={card.conversation_id}
                      style={{
                        padding: '8px 12px',
                        borderRadius: 8,
                        border: `1px solid ${token.colorBorderSecondary}`,
                      }}
                    >
                      <Text strong>{card.title}</Text>
                      <Paragraph type="secondary" style={{ margin: 0, fontSize: 12 }}>
                        {card.outcome || card.summary}
                      </Paragraph>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </Drawer>

      <Modal
        data-testid="memory-profile-modal"
        title={t('employeeSettings.memoryEditProfile')}
        open={profileModalOpen}
        onOk={saveProfile}
        onCancel={() => setProfileModalOpen(false)}
        confirmLoading={profileSaving}
        okText={t('common.save')}
        cancelText={t('common.cancel')}
        width={680}
        destroyOnHidden
      >
        <Form form={profileForm} layout="vertical">
          <Form.Item name="identity" label={t('employeeSettings.memoryProfileIdentity')}>
            <Input placeholder={t('employeeSettings.memoryProfileIdentityPlaceholder')} />
          </Form.Item>
          <Form.Item name="role" label={t('employeeSettings.memoryProfileRole')}>
            <Input />
          </Form.Item>
          <Form.Item name="organization" label={t('employeeSettings.memoryProfileOrganization')}>
            <Input />
          </Form.Item>
          {PROFILE_LIST_FIELDS.map(field => (
            <Form.Item
              key={field}
              name={field}
              label={t(`employeeSettings.memoryProfileField_${field}`)}
              extra={t('employeeSettings.memoryLineSeparatedHint')}
            >
              <Input.TextArea rows={field === 'domains' ? 2 : 3} />
            </Form.Item>
          ))}
        </Form>
      </Modal>

      <Modal
        data-testid="memory-project-modal"
        title={editingProject ? t('employeeSettings.memoryEditProject') : t('employeeSettings.memoryAddProject')}
        open={projectModalOpen}
        onOk={saveProject}
        onCancel={() => { setProjectModalOpen(false); setEditingProject(null) }}
        confirmLoading={projectSaving}
        okText={t('common.save')}
        cancelText={t('common.cancel')}
        destroyOnHidden
      >
        <Form form={projectForm} layout="vertical">
          <Form.Item
            name="name"
            label={t('employeeSettings.memoryProjectName')}
            rules={[{ required: true, message: t('employeeSettings.memoryProjectNameRequired') }]}
          >
            <Input />
          </Form.Item>
          <Form.Item name="status" label={t('employeeSettings.memoryProjectStatus')}>
            <Input placeholder="active / paused / done / archived" />
          </Form.Item>
          <Form.Item name="aliases" label={t('employeeSettings.memoryProjectAliases')} extra={t('employeeSettings.memoryLineSeparatedHint')}>
            <Input.TextArea rows={2} />
          </Form.Item>
          <Form.Item name="summary" label={t('employeeSettings.memoryProjectSummary')}>
            <Input.TextArea rows={3} />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        data-testid="memory-merge-modal"
        title={t('employeeSettings.memoryMergeTitle')}
        open={Boolean(mergeSource)}
        onOk={confirmMerge}
        onCancel={closeMergeModal}
        confirmLoading={merging}
        okText={t('employeeSettings.memoryMergeAction')}
        cancelText={t('common.cancel')}
        destroyOnHidden
      >
        {mergeSource && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div>
              <Text type="secondary" style={{ fontSize: 12 }}>{t('employeeSettings.memoryMergeSource')}</Text>
              <div><Text strong>{mergeSource.name}</Text></div>
            </div>
            <div>
              <Text type="secondary" style={{ fontSize: 12 }}>{t('employeeSettings.memoryMergeTarget')}</Text>
              <Select
                data-testid="memory-merge-target"
                style={{ width: '100%', marginTop: 4 }}
                showSearch
                optionFilterProp="label"
                placeholder={t('employeeSettings.memoryMergeTargetPlaceholder')}
                value={mergeTargetId}
                onChange={setMergeTargetId}
                options={mergeOptions}
                notFoundContent={<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t('employeeSettings.memoryMergeNoTargets')} />}
              />
            </div>
            <Alert type="warning" showIcon title={t('employeeSettings.memoryMergeHint')} />
          </div>
        )}
      </Modal>
    </div>
  )
}

export default React.memo(MemoryOverview)
