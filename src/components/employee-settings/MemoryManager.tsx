import React, { useState, useEffect, useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Card,
  Button,
  Empty,
  Typography,
  App,
  Modal,
  Form,
  Input,
  Tag,
  Space,
  Tooltip,
  Switch,
  Alert,
  Progress,
  Select,
  Spin,
  theme,
} from 'antd'
import {
  PlusOutlined,
  DeleteOutlined,
  PushpinOutlined,
  PushpinFilled,
  EditOutlined,
  SearchOutlined,
  CompressOutlined,
  RestOutlined,
  DownOutlined,
  UpOutlined,
} from '@ant-design/icons'
import { getSceneDefaultModel } from '../../utils/default-model'
import { isAlwaysOnEligible } from '../../../electron/shared/memory-always-on'
import {
  MEMORY_ALWAYS_ON_MAX_CHARS,
  MEMORY_ALWAYS_ON_MAX_COUNT,
  MEMORY_CONTENT_MAX_CHARS,
  MEMORY_MAX_CHARS,
  MEMORY_MAX_COUNT,
} from '../../../electron/shared/memory-metrics'

const { Text, Paragraph } = Typography

type MemoryScope = 'employee' | 'global'

interface MemoryItem {
  id: string
  employee_id: string | null
  scope: MemoryScope
  key: string
  topic: string
  content: string
  is_pinned: number
  source: 'auto' | 'manual'
  importance: 'critical' | 'normal' | 'low'
  memory_type?: 'fact' | 'preference' | 'constraint' | 'pitfall' | 'conclusion'
  confidence?: number
  source_kind?: string
  source_id?: string
  usage_count?: number
  valid_to?: number | null
  created_at: number
  updated_at: number
  last_referenced_at: number | null
  deleted_at: number | null
}

interface MemoryStats {
  count: number
  /** 记忆库容量（字符当量：CJK 计 1，其余计 0.5），由主进程计算 */
  totalChars: number
  pinnedCount: number
  autoCount: number
  manualCount: number
  oldestTimestamp: number | null
  staleCount: number
}

export interface MemoryManagerProps {
  /** 作用域：employee=员工记忆（需 employeeId）；global=全局记忆 */
  scope: MemoryScope
  employeeId?: string
  /** 只读模式（注册员工）：列表只读（开关仍可切换） */
  readonly?: boolean
  /** 是否展示启用开关（仅员工记忆使用） */
  showEnableSwitch?: boolean
  enabled?: boolean
  onEnabledChange?: (enabled: boolean) => void
  /** 卡片标题；不传使用默认「跨任务记忆」 */
  title?: string
  /** 卡片下方说明文案 */
  hint?: string
}

// 记忆主题常量（值为后端 LLM 提取时写入的中文标识）
const MEMORY_TOPIC = {
  USER_PREFERENCE: '用户偏好',
  DECISION: '决策结论',
  FACT: '事实知识',
} as const

// 主题对应的标签颜色
const TOPIC_COLORS: Record<string, string> = {
  [MEMORY_TOPIC.USER_PREFERENCE]: 'blue',
  [MEMORY_TOPIC.DECISION]: 'green',
  [MEMORY_TOPIC.FACT]: 'orange',
}

const MEMORY_TYPE_COLORS: Record<string, string> = {
  fact: 'default',
  preference: 'blue',
  constraint: 'red',
  pitfall: 'orange',
  conclusion: 'green',
}

const MEMORY_TYPE_OPTIONS = ['fact', 'preference', 'constraint', 'pitfall', 'conclusion'] as const

const IMPORTANCE_ORDER: Record<MemoryItem['importance'], number> = {
  critical: 0,
  normal: 1,
  low: 2,
}

/**
 * 记忆管理面板（共享组件）：
 * 员工记忆（员工设置抽屉「记忆」Tab）与全局记忆（设置页「记忆」Tab）复用同一套
 * 列表 / 搜索 / 增删改 / 回收站 / 精炼逻辑，仅作用域参数不同。
 */
