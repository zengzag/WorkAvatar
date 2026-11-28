import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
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
} from '@ant-design/icons'

const { Text, Paragraph } = Typography

type Period = 'day' | 'week' | 'month'

const PROFILE_GROUP_PREVIEW = 3

const PROJECT_STATUS_COLORS: Record<string, string> = {
  active: 'green',
  paused: 'orange',
  done: 'blue',
  archived: 'default',
}

const CARD_BODY_STYLE = { body: { padding: '16px 18px' } }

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
}

interface ConversationCard {
  conversation_id: string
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
  period_type: Period
  period_key: string
  summary: string
  highlights: string[]
  open_items: string[]
  projects: Array<{ name: string; status?: string }>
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
 * 记忆中心概览：把「用户画像 / 项目 / 最近会话 / 工作日志」放在记忆管理面板上方，
 * 让用户能直接看到系统记住了什么，并可刷新画像。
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
  const [projectModalOpen, setProjectModalOpen] = useState(false)
  const [editingProject, setEditingProject] = useState<MemoryEntity | null>(null)
  const [projectSaving, setProjectSaving] = useState(false)
  const [backfilling, setBackfilling] = useState(false)
  const [regeneratingId, setRegeneratingId] = useState<string | null>(null)
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({})
  const [profileForm] = Form.useForm()
  const [projectForm] = Form.useForm()

