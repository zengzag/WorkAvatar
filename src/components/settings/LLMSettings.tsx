import React, { useState, useEffect, useCallback, useMemo } from 'react'
import { generateId } from '../../utils/format'
import {
  Form,
  Input,
  Button,
  Select,
  InputNumber,
  Table,
  Space,
  Tag,
  Modal,
  Popconfirm,
  Divider,
  Typography,
  Collapse,
  Tooltip,
  App,
} from 'antd'
import {
  PlusOutlined,
  EditOutlined,
  DeleteOutlined,
  ApiOutlined,
  SyncOutlined,
  SettingOutlined,
  QuestionCircleOutlined,
  GlobalOutlined,
} from '@ant-design/icons'
import type { LLMProvider, LLMModelConfig, LLMModelCategory, LLMProviderType, LLMApiFormat } from '../../types'
import { useTranslation } from 'react-i18next'
import { invalidateProvidersCache } from '../../hooks/useLlmSettings'
import { computeModelRenames, syncModelRenamesInStorage } from '../../utils/llm'

const { Text, Title } = Typography

export const PROVIDER_TYPES: { value: LLMProviderType; label: string; labelKey?: string; group: string; icon?: string }[] = [
  { value: 'openai', label: 'OpenAI', group: 'international' },
  { value: 'groq', label: 'Groq', group: 'international' },
  { value: 'mistral', label: 'Mistral AI', group: 'international' },
  { value: 'xai', label: 'xAI (Grok)', group: 'international' },
  { value: 'azure', label: 'Azure OpenAI', group: 'international' },
  { value: 'vertex', label: 'Google Vertex AI', group: 'international' },
  { value: 'bedrock', label: 'AWS Bedrock', group: 'international' },
  { value: 'opencode-go', label: 'OpenCode Go', group: 'international' },
  { value: 'deepseek', label: 'DeepSeek (深度求索)', labelKey: 'settings.providerDeepseek', group: 'domestic' },
  { value: 'qwen', label: '通义千问 (Qwen)', labelKey: 'settings.providerQwen', group: 'domestic' },
  { value: 'zhipu', label: '智谱 AI (GLM)', labelKey: 'settings.providerZhipu', group: 'domestic' },
  { value: 'volcengine', label: '火山引擎 (豆包)', labelKey: 'settings.providerVolcengine', group: 'domestic' },
  { value: 'xiaomi', label: '小米 MiMo', labelKey: 'settings.providerXiaomi', group: 'domestic' },
  { value: 'moonshot', label: 'Moonshot (Kimi)', group: 'domestic' },
  { value: 'yi', label: '零一万物 (Yi)', labelKey: 'settings.providerYi', group: 'domestic' },
  { value: 'openai-compatible', label: 'OpenAI 兼容接口', labelKey: 'settings.providerOpenaiCompatible', group: 'local' },
  { value: 'lmstudio', label: 'LM Studio', group: 'local' },
]

export const API_FORMATS: { value: LLMApiFormat; labelKey: string }[] = [
  { value: 'chat-completions', labelKey: 'settings.apiFormatChatCompletions' },
  { value: 'anthropic-messages', labelKey: 'settings.apiFormatAnthropicMessages' },
  { value: 'openai-responses', labelKey: 'settings.apiFormatOpenAIResponses' },
]