const MemoryManager: React.FC<MemoryManagerProps> = ({
  scope,
  employeeId,
  readonly,
  showEnableSwitch = false,
  enabled = true,
  onEnabledChange,
  title,
  hint,
}) => {
  const { t } = useTranslation()
  const { message, modal } = App.useApp()
  const { token } = theme.useToken()
  const [memories, setMemories] = useState<MemoryItem[]>([])
  const [stats, setStats] = useState<MemoryStats | null>(null)
  const [loading, setLoading] = useState(false)
  const [consolidating, setConsolidating] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [typeFilter, setTypeFilter] = useState<string>('all')
  const [importanceFilter, setImportanceFilter] = useState<string>('all')
  const [isAddModalOpen, setIsAddModalOpen] = useState(false)
  const [editingMemory, setEditingMemory] = useState<MemoryItem | null>(null)
  const [addForm] = Form.useForm()
  const [trashOpen, setTrashOpen] = useState(false)
  const [trashMemories, setTrashMemories] = useState<MemoryItem[]>([])
  const [trashLoading, setTrashLoading] = useState(false)
  const [collapsed, setCollapsed] = useState(false)

  /** 作用域参数：全局记忆不带 employee_id */
  const scopeParams = useMemo(
    () => (scope === 'global'
      ? { scope: 'global' as const }
      : { scope: 'employee' as const, employee_id: employeeId }),
    [scope, employeeId]
  )

  const active = showEnableSwitch ? enabled : true

  const loadMemories = useCallback(async () => {
    if (!active) return
    setLoading(true)
    try {
      const [memResult, statsResult] = await Promise.all([
        window.electronAPI.employee.listMemories(scopeParams),
        window.electronAPI.employee.getMemoryStats(scopeParams),
      ])
      setMemories(memResult || [])
      setStats(statsResult || null)
    } catch {
      message.error(t('employeeSettings.memoryLoadFailed'))
    } finally {
      setLoading(false)
    }
  }, [active, scopeParams, message, t])

  useEffect(() => {
    if (active) {
      loadMemories()
    }
  }, [loadMemories, active])

  const handleSearch = useCallback(async () => {
    if (!searchQuery.trim()) {
      loadMemories()
      return
    }
    setLoading(true)
    try {
      const result = await window.electronAPI.employee.searchMemories({
        ...scopeParams,
        query: searchQuery,
      })
      setMemories(result || [])
    } catch {
      message.error(t('employeeSettings.memorySearchFailed'))
    } finally {
      setLoading(false)
    }
  }, [scopeParams, searchQuery, loadMemories, message, t])

  const handleAddMemory = useCallback(async (values: any) => {
    try {
      await window.electronAPI.employee.createMemory({
        ...scopeParams,
        content: values.content,
        source: 'manual',
        importance: values.importance || 'normal',
        memory_type: values.memory_type || 'preference',
      })
      message.success(t('employeeSettings.memoryCreated'))
      setIsAddModalOpen(false)
      addForm.resetFields()
      loadMemories()
    } catch {
      message.error(t('common.saveFailed'))
    }
  }, [scopeParams, message, t, addForm, loadMemories])

  const handleEditMemory = useCallback(async (values: any) => {
    if (!editingMemory) return
    try {
      await window.electronAPI.employee.updateMemory({
        id: editingMemory.id,
        content: values.content,
        importance: values.importance,
        memory_type: values.memory_type,
      })
      message.success(t('employeeSettings.memoryUpdated'))
      setIsAddModalOpen(false)
      setEditingMemory(null)
      addForm.resetFields()
      loadMemories()
    } catch {
      message.error(t('common.saveFailed'))
    }
  }, [editingMemory, message, t, addForm, loadMemories])

  const handleDeleteMemory = useCallback((memory: MemoryItem) => {
    modal.confirm({
      title: t('employeeSettings.confirmDeleteMemory'),
      content: memory.content,
      okText: t('common.delete'),
      cancelText: t('common.cancel'),
      okButtonProps: { danger: true },
      onOk: async () => {
        try {
          await window.electronAPI.employee.deleteMemory(memory.id)
          message.success(t('common.deleted'))
          loadMemories()
        } catch {
          message.error(t('common.deleteFailed'))
        }
      },
    })
  }, [modal, message, t, loadMemories])

  const handleTogglePin = useCallback(async (memory: MemoryItem) => {
    try {
      await window.electronAPI.employee.togglePinMemory(memory.id)
      message.success(memory.is_pinned ? t('employeeSettings.memoryUnpinned') : t('employeeSettings.memoryPinned'))
      loadMemories()
    } catch {
      message.error(t('employeeSettings.operationFailed'))
    }
  }, [message, t, loadMemories])

  const handleConsolidate = useCallback(async () => {
    let providerId: string | undefined
    let modelId: string | undefined
    try {
      // 优先使用「记忆提取」场景模型，回退到「工作台」场景模型
      const sceneModel = await getSceneDefaultModel('memory')
        || await getSceneDefaultModel('workbench')
      if (sceneModel?.provider_id) {
        providerId = sceneModel.provider_id
        modelId = sceneModel.model_id
      } else {
        // 最终回退：第一个 provider
        const providers = await window.electronAPI.llm.getProviders()
        const defaultProvider = (providers && providers.length > 0)
          ? providers[0]
          : null
        if (defaultProvider) {
          providerId = defaultProvider.id
          modelId = defaultProvider.model
        }
      }
    } catch {}

    if (!providerId) {
      message.warning(t('employeeSettings.memoryNoProvider'))
      return
    }
    setConsolidating(true)
    try {
      const result = await window.electronAPI.employee.consolidateMemories({
        ...scopeParams,
        provider_id: providerId,
        model_id: modelId,
      })
      if (result.success) {
        const { deleted, merged, simplified } = result
        message.success(
          t('employeeSettings.memoryConsolidated', { deleted, merged, simplified })
        )
        loadMemories()
      } else {
        message.error(result.error || t('employeeSettings.memoryConsolidateFailed'))
      }
    } catch {
      message.error(t('employeeSettings.memoryConsolidateFailed'))
    } finally {
      setConsolidating(false)
    }
  }, [scopeParams, message, t, loadMemories])

  const loadTrash = useCallback(async () => {
    setTrashLoading(true)
    try {
      const result = await window.electronAPI.employee.listTrashedMemories(scopeParams)
      setTrashMemories(result || [])
    } catch {
      message.error(t('employeeSettings.memoryLoadFailed'))
    } finally {
      setTrashLoading(false)
    }
  }, [scopeParams, message, t])

  const handleRestoreMemory = useCallback(async (id: string) => {
    try {
      await window.electronAPI.employee.restoreMemory(id)
      message.success(t('employeeSettings.memoryRestored'))
      loadTrash()
      loadMemories()
    } catch {
      message.error(t('employeeSettings.operationFailed'))
    }
  }, [message, t, loadTrash, loadMemories])

  const handlePurgeMemory = useCallback((memory: MemoryItem) => {
    modal.confirm({
      title: t('employeeSettings.memoryPurge'),
      content: memory.content,
      okText: t('common.delete'),
      cancelText: t('common.cancel'),
      okButtonProps: { danger: true },
      onOk: async () => {
        try {
          await window.electronAPI.employee.purgeMemory(memory.id)
          message.success(t('employeeSettings.memoryPurged'))
          loadTrash()
        } catch {
          message.error(t('common.deleteFailed'))
        }
      },
    })
  }, [modal, message, t, loadTrash])

  const handleEmptyTrash = useCallback(() => {
    modal.confirm({
      title: t('employeeSettings.memoryEmptyTrash'),
      content: t('employeeSettings.memoryConfirmEmptyTrash'),
      okText: t('common.delete'),
      cancelText: t('common.cancel'),
      okButtonProps: { danger: true },
      onOk: async () => {
        try {
          await window.electronAPI.employee.emptyTrash(scopeParams)
          message.success(t('employeeSettings.memoryTrashEmptied'))
          loadTrash()
        } catch {
          message.error(t('common.deleteFailed'))
        }
      },
    })
  }, [modal, message, t, scopeParams, loadTrash])

  const openTrash = useCallback(() => {
    setTrashOpen(true)
    loadTrash()
  }, [loadTrash])

  const openAddModal = useCallback(() => {
    setEditingMemory(null)
    addForm.resetFields()
    setIsAddModalOpen(true)
  }, [addForm])

  const openEditModal = useCallback((memory: MemoryItem) => {
    setEditingMemory(memory)
    addForm.setFieldsValue({
      content: memory.content,
      importance: memory.importance,
      memory_type: memory.memory_type || 'preference',
    })
    setIsAddModalOpen(true)
  }, [addForm])

  const handleModalOk = useCallback(async () => {
    try {
      const values = await addForm.validateFields()
      if (editingMemory) {
        await handleEditMemory(values)
      } else {
        await handleAddMemory(values)
      }
    } catch {}
  }, [addForm, editingMemory, handleEditMemory, handleAddMemory])

  const filteredMemories = useMemo(() => {
    return memories.filter(m => {
      if (typeFilter !== 'all' && (m.memory_type || 'fact') !== typeFilter) return false
      if (importanceFilter !== 'all' && m.importance !== importanceFilter) return false
      return true
    })
  }, [memories, typeFilter, importanceFilter])

  // 常驻分组：与后端 selectAlwaysOnMemories 同规则（置顶，或与项目无关的通用关键偏好/约束，取前 12）
  const alwaysOnList = useMemo(() => {
    return filteredMemories
      .filter(m => isAlwaysOnEligible(m))
      .sort((a, b) => {
        if (a.is_pinned !== b.is_pinned) return b.is_pinned - a.is_pinned
        if (IMPORTANCE_ORDER[a.importance] !== IMPORTANCE_ORDER[b.importance]) {
          return IMPORTANCE_ORDER[a.importance] - IMPORTANCE_ORDER[b.importance]
        }
        return b.updated_at - a.updated_at
      })
      .slice(0, MEMORY_ALWAYS_ON_MAX_COUNT)
  }, [filteredMemories])
  const onDemandList = useMemo(() => {
    const alwaysOnIds = new Set(alwaysOnList.map(m => m.id))
    return filteredMemories.filter(m => !alwaysOnIds.has(m.id))
  }, [filteredMemories, alwaysOnList])
  const alwaysOnChars = useMemo(
    () => alwaysOnList.reduce((sum, m) => sum + m.content.length + 3, 0),
    [alwaysOnList]
  )
  const alwaysOnPercent = Math.min(100, Math.round((alwaysOnChars / MEMORY_ALWAYS_ON_MAX_CHARS) * 100))
  const capacityPercent = stats ? Math.min(100, Math.round((stats.totalChars / MEMORY_MAX_CHARS) * 100)) : 0
  const capacityColor = capacityPercent > 80 ? token.colorError : capacityPercent > 60 ? token.colorWarning : token.colorPrimary
  const statPanelStyle: React.CSSProperties = {
    padding: '12px 14px',
    borderRadius: 10,
    border: `1px solid ${token.colorBorderSecondary}`,
    background: token.colorFillQuaternary,
  }

  const renderMemoryItem = (m: MemoryItem) => (
    <div
      key={m.id}
      data-testid="memory-item"
      data-memory-id={m.id}
      data-memory-type={m.memory_type || 'fact'}
      className="wa-memory-item"
      style={{
        padding: '12px 16px',
        borderRadius: 8,
        border: `1px solid ${m.is_pinned ? token.colorPrimary : token.colorBorderSecondary}`,
        background: m.is_pinned ? token.colorPrimaryBg : token.colorBgContainer,
        transition: 'all 0.2s',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4, flexWrap: 'wrap' }}>
            {m.source === 'auto' && (
              <>
                <Tag color={TOPIC_COLORS[m.topic] || 'default'} style={{ margin: 0 }}>
                  {m.topic}
                </Tag>
                <Tag style={{ margin: 0 }}>{t('employeeSettings.memorySourceAuto')}</Tag>
              </>
            )}
            {m.source === 'manual' && (
              <Tag color="purple" style={{ margin: 0 }}>{t('employeeSettings.memorySourceManual')}</Tag>
            )}
            {m.memory_type && (
              <Tag color={MEMORY_TYPE_COLORS[m.memory_type] || 'default'} style={{ margin: 0 }}>
                {t(`employeeSettings.memoryType_${m.memory_type}`)}
              </Tag>
            )}
            {typeof m.valid_to === 'number' && m.valid_to > 0 && m.valid_to <= Math.floor(Date.now() / 1000) && (
              <Tag color="red" style={{ margin: 0 }}>{t('employeeSettings.memoryExpired')}</Tag>
            )}
            {(m.usage_count || 0) > 0 && (
              <Text type="secondary" style={{ fontSize: 12 }}>
                {t('employeeSettings.memoryUsageCount', { count: m.usage_count })}
              </Text>
            )}
            {m.importance === 'critical' && (
              <Tag color="red" style={{ margin: 0 }}>{t('employeeSettings.memoryImportanceCritical')}</Tag>
            )}
            {m.importance === 'low' && (
              <Tag style={{ margin: 0 }}>{t('employeeSettings.memoryImportanceLow')}</Tag>
            )}
            {m.source === 'auto' && (
              <Text type="secondary" style={{ fontSize: 12 }}>
                {m.key}
              </Text>
            )}
          </div>
          <Paragraph style={{ margin: 0 }} ellipsis={{ rows: 3, expandable: true, symbol: t('employeeSettings.expand') }}>
            {m.content}
          </Paragraph>
        </div>
        <Space size={4} style={{ flexShrink: 0 }}>
          <Tooltip title={m.is_pinned ? t('employeeSettings.unpinMemory') : t('employeeSettings.pinMemory')}>
            <Button
              data-testid="memory-item-pin"
              type="text"
              size="small"
              icon={m.is_pinned ? <PushpinFilled style={{ color: token.colorPrimary }} /> : <PushpinOutlined />}
              onClick={() => handleTogglePin(m)}
              disabled={readonly}
            />
          </Tooltip>
          <Tooltip title={t('common.edit')}>
            <Button
              data-testid="memory-item-edit"
              type="text"
              size="small"
              icon={<EditOutlined />}
              onClick={() => openEditModal(m)}
              disabled={readonly}
            />
          </Tooltip>
          <Tooltip title={t('common.delete')}>
            <Button
              data-testid="memory-item-delete"
              type="text"
              size="small"
              danger
              icon={<DeleteOutlined />}
              onClick={() => handleDeleteMemory(m)}
              disabled={readonly}
            />
          </Tooltip>
        </Space>
      </div>
    </div>
  )

  return (
    <div data-testid="memory-manager" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <Card
        title={title || t('employeeSettings.memoryTitle')}
        styles={{ body: { padding: '16px 18px' } }}
        extra={
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
            <Tooltip title={collapsed ? t('employeeSettings.expand') : t('employeeSettings.memoryCollapse')}>
              <Button
                data-testid="memory-manager-toggle"
                type="text"
                size="small"
                aria-expanded={!collapsed}
                icon={collapsed ? <DownOutlined /> : <UpOutlined />}
                onClick={() => setCollapsed(value => !value)}
              />
            </Tooltip>
            {showEnableSwitch && (
              <Switch
                checked={enabled}
                onChange={onEnabledChange}
                checkedChildren={t('employeeSettings.memoryOn')}
                unCheckedChildren={t('employeeSettings.memoryOff')}
              />
            )}
            {active && (
              <>
                <Tooltip title={t('employeeSettings.memoryTrashHint')}>
                  <Button icon={<DeleteOutlined />} onClick={openTrash} disabled={readonly}>
                    {t('employeeSettings.memoryTrash')}
                  </Button>
                </Tooltip>
                <Button data-testid="memory-add" type="primary" icon={<PlusOutlined />} onClick={openAddModal} disabled={readonly}>
                  {t('employeeSettings.addMemory')}
                </Button>
              </>
            )}
          </div>
        }
      >
        {collapsed ? null : !active ? (
          <Alert
            type="info"
            title={t('employeeSettings.memoryDisabledHint')}
            showIcon
          />
        ) : (
          <>
            {hint && (
              <Alert
                type="info"
                title={hint}
                showIcon
                style={{ marginBottom: 16 }}
              />
            )}
            {stats && (
              <div style={{ marginBottom: 16 }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
                  {/* 常驻块：受每轮注入上限约束 */}
                  <div style={statPanelStyle}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                      <Text style={{ fontSize: 12, fontWeight: 500 }}>
                        {t('employeeSettings.memoryAlwaysOnUsage')}
                      </Text>
                      <Text type="secondary" style={{ fontSize: 11 }}>
                        {t('employeeSettings.memoryUsageValue', {
                          count: alwaysOnList.length,
                          maxCount: MEMORY_ALWAYS_ON_MAX_COUNT,
                          chars: alwaysOnChars,
                          maxChars: MEMORY_ALWAYS_ON_MAX_CHARS,
                        })}
                      </Text>
                    </div>
                    <Progress percent={alwaysOnPercent} size="small" showInfo={false} style={{ marginBottom: 6 }} />
                    <Text type="secondary" style={{ fontSize: 11 }}>
                      {t('employeeSettings.memoryAlwaysOnHint')}
                    </Text>
                  </div>

                  {/* 记忆库：不自动注入，仅受总量上限约束 */}
                  <div style={statPanelStyle}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                      <Text style={{ fontSize: 12, fontWeight: 500 }}>
                        {t('employeeSettings.memoryLibraryUsage')}
                      </Text>
                      <Text type="secondary" style={{ fontSize: 11 }}>
                        {t('employeeSettings.memoryUsageValueWeighted', {
                          count: stats.count,
                          maxCount: MEMORY_MAX_COUNT,
                          chars: stats.totalChars,
                          maxChars: MEMORY_MAX_CHARS,
                        })}
                      </Text>
                    </div>
                    <Progress
                      percent={capacityPercent}
                      strokeColor={capacityColor}
                      size="small"
                      style={{ marginBottom: 6 }}
                    />
                    <Text type="secondary" style={{ fontSize: 11 }}>
                      {t('employeeSettings.memoryLibraryHint')}
                    </Text>
                  </div>
                </div>

                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 12 }}>
                  <Tag>{t('employeeSettings.memoryCount', { count: stats.count })}</Tag>
                  <Tag color="blue">{t('employeeSettings.memoryPinnedCount', { count: stats.pinnedCount })}</Tag>
                  <Tag color="orange">{t('employeeSettings.memoryAutoCount', { count: stats.autoCount })}</Tag>
                  <Tag color="purple">{t('employeeSettings.memoryManualCount', { count: stats.manualCount })}</Tag>
                  {stats.staleCount > 0 && (
                    <Tag color="red">{t('employeeSettings.memoryStaleCount', { count: stats.staleCount })}</Tag>
                  )}
                  <Button
                    size="small"
                    icon={<CompressOutlined />}
                    onClick={handleConsolidate}
                    loading={consolidating}
                    disabled={consolidating || readonly}
                  >
                    {t('employeeSettings.consolidateMemories')}
                  </Button>
                </div>
              </div>
            )}

            <div style={{ marginBottom: 16, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <Input
                data-testid="memory-search-input"
                placeholder={t('employeeSettings.searchMemory')}
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                onPressEnter={handleSearch}
                prefix={<SearchOutlined />}
                allowClear
                onClear={() => { setSearchQuery(''); loadMemories() }}
                style={{ flex: 1, minWidth: 220 }}
              />
              <Button onClick={handleSearch} loading={loading}>
                {t('employeeSettings.searchMemoryBtn')}
              </Button>
              <Select
                data-testid="memory-type-filter"
                value={typeFilter}
                onChange={setTypeFilter}
                style={{ width: 150 }}
                options={[
                  { value: 'all', label: t('employeeSettings.memoryFilterAllTypes') },
                  ...MEMORY_TYPE_OPTIONS.map(type => ({
                    value: type,
                    label: t(`employeeSettings.memoryType_${type}`),
                  })),
                ]}
              />
              <Select
                data-testid="memory-importance-filter"
                value={importanceFilter}
                onChange={setImportanceFilter}
                style={{ width: 130 }}
                options={[
                  { value: 'all', label: t('employeeSettings.memoryFilterAllImportance') },
                  { value: 'critical', label: t('employeeSettings.memoryImportanceCritical') },
                  { value: 'normal', label: t('employeeSettings.memoryImportanceNormal') },
                  { value: 'low', label: t('employeeSettings.memoryImportanceLow') },
                ]}
              />
            </div>

            {filteredMemories.length > 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
                    <Text strong>{t('employeeSettings.memorySectionAlwaysOn')}</Text>
                    <Tag color="blue" style={{ margin: 0 }}>{alwaysOnList.length}</Tag>
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      {t('employeeSettings.memorySectionAlwaysOnDesc')}
                    </Text>
                  </div>
                  {alwaysOnList.length > 0 ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      {alwaysOnList.map(renderMemoryItem)}
                    </div>
                  ) : (
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      {t('employeeSettings.memorySectionAlwaysOnEmpty')}
                    </Text>
                  )}
                </div>

                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
                    <Text strong>{t('employeeSettings.memorySectionOnDemand')}</Text>
                    <Tag style={{ margin: 0 }}>{onDemandList.length}</Tag>
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      {t('employeeSettings.memorySectionOnDemandDesc')}
                    </Text>
                  </div>
                  {onDemandList.length > 0 ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      {onDemandList.map(renderMemoryItem)}
                    </div>
                  ) : (
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      {t('employeeSettings.memorySectionOnDemandEmpty')}
                    </Text>
                  )}
                </div>
              </div>
            ) : (
              <Empty description={memories.length > 0 ? t('employeeSettings.memoryNoMatch') : t('employeeSettings.noMemories')} />
            )}
          </>
        )}
      </Card>

      <Modal
        data-testid="memory-edit-modal"
        title={editingMemory ? t('employeeSettings.editMemory') : t('employeeSettings.addMemory')}
        open={isAddModalOpen}
        onOk={handleModalOk}
        onCancel={() => { setIsAddModalOpen(false); setEditingMemory(null); addForm.resetFields() }}
        okText={editingMemory ? t('common.save') : t('common.add')}
        cancelText={t('common.cancel')}
      >
        <Form form={addForm} layout="vertical">
          <Form.Item
            name="content"
            label={t('employeeSettings.memoryContent')}
            rules={[{ required: true, message: t('employeeSettings.memoryContentRequired') }]}
          >
            <Input.TextArea
              rows={4}
              maxLength={MEMORY_CONTENT_MAX_CHARS}
              showCount
              placeholder={t('employeeSettings.memoryContentPlaceholder')}
            />
          </Form.Item>
          <Form.Item
            name="memory_type"
            label={t('employeeSettings.memoryType')}
            initialValue="preference"
          >
            <Select
              options={MEMORY_TYPE_OPTIONS.map(type => ({
                value: type,
                label: t(`employeeSettings.memoryType_${type}`),
              }))}
            />
          </Form.Item>
          <Form.Item
            name="importance"
            label={t('employeeSettings.memoryImportance')}
            initialValue="normal"
            extra={t('employeeSettings.memoryAlwaysOnEligibleHint')}
          >
            <Select>
              <Select.Option value="critical">{t('employeeSettings.memoryImportanceCritical')}</Select.Option>
              <Select.Option value="normal">{t('employeeSettings.memoryImportanceNormal')}</Select.Option>
              <Select.Option value="low">{t('employeeSettings.memoryImportanceLow')}</Select.Option>
            </Select>
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={t('employeeSettings.memoryTrashTitle')}
        open={trashOpen}
        onCancel={() => setTrashOpen(false)}
        footer={trashMemories.length > 0 ? (
          <Space>
            <Button onClick={() => setTrashOpen(false)}>{t('common.close')}</Button>
            <Button danger icon={<DeleteOutlined />} onClick={handleEmptyTrash}>
              {t('employeeSettings.memoryEmptyTrash')}
            </Button>
          </Space>
        ) : (
          <Button onClick={() => setTrashOpen(false)}>{t('common.close')}</Button>
        )}
        width={640}
      >
        <div style={{ marginBottom: 12 }}>
          <Text type="secondary" style={{ fontSize: 12 }}>
            {t('employeeSettings.memoryTrashHint')}
          </Text>
        </div>
        {trashLoading ? (
          <div style={{ padding: 24, textAlign: 'center' }}>
            <Spin />
          </div>
        ) : trashMemories.length === 0 ? (
          <Empty description={t('employeeSettings.memoryTrashEmpty')} />
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 400, overflowY: 'auto' }}>
            {trashMemories.map(m => (
              <div
                key={m.id}
                style={{
                  padding: '10px 14px',
                  borderRadius: 8,
                  border: `1px solid ${token.colorBorderSecondary}`,
                  background: token.colorBgContainer,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4, flexWrap: 'wrap' }}>
                      {m.source === 'auto' && (
                        <>
                          <Tag color={TOPIC_COLORS[m.topic] || 'default'} style={{ margin: 0 }}>{m.topic}</Tag>
                          <Text type="secondary" style={{ fontSize: 12 }}>{m.key}</Text>
                        </>
                      )}
                      {m.deleted_at && (
                        <Text type="secondary" style={{ fontSize: 11 }}>
                          {t('employeeSettings.memoryDeletedAt')}: {new Date(m.deleted_at * 1000).toLocaleString()}
                        </Text>
                      )}
                    </div>
                    <Paragraph style={{ margin: 0 }} ellipsis={{ rows: 2, expandable: true, symbol: t('employeeSettings.expand') }}>
                      {m.content}
                    </Paragraph>
                  </div>
                  <Space size={4} style={{ flexShrink: 0 }}>
                    <Tooltip title={t('employeeSettings.memoryRestore')}>
                      <Button
                        type="text"
                        size="small"
                        icon={<RestOutlined />}
                        onClick={() => handleRestoreMemory(m.id)}
                      />
                    </Tooltip>
                    <Tooltip title={t('employeeSettings.memoryPurge')}>
                      <Button
                        type="text"
                        size="small"
                        danger
                        icon={<DeleteOutlined />}
                        onClick={() => handlePurgeMemory(m)}
                      />
                    </Tooltip>
                  </Space>
                </div>
              </div>
            ))}
          </div>
        )}
      </Modal>
    </div>
  )
}

export default React.memo(MemoryManager)