  const loadOverview = useCallback(async () => {
    setLoading(true)
    try {
      const [profileResult, entityResult, cardResult] = await Promise.all([
        window.electronAPI.employee.getMemoryProfile(),
        window.electronAPI.employee.listMemoryEntities({ employee_id: employeeId, limit: 20 }),
        employeeId
          ? window.electronAPI.employee.listMemoryCards({ employee_id: employeeId, limit: 8 })
          : Promise.resolve([]),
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
      const result = await window.electronAPI.employee.getMemoryWorkLog({ period: nextPeriod, use_llm: useLlm })
      setDigest(result?.success ? result.digest : null)
    } catch {
      setDigest(null)
    } finally {
      if (useLlm) setLogGenerating(false)
      else setLogLoading(false)
    }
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
      const result = await window.electronAPI.employee.refreshMemoryProfile()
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
      const result = await window.electronAPI.employee.updateMemoryProfile({ sections })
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
        await window.electronAPI.employee.deleteMemoryWorkLog({ period })
        message.success(t('employeeSettings.memoryWorkLogDeleted'))
        await loadWorkLog(period)
      },
    })
  }, [loadWorkLog, message, modal, period, t])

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
        gap: 10,
        padding: '20px 16px',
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

  return (
    <div data-testid="memory-overview" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <Card
        data-testid="memory-profile-card"
        title={(
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <UserOutlined style={{ color: token.colorPrimary }} />
            {t('employeeSettings.memoryProfileTitle')}
          </span>
        )}
        extra={(
          <Space size={8}>
            <Button data-testid="memory-edit-profile" icon={<EditOutlined />} onClick={openProfileEditor} disabled={readonly}>
              {t('employeeSettings.memoryEditProfile')}
            </Button>
            <Button
              data-testid="memory-refresh-profile"
              icon={<ReloadOutlined />}
              onClick={handleRefreshProfile}
              loading={refreshing}
              disabled={readonly}
            >
              {t('employeeSettings.memoryRefreshProfile')}
            </Button>
          </Space>
        )}
        styles={CARD_BODY_STYLE}
      >
        {loading ? (
          <div style={{ padding: 24, textAlign: 'center' }}><Spin /></div>
        ) : !hasProfile ? (
          renderEmptyBlock(t('employeeSettings.memoryProfileEmpty'))
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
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
            {profileTags.length > 0 && (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: 14 }}>
                {profileTags.map(group => {
                  const expanded = Boolean(expandedGroups[group.label])
                  const hiddenCount = group.values.length - PROFILE_GROUP_PREVIEW
                  const visible = expanded || hiddenCount <= 0
                    ? group.values
                    : group.values.slice(0, PROFILE_GROUP_PREVIEW)
                  return (
                    <div key={group.label} style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginBottom: 6 }}>
                        <Text type="secondary" style={{ fontSize: 12 }}>{group.label}</Text>
                        <Text type="secondary" style={{ fontSize: 11, opacity: 0.7 }}>{group.values.length}</Text>
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                        {visible.map(value => renderChip(value))}
                        {hiddenCount > 0 && (
                          <Button
                            type="link"
                            size="small"
                            style={{ padding: 0, height: 22, fontSize: 12 }}
                            onClick={() => setExpandedGroups(prev => ({ ...prev, [group.label]: !expanded }))}
                          >
                            {expanded
                              ? t('employeeSettings.memoryCollapse')
                              : t('employeeSettings.memoryShowMore', { count: hiddenCount })}
                          </Button>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </Card>

      <Card
        data-testid="memory-projects-card"
        title={(
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <ProjectOutlined style={{ color: token.colorPrimary }} />
            {t('employeeSettings.memoryProjectsTitle')}
          </span>
        )}
        extra={(
          <Button
            data-testid="memory-add-project"
            size="small"
            icon={<PlusOutlined />}
            onClick={() => openProjectEditor()}
            disabled={readonly}
          >
            {t('employeeSettings.memoryAddProject')}
          </Button>
        )}
        styles={CARD_BODY_STYLE}
      >
        {entities.length === 0 ? (
          renderEmptyBlock(
            t('employeeSettings.memoryProjectsEmpty'),
            <Button size="small" icon={<PlusOutlined />} onClick={() => openProjectEditor()} disabled={readonly}>
              {t('employeeSettings.memoryAddProject')}
            </Button>
          )
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: 12 }}>
            {entities.map(entity => (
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
                  padding: '12px 14px',
                  borderRadius: 10,
                  border: `1px solid ${token.colorBorderSecondary}`,
                  background: token.colorBgContainer,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}>
                  <div style={{ minWidth: 0 }}>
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
                      style={{ margin: '4px 0 0', fontSize: 12 }}
                      ellipsis={{ rows: 2 }}
                    >
                      {entity.summary || t('employeeSettings.memoryProjectNoBrief')}
                    </Paragraph>
                  </div>
                  <Dropdown
                    trigger={['click']}
                    menu={{
                      items: [
                        { key: 'edit', label: t('common.edit'), icon: <EditOutlined /> },
                        { key: 'delete', label: t('common.delete'), icon: <DeleteOutlined />, danger: true },
                      ],
                      onClick: ({ key, domEvent }) => {
                        domEvent.stopPropagation()
                        if (key === 'edit') openProjectEditor(entity)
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
                  marginTop: 8,
                  fontSize: 11,
                  color: token.colorTextTertiary,
                }}>
                  <span>{formatDate(entity.updated_at)}</span>
                  {(entity.aliases || []).length > 0 && (
                    <span>{t('employeeSettings.memoryProjectAliases')} · {(entity.aliases || []).length}</span>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      <Card
        data-testid="memory-recent-cards"
        title={(
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <MessageOutlined style={{ color: token.colorPrimary }} />
            {t('employeeSettings.memoryRecentCardsTitle')}
          </span>
        )}
        extra={(
          <Button
            data-testid="memory-backfill-cards"
            size="small"
            icon={<PlusOutlined />}
            loading={backfilling}
            onClick={backfillCards}
            disabled={readonly}
          >
            {t('employeeSettings.memoryBackfillCards')}
          </Button>
        )}
        styles={CARD_BODY_STYLE}
      >
        {cards.length === 0 ? (
          renderEmptyBlock(t('employeeSettings.memoryRecentCardsEmpty'))
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {cards.map(card => (
              <div
                key={card.conversation_id}
                data-testid="memory-card-item"
                data-conversation-id={card.conversation_id}
                className="wa-memory-card"
                style={{
                  padding: '10px 12px',
                  borderRadius: 10,
                  border: `1px solid ${token.colorBorderSecondary}`,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
                      <Text strong style={{ fontSize: 13 }}>{card.title}</Text>
                      <Text type="secondary" style={{ fontSize: 11 }}>
                        {formatDate(card.conversation_at || card.updated_at)}
                      </Text>
                    </div>
                    <Paragraph type="secondary" style={{ margin: '4px 0 0', fontSize: 12 }} ellipsis={{ rows: 2 }}>
                      {card.outcome || card.summary}
                    </Paragraph>
                  </div>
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
                </div>
                {(card.tags || []).length > 0 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 6 }}>
                    {card.tags.map(tag => <Tag key={tag} style={{ margin: 0 }}>{tag}</Tag>)}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>

      <Card
        data-testid="memory-worklog"
        title={(
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <CalendarOutlined style={{ color: token.colorPrimary }} />
            {t('employeeSettings.memoryWorkLogTitle')}
          </span>
        )}
        extra={(
          <Space size={8} wrap>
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
            <Button
              data-testid="memory-generate-summary"
              size="small"
              icon={<BulbOutlined />}
              loading={logGenerating}
              onClick={() => loadWorkLog(period, true)}
            >
              {t('employeeSettings.memoryGenerateSummary')}
            </Button>
            <Tooltip title={t('employeeSettings.memoryDeleteWorkLog')}>
              <Button
                data-testid="memory-delete-worklog"
                size="small"
                danger
                icon={<DeleteOutlined />}
                onClick={deleteWorkLog}
                disabled={readonly}
              />
            </Tooltip>
          </Space>
        )}
        styles={CARD_BODY_STYLE}
      >
        {logLoading ? (
          <div style={{ padding: 24, textAlign: 'center' }}><Spin /></div>
        ) : !digest ? (
          renderEmptyBlock(t('employeeSettings.memoryWorkLogEmpty'))
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{
              padding: '10px 12px',
              borderRadius: 10,
              borderLeft: `3px solid ${token.colorPrimary}`,
              background: token.colorFillQuaternary,
            }}>
              <Text>{digest.summary}</Text>
            </div>
            {digest.highlights.length > 0 && (
              <div>
                <Text type="secondary" style={{ fontSize: 12 }}>{t('employeeSettings.memoryHighlights')}</Text>
                <ul style={{ margin: '4px 0 0', paddingLeft: 18, fontSize: 12 }}>
                  {digest.highlights.map(item => <li key={item}>{item}</li>)}
                </ul>
              </div>
            )}
            {digest.open_items.length > 0 && (
              <div>
                <Text type="secondary" style={{ fontSize: 12 }}>{t('employeeSettings.memoryOpenItems')}</Text>
                <ul style={{ margin: '4px 0 0', paddingLeft: 18, fontSize: 12 }}>
                  {digest.open_items.map(item => <li key={item}>{item}</li>)}
                </ul>
              </div>
            )}
          </div>
        )}
      </Card>

      <Drawer
        title={t('employeeSettings.memoryProjectBriefTitle')}
        open={briefOpen}
        onClose={() => setBriefOpen(false)}
        width={560}
      >
        {!brief ? (
          <Empty description={t('employeeSettings.memoryProjectNoBrief')} />
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div>
              <Space size={8}>
                <Text strong>{brief.entity.name}</Text>
                {brief.entity.status && <Tag>{brief.entity.status}</Tag>}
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
              <Input.TextArea rows={2} />
            </Form.Item>
          ))}
        </Form>
      </Modal>

      <Modal
        data-testid="memory-project-modal"
        title={t(editingProject ? 'employeeSettings.memoryEditProject' : 'employeeSettings.memoryAddProject')}
        open={projectModalOpen}
        onOk={saveProject}
        onCancel={() => { setProjectModalOpen(false); setEditingProject(null) }}
        confirmLoading={projectSaving}
        okText={t('common.save')}
        cancelText={t('common.cancel')}
        width={560}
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
            <Input />
          </Form.Item>
          <Form.Item
            name="aliases"
            label={t('employeeSettings.memoryProjectAliases')}
            extra={t('employeeSettings.memoryLineSeparatedHint')}
          >
            <Input.TextArea rows={2} />
          </Form.Item>
          <Form.Item name="summary" label={t('employeeSettings.memoryProjectSummary')}>
            <Input.TextArea rows={3} />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  )
}

export default React.memo(MemoryOverview)