export const PROVIDER_DEFAULTS: Record<string, { baseURL: string }> = {
  openai: { baseURL: 'https://api.openai.com/v1' },
  'openai-compatible': { baseURL: '' },
  lmstudio: { baseURL: 'http://localhost:1234/v1' },
  deepseek: { baseURL: 'https://api.deepseek.com/v1' },
  qwen: { baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
  zhipu: { baseURL: 'https://open.bigmodel.cn/api/paas/v4' },
  volcengine: { baseURL: 'https://ark.cn-beijing.volces.com/api/v3' },
  xiaomi: { baseURL: 'https://api.xiaomimimo.com/v1' },
  moonshot: { baseURL: 'https://api.moonshot.cn/v1' },
  yi: { baseURL: 'https://api.lingyiwanwu.com/v1' },
  groq: { baseURL: 'https://api.groq.com/openai/v1' },
  mistral: { baseURL: 'https://api.mistral.ai/v1' },
  azure: { baseURL: '' },
  vertex: { baseURL: '' },
  bedrock: { baseURL: '' },
  xai: { baseURL: 'https://api.x.ai/v1' },
  'opencode-go': { baseURL: 'https://opencode.ai/inference/go/v1' },
}

// 解析 provider 的 models_json 字符串，统一处理异常与 category 默认值
function parseModelsJson(modelsJson: string | undefined): LLMModelConfig[] {
  if (!modelsJson) return []
  try {
    const parsed = JSON.parse(modelsJson)
    if (!Array.isArray(parsed)) return []
    return parsed.map((m: LLMModelConfig) => ({
      ...m,
      category: m.category || 'chat',
    }))
  } catch {
    return []
  }
}

const getProviderTypeLabel = (type: string, t: (key: string, options?: any) => string): string => {
  const info = PROVIDER_TYPES.find((p) => p.value === type)
  if (!info) return type
  return info.labelKey ? t(info.labelKey) : info.label
}

const getProviderTypeGroup = (type: string): string => {
  const info = PROVIDER_TYPES.find((p) => p.value === type)
  return info?.group || 'other'
}

const GROUP_COLOR_MAP: Record<string, string> = {
  domestic: 'red',
  local: 'green',
  international: 'blue',
}

const CATEGORY_TAG_MAP: Record<LLMModelCategory, { color: string }> = {
  chat: { color: 'blue' },
  embedding: { color: 'purple' },
}

const LLMSettings: React.FC = () => {
  const { t } = useTranslation()
  const { message } = App.useApp()
  const [providers, setProviders] = useState<LLMProvider[]>([])
  const [modalVisible, setModalVisible] = useState(false)
  const [editingProvider, setEditingProvider] = useState<LLMProvider | null>(null)
  const [testingId, setTestingId] = useState<string | null>(null)
  const [form] = Form.useForm()
  const [models, setModels] = useState<LLMModelConfig[]>([])
  const [modelModalVisible, setModelModalVisible] = useState(false)
  const [editingModel, setEditingModel] = useState<LLMModelConfig | null>(null)
  const [modelCategory, setModelCategory] = useState<LLMModelCategory>('chat')
  const [modelForm] = Form.useForm()

  const loadProviders = useCallback(async () => {
    try {
      const result = await window.electronAPI.llm.getProviders()
      setProviders(result as LLMProvider[])
    } catch (error) {
      console.error('Failed to load LLM providers:', error)
    }
  }, [])

  useEffect(() => {
    loadProviders()
  }, [loadProviders])

  const handleAdd = useCallback(() => {
    setEditingProvider(null)
    setModels([])
    form.resetFields()
    form.setFieldsValue({
      provider_type: 'openai-compatible',
      api_format: 'chat-completions',
      timeout_ms: 60000,
      api_key: '',
    })
    setModalVisible(true)
  }, [form])

  const handleProviderTypeChange = useCallback((type: string) => {
    const defaults = PROVIDER_DEFAULTS[type]
    if (defaults) {
      const currentBaseUrl = form.getFieldValue('base_url')
      if (!currentBaseUrl && defaults.baseURL) {
        form.setFieldsValue({ base_url: defaults.baseURL })
      }
    }
  }, [form])

  const handleEdit = useCallback((provider: LLMProvider) => {
    setEditingProvider(provider)
    const loadedModels = parseModelsJson(provider.models_json)
    setModels(loadedModels)
    form.resetFields()
    form.setFieldsValue({
      name: provider.name,
      provider_type: provider.provider_type,
      api_format: provider.api_format || 'chat-completions',
      base_url: provider.base_url,
      timeout_ms: provider.timeout_ms,
      extra_headers_json: provider.extra_headers_json || '',
      extra_body_json: (provider as any).extra_body_json || '',
      api_key: '',
    })
    setModalVisible(true)
  }, [form])

  const handleDelete = useCallback(async (id: string) => {
    try {
      await window.electronAPI.llm.deleteProvider(id)
      message.success(t('settings.deleted'))
      loadProviders()
      invalidateProvidersCache()
    } catch {
      message.error(t('settings.deleteFailed'))
    }
  }, [message, t, loadProviders])

  const handleSave = useCallback(async () => {
    try {
      const values = await form.validateFields()
      const defaultChatModel = models.find(m => m.category === 'chat')
      const defaultEmbeddingModel = models.find(m => m.category === 'embedding')
      const providerData = {
        ...values,
        model: defaultChatModel?.model || '',
        embedding_model: defaultEmbeddingModel?.model || '',
        temperature: defaultChatModel?.temperature ?? 0.3,
        max_tokens: defaultChatModel?.max_tokens ?? 32 * 1024,
        models_json: JSON.stringify(models),
        extra_headers_json: values.extra_headers_json || null,
        extra_body_json: values.extra_body_json || null,
      }
      if (!providerData.api_key) {
        delete (providerData as any).api_key
      }
      if (editingProvider) {
        const res: any = await window.electronAPI.llm.updateProvider({ id: editingProvider.id, ...providerData })
        if (res?.error) throw new Error(res.error)
        // 模型ID变更后同步 localStorage 中的引用（主进程已级联更新 settings/automation 表）
        syncModelRenamesInStorage(
          editingProvider.id,
          computeModelRenames(parseModelsJson(editingProvider.models_json), models),
        )
        message.success(t('settings.updated'))
      } else {
        const res: any = await window.electronAPI.llm.createProvider(providerData)
        if (res?.error) throw new Error(res.error)
        message.success(t('settings.added'))
      }
      setModalVisible(false)
      loadProviders()
      invalidateProvidersCache()
    } catch (error: any) {
      if (error?.message) {
        message.error(error.message)
      }
    }
  }, [form, models, editingProvider, message, t, loadProviders])

  const handleTestConnection = useCallback(async (id: string) => {
    setTestingId(id)
    try {
      const result = await window.electronAPI.llm.testConnection({ provider_id: id })
      if (result.success) {
        message.success(t('settings.testSuccess', { latency: result.latency }))
      } else {
        message.error(t('settings.testFailed', { error: result.error }))
      }
    } catch {
      message.error(t('settings.testConnectionFailed'))
    } finally {
      setTestingId(null)
    }
  }, [message, t])

  const handleAddModel = useCallback(() => {
    setEditingModel(null)
    setModelCategory('chat')
    modelForm.resetFields()
    modelForm.setFieldsValue({
      category: 'chat',
      temperature: 0.7,
      max_tokens: 32 * 1024,
      max_retry: 400,
      context_window: 256 * 1024,
    })
    setModelModalVisible(true)
  }, [modelForm])

  const handleEditModel = useCallback((model: LLMModelConfig) => {
    setEditingModel(model)
    setModelCategory(model.category || 'chat')
    modelForm.setFieldsValue({
      category: model.category || 'chat',
      name: model.name,
      model: model.model,
      temperature: model.temperature,
      max_tokens: model.max_tokens,
      top_p: model.top_p,
      frequency_penalty: model.frequency_penalty,
      presence_penalty: model.presence_penalty,
      max_retry: model.max_retry ?? 400,
      context_window: model.context_window,
      thinking_budget: model.thinking_budget,
      supports_image_input: model.supports_image_input,
    })
    setModelModalVisible(true)
  }, [modelForm])

  const handleSaveModel = useCallback(async () => {
    try {
      const values = await modelForm.validateFields()
      const category = values.category || 'chat'
      const newModel: LLMModelConfig = {
        id: editingModel ? editingModel.id : `model_${generateId()}`,
        name: values.name,
        model: values.model,
        category,
        temperature: category === 'embedding' ? 0 : (values.temperature ?? 0.3),
        max_tokens: category === 'embedding' ? 0 : (values.max_tokens ?? 32 * 1024),
        ...(category === 'chat' ? {
          top_p: values.top_p,
          frequency_penalty: values.frequency_penalty,
          presence_penalty: values.presence_penalty,
          max_retry: values.max_retry,
          context_window: values.context_window,
          thinking_budget: values.thinking_budget,
          supports_image_input: values.supports_image_input === 'on' || values.supports_image_input === 'off'
            ? values.supports_image_input
            : undefined,
        } : {}),
      }

      if (editingModel) {
        setModels(prev => prev.map(m => m.id === editingModel.id ? newModel : m))
      } else {
        setModels(prev => [...prev, newModel])
      }
      setModelModalVisible(false)
    } catch (error: any) {
      if (error?.message) {
        message.error(error.message)
      }
    }
  }, [modelForm, editingModel, message])

  const handleDeleteModel = useCallback((modelId: string) => {
    setModels(prev => prev.filter(m => m.id !== modelId))
  }, [])

  const modelColumns = useMemo(() => [
    {
      title: t('settings.modelCategory'),
      dataIndex: 'category',
      key: 'category',
      width: 80,
      render: (category: LLMModelCategory) => {
        const cfg = CATEGORY_TAG_MAP[category] || CATEGORY_TAG_MAP.chat
        return <Tag color={cfg.color} style={{ fontSize: 11 }}>{t(`settings.modelCategory_${category}`)}</Tag>
      },
    },
    { title: t('settings.providerName'), dataIndex: 'name', key: 'name', width: 110 },
    { title: t('settings.modelId'), dataIndex: 'model', key: 'model', width: 150 },
    {
      title: t('common.edit'),
      key: 'actions',
      width: 80,
      render: (_: any, record: LLMModelConfig) => (
        <Space>
          <Button size="small" icon={<EditOutlined />} onClick={() => handleEditModel(record)} />
          <Popconfirm title={t('common.confirmDelete')} onConfirm={() => handleDeleteModel(record.id)}>
            <Button size="small" danger icon={<DeleteOutlined />} />
          </Popconfirm>
        </Space>
      ),
    },
  ], [t, handleEditModel, handleDeleteModel])

  const providerTypeOptions = useMemo(() => [
    {
      label: t('settings.localProviders'),
      options: PROVIDER_TYPES.filter(p => p.group === 'local').map(p => ({ value: p.value, label: p.labelKey ? t(p.labelKey) : p.label })),
    },
    {
      label: t('settings.domesticProviders'),
      options: PROVIDER_TYPES.filter(p => p.group === 'domestic').map(p => ({ value: p.value, label: p.labelKey ? t(p.labelKey) : p.label })),
    },
    {
      label: t('settings.internationalProviders'),
      options: PROVIDER_TYPES.filter(p => p.group === 'international').map(p => ({ value: p.value, label: p.labelKey ? t(p.labelKey) : p.label })),
    },
  ], [t])

  return (
    <>
      <div>
        <div style={{ marginBottom: 16, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <Title level={5} style={{ margin: 0 }}>{t('settings.llmProviders')}</Title>
          <Button type="primary" icon={<PlusOutlined />} onClick={handleAdd} data-testid="settings-add-provider">
            {t('settings.addProvider')}
          </Button>
        </div>

        {providers.length === 0 ? (
          <div className="wa-llm-empty">{t('settings.noProviders')}</div>
        ) : (
          <div className="wa-llm-list">
            {providers.map((record) => {
              const allModels = parseModelsJson(record.models_json)
              const chatCount = allModels.filter(m => (m.category || 'chat') === 'chat').length
              const embeddingCount = allModels.filter(m => m.category === 'embedding').length
              const group = getProviderTypeGroup(record.provider_type)
              const groupTranslationMap: Record<string, string> = {
                domestic: t('settings.providerGroupDomestic'),
                local: t('settings.providerGroupLocal'),
                international: t('settings.providerGroupInternational'),
                other: t('settings.providerGroupOther'),
              }
              return (
                <div
                  key={record.id}
                  className="wa-llm-row"
                  data-testid="llm-provider-row"
                  data-provider-id={record.id}
                >
                  <div className="wa-llm-main">
                    <div className="wa-llm-name-row">
                      <span className="wa-llm-name" title={record.name}>{record.name}</span>
                      <Tag color={GROUP_COLOR_MAP[group] || 'default'} className="wa-llm-group-tag">
                        {groupTranslationMap[group] || group}
                      </Tag>
                    </div>
                    <div className="wa-llm-sub" title={record.base_url}>
                      <span>{getProviderTypeLabel(record.provider_type, t)}</span>
                      {record.base_url && <><span className="wa-llm-sep">·</span><span className="wa-llm-url">{record.base_url}</span></>}
                    </div>
                  </div>
                  <div className="wa-llm-models">
                    {chatCount > 0 && (
                      <span className="wa-llm-chip">{t('settings.modelCategory_chat')} {chatCount}</span>
                    )}
                    {embeddingCount > 0 && (
                      <span className="wa-llm-chip is-muted">{t('settings.modelCategory_embedding')} {embeddingCount}</span>
                    )}
                    {chatCount === 0 && embeddingCount === 0 && (
                      <span className="wa-llm-chip is-muted">{t('settings.noModels')}</span>
                    )}
                  </div>
                  <div className="wa-llm-actions">
                    <Button
                      size="small"
                      icon={testingId === record.id ? <SyncOutlined spin /> : <ApiOutlined />}
                      onClick={() => handleTestConnection(record.id)}
                      loading={testingId === record.id}
                    >
                      {t('settings.testConnection')}
                    </Button>
                    <Tooltip title={t('common.edit')}>
                      <Button
                        size="small"
                        icon={<EditOutlined />}
                        aria-label={t('common.edit')}
                        onClick={() => handleEdit(record)}
                      />
                    </Tooltip>
                    <Popconfirm title={t('common.confirmDelete')} onConfirm={() => handleDelete(record.id)}>
                      <Button
                        size="small"
                        danger
                        icon={<DeleteOutlined />}
                        aria-label={t('common.delete')}
                      />
                    </Popconfirm>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      <Modal
        title={editingProvider ? t('settings.editProvider') : t('settings.addProviderModal')}
        open={modalVisible}
        onOk={handleSave}
        onCancel={() => setModalVisible(false)}
        width={600}
        okText={t('common.save')}
        cancelText={t('common.cancel')}
      >
        <Form form={form} layout="vertical" requiredMark={false} className="llm-compact-form" style={{ marginTop: 8 }}>
          <div className="wa-form-row" style={{ display: 'flex', gap: 12 }}>
            <Form.Item name="name" label={t('settings.providerName')} rules={[{ required: true, message: t('settings.enterName') }]} style={{ flex: 1 }}>
              <Input placeholder="DeepSeek" />
            </Form.Item>
            <Form.Item name="provider_type" label={t('settings.providerType')} rules={[{ required: true }]} style={{ flex: 1 }}>
              <Select
                options={providerTypeOptions}
                onChange={handleProviderTypeChange}
              />
            </Form.Item>
          </div>

          <div className="wa-form-row" style={{ display: 'flex', gap: 12 }}>
            <Form.Item name="base_url" label={
              <span>{t('settings.apiEndpoint')} <Tooltip title={t('settings.apiEndpointTooltip')}><QuestionCircleOutlined style={{ marginLeft: 4 }} /></Tooltip></span>
            } style={{ flex: 1 }}>
              <Input placeholder="https://api.openai.com/v1" />
            </Form.Item>
            <Form.Item name="api_format" label={
              <span>{t('settings.apiFormat')} <Tooltip title={t('settings.apiFormatTooltip')}><QuestionCircleOutlined style={{ marginLeft: 4 }} /></Tooltip></span>
            } style={{ flex: 1 }}>
              <Select options={API_FORMATS.map(f => ({ value: f.value, label: t(f.labelKey) }))} />
            </Form.Item>
          </div>

          <Form.Item name="api_key" label={t('settings.apiKey')}
            extra={t('settings.apiKeyHint')}>
            <Input.Password placeholder="sk-..." />
          </Form.Item>

          <Divider titlePlacement="left" style={{ margin: '12px 0' }}>
            <Space size={4}>
              <SettingOutlined />
              <Text strong style={{ fontSize: 13 }}>{t('settings.modelConfig')}</Text>
            </Space>
          </Divider>

          <div style={{ marginBottom: 8, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <Text type="secondary" style={{ fontSize: 12 }}>{t('settings.modelConfigHint')}</Text>
            <Button type="primary" size="small" icon={<PlusOutlined />} onClick={handleAddModel}>
              {t('settings.addModel')}
            </Button>
          </div>
          <Table
            dataSource={models}
            columns={modelColumns}
            rowKey="id"
            size="small"
            pagination={false}
            locale={{ emptyText: t('settings.noModels') }}
            scroll={{ x: 440 }}
            style={{ marginBottom: 12 }}
          />

          <Collapse
            size="small"
            ghost
            style={{ marginBottom: 4 }}
            items={[
              {
                key: 'advanced',
                label: <Space size={4}><GlobalOutlined /> {t('settings.advancedConfig')}</Space>,
                children: (
                  <>
                    <Form.Item name="timeout_ms" label={t('settings.timeout')}>
                      <InputNumber min={1000} max={300000} step={1000} style={{ width: 160 }} />
                    </Form.Item>
                    <div className="wa-form-row" style={{ display: 'flex', gap: 12 }}>
                      <Form.Item name="extra_headers_json" label={
                        <span>{t('settings.extraHeaders')} <Tooltip title={t('settings.extraHeadersTooltip')}><QuestionCircleOutlined style={{ marginLeft: 4 }} /></Tooltip></span>
                      } style={{ flex: 1 }}>
                        <Input.TextArea rows={2} placeholder='{"X-Custom-Header": "value"}' />
                      </Form.Item>
                      <Form.Item name="extra_body_json" label={
                        <span>{t('settings.extraBody')} <Tooltip title={t('settings.extraBodyTooltip')}><QuestionCircleOutlined style={{ marginLeft: 4 }} /></Tooltip></span>
                      } style={{ flex: 1 }}>
                        <Input.TextArea rows={2} placeholder='{"key": "value"}' />
                      </Form.Item>
                    </div>
                  </>
                ),
              },
            ]}
          />

        </Form>
      </Modal>

      <Modal
        title={editingModel ? t('settings.editModel') : t('settings.addModelModal')}
        open={modelModalVisible}
        onOk={handleSaveModel}
        onCancel={() => setModelModalVisible(false)}
        width={600}
        okText={t('common.save')}
        cancelText={t('common.cancel')}
      >
        <Form form={modelForm} layout="vertical" requiredMark={false} className="llm-compact-form" style={{ marginTop: 8 }}>
          <div className="wa-form-row" style={{ display: 'flex', gap: 12 }}>
            <Form.Item name="category" label={t('settings.modelCategory')} rules={[{ required: true }]} style={{ flex: 1 }}>
              <Select>
                <Select.Option value="chat">{t('settings.modelCategory_chat')}</Select.Option>
                <Select.Option value="embedding">{t('settings.modelCategory_embedding')}</Select.Option>
              </Select>
            </Form.Item>
            <Form.Item name="name" label={t('settings.displayName')} rules={[{ required: true, message: t('settings.enterName') }]} style={{ flex: 1 }}>
              <Input placeholder="DeepSeek-V3" />
            </Form.Item>
            <Form.Item name="model" label={t('settings.modelId')} rules={[{ required: true, message: t('settings.enterModelId') }]} style={{ flex: 1.2 }}>
              <Input placeholder={modelCategory === 'embedding' ? 'text-embedding-3-small' : 'deepseek-chat'} />
            </Form.Item>
          </div>

          {modelCategory === 'chat' && (
            <>
              <Divider plain style={{ margin: '8px 0 12px' }}>{t('settings.generateParams')}</Divider>

              <div className="wa-form-grid-3" style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '0 12px' }}>
                <Form.Item name="temperature" label={
                  <span>{t('settings.temperatureParam')} <Tooltip title={t('settings.temperatureParamTooltip')}><QuestionCircleOutlined /></Tooltip></span>
                }>
                  <InputNumber min={0} max={2} step={0.1} style={{ width: '100%' }} />
                </Form.Item>
                <Form.Item name="max_tokens" label={t('settings.maxToken')}>
                  <InputNumber min={1} max={128000} step={1024} style={{ width: '100%' }} />
                </Form.Item>
                <Form.Item name="max_retry" label={
                  <span>{t('settings.maxRetry')} <Tooltip title={t('settings.maxRetryTooltip')}><QuestionCircleOutlined /></Tooltip></span>
                }>
                  <InputNumber min={1} max={1000} step={10} style={{ width: '100%' }} />
                </Form.Item>
                <Form.Item name="top_p" label={
                  <span>{t('settings.topP')} <Tooltip title={t('settings.topPTooltip')}><QuestionCircleOutlined /></Tooltip></span>
                }>
                  <InputNumber min={0} max={1} step={0.05} style={{ width: '100%' }} />
                </Form.Item>
                <Form.Item name="frequency_penalty" label={
                  <span>{t('settings.frequencyPenalty')} <Tooltip title={t('settings.frequencyPenaltyTooltip')}><QuestionCircleOutlined /></Tooltip></span>
                }>
                  <InputNumber min={-2} max={2} step={0.1} style={{ width: '100%' }} />
                </Form.Item>
                <Form.Item name="presence_penalty" label={
                  <span>{t('settings.presencePenalty')} <Tooltip title={t('settings.presencePenaltyTooltip')}><QuestionCircleOutlined /></Tooltip></span>
                }>
                  <InputNumber min={-2} max={2} step={0.1} style={{ width: '100%' }} />
                </Form.Item>
                <Form.Item name="context_window" label={
                  <span>{t('settings.contextWindow')} <Tooltip title={t('settings.contextWindowTooltip')}><QuestionCircleOutlined /></Tooltip></span>
                }>
                  <InputNumber min={1024} max={2000000} step={1024} style={{ width: '100%' }} />
                </Form.Item>
                <Form.Item name="thinking_budget" label={
                  <span>{t('settings.thinkingBudget')} <Tooltip title={t('settings.thinkingBudgetTooltip')}><QuestionCircleOutlined /></Tooltip></span>
                }>
                  <InputNumber min={0} max={128000} step={1024} style={{ width: '100%' }} placeholder={t('settings.thinkingBudgetPlaceholder')} />
                </Form.Item>
                <Form.Item name="supports_image_input" label={
                  <span>{t('settings.imageInput')} <Tooltip title={t('settings.imageInputTooltip')}><QuestionCircleOutlined /></Tooltip></span>
                }>
                  <Select allowClear placeholder={t('settings.imageInputAuto')}>
                    <Select.Option value="on">{t('settings.imageInputOn')}</Select.Option>
                    <Select.Option value="off">{t('settings.imageInputOff')}</Select.Option>
                  </Select>
                </Form.Item>
              </div>
            </>
          )}

          {modelCategory === 'embedding' && (
            <div style={{ padding: '4px 0' }}>
              <Text type="secondary">{t('settings.embeddingModelHint')}</Text>
            </div>
          )}
        </Form>
      </Modal>
      <style>{`
        .llm-compact-form .ant-form-item {
          margin-bottom: 14px;
        }
        .llm-compact-form .ant-form-item-explain-error {
          font-size: 12px;
        }
      `}</style>
    </>
  )
}

export default React.memo(LLMSettings)
