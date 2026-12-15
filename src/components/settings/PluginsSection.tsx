import { useCallback, useEffect, useState } from 'react'
import { App, Button, Empty, Popconfirm, Space, Spin, Switch, Tag, Tooltip, Typography } from 'antd'
import {
  DeleteOutlined,
  FolderOpenOutlined,
  ReloadOutlined,
  SettingOutlined,
  UploadOutlined,
} from '@ant-design/icons'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router-dom'
import type { PluginImportResult, PluginInfo } from '../../../electron/shared/channels/plugin'
import PluginSettingsDrawer from './PluginSettingsDrawer'

/**
 * 插件管理：全部插件统一为用户来源（dev 自动安装 / zip 导入 / 手动放入目录），同一套加载器。
 * 启用/禁用/删除/导入/覆盖升级均即时生效（主进程增量激活 + 渲染端增量加载，无需重启应用）。
 * 卡片列表同时覆盖有界面插件与纯后台插件（无 renderer/nav），后者通过「插件设置」配置参数。
 */
const PluginsSection: React.FC = () => {
  const { t } = useTranslation()
  const { message, modal } = App.useApp()
  const [plugins, setPlugins] = useState<PluginInfo[]>([])
  const [loading, setLoading] = useState(false)
  const [settingsPlugin, setSettingsPlugin] = useState<PluginInfo | null>(null)
  const [, setSearchParams] = useSearchParams()

  /** 有声明式设置项 → 打开抽屉；仅注册了自定义设置视图 → 跳到「插件配置」Tab */
  const openSettings = (plugin: PluginInfo) => {
    if (plugin.hasSettings) {
      setSettingsPlugin(plugin)
      return
    }
    if (plugin.hasSettingsView) setSearchParams({ tab: 'plugins-config' })
  }

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const { plugins: list } = await window.electronAPI.plugin.list()
      setPlugins(list)
    } catch {
      message.error(t('settings.plugins.loadFailed'))
    } finally {
      setLoading(false)
    }
  }, [message, t])

  useEffect(() => { load() }, [load])

  const handleToggle = async (plugin: PluginInfo, enabled: boolean) => {
    try {
      await window.electronAPI.plugin.setEnabled(plugin.id, enabled)
      // 宿主已完成增量激活/下线并广播变更，这里仅刷新列表展示
      message.success(t(enabled ? 'settings.plugins.enabled' : 'settings.plugins.disabled'))
      load()
    } catch (err: any) {
      message.error(err?.message || t('settings.plugins.operateFailed'))
    }
  }

  const handleDelete = async (plugin: PluginInfo) => {
    try {
      await window.electronAPI.plugin.remove(plugin.id)
      message.success(t('settings.plugins.deleted'))
      load()
    } catch (err: any) {
      message.error(err?.message || t('settings.plugins.operateFailed'))
    }
  }

  const afterImport = (r: PluginImportResult, upgraded = false) => {
    if (r.ok) {
      const count = r.count ?? 1
      if (count > 1) {
        message.success(t('settings.plugins.importSuccess_other', { count }))
      } else {
        message.success(t(upgraded ? 'settings.plugins.upgraded' : 'settings.plugins.importSuccess'))
      }
      load()
    } else if (r.message && r.message !== 'cancelled') {
      // 多选导入部分成功时也刷新列表
      if ((r.count ?? 0) > 0) load()
      message.error(r.message || t('settings.plugins.importFailed'))
    }
  }

  const handleImport = async () => {
    const res = await window.electronAPI.plugin.import(false)
    if (res.needsUpgradeConfirm) {
      const { existingVersion, newVersion, count } = res.needsUpgradeConfirm
      modal.confirm({
        title: t('settings.plugins.upgradeTitle'),
        content: `${t('settings.plugins.upgradeConfirm', { count: count ?? 1 })}\n${existingVersion ?? '?'} → ${newVersion ?? '?'}`,
        okText: t('common.confirm'),
        cancelText: t('common.cancel'),
        onOk: async () => {
          afterImport(await window.electronAPI.plugin.import(true), true)
        },
      })
    } else {
      afterImport(res)
    }
  }

  // 手动放入插件目录场景：重新扫描磁盘并增量加载变更（不整页刷新）
  const handleRescan = async () => {
    try {
      await window.electronAPI.app.restart()
      load()
    } catch (err: any) {
      message.error(err?.message || t('settings.plugins.operateFailed'))
    }
  }

  return (
    <div className="wa-plugin-section">
      <div className="wa-plugin-section-head">
        <div style={{ minWidth: 0 }}>
          <div className="wa-plugin-section-title">{t('settings.tabPlugins')}</div>
          <div className="wa-plugin-section-hint">{t('settings.plugins.hint')}</div>
        </div>
        <Space size={8} wrap>
          <Button size="small" icon={<FolderOpenOutlined />} onClick={() => window.electronAPI.plugin.openPluginsDir()}>
            {t('settings.plugins.openDir')}
          </Button>
          <Button size="small" icon={<ReloadOutlined />} onClick={handleRescan} loading={loading}>
            {t('settings.plugins.refresh')}
          </Button>
          <Button size="small" type="primary" icon={<UploadOutlined />} onClick={() => handleImport()}>
            {t('settings.plugins.import')}
          </Button>
        </Space>
      </div>

      <Spin spinning={loading}>
        {plugins.length === 0 ? (
          <Empty style={{ padding: '40px 0' }} description={t('settings.plugins.empty')} />
        ) : (
          <div className="wa-plugin-grid">
            {plugins.map((plugin) => (
              <div
                key={plugin.id}
                className="wa-plugin-card"
                data-testid="plugin-card"
                data-plugin-id={plugin.id}
              >
                <div className="wa-plugin-card-head">
                  <div className="wa-plugin-card-title-wrap">
                    <div className="wa-plugin-card-title-row">
                      <span className="wa-plugin-card-title" title={plugin.name}>{plugin.name}</span>
                      {!plugin.hasRenderer && (
                        <Tooltip title={t('settings.plugins.headlessHint')}>
                          <Tag className="wa-plugin-headless-tag">{t('settings.plugins.headless')}</Tag>
                        </Tooltip>
                      )}
                    </div>
                    <div className="wa-plugin-card-meta" title={`${plugin.id} · v${plugin.version}`}>
                      v{plugin.version} · {plugin.id}
                    </div>
                  </div>
                  <div className="wa-plugin-card-controls">
                    <Switch
                      size="small"
                      data-testid="plugin-toggle"
                      checked={plugin.enabled}
                      onChange={(checked) => handleToggle(plugin, checked)}
                    />
                    <Tooltip title={t('settings.plugins.settingsAction')}>
                      <span style={{ display: 'inline-flex' }}>
                        <Button
                          size="small"
                          type="text"
                          className="wa-icon-btn"
                          icon={<SettingOutlined />}
                          aria-label={t('settings.plugins.settingsAction')}
                          disabled={!plugin.hasSettings && !plugin.hasSettingsView}
                          onClick={() => openSettings(plugin)}
                        />
                      </span>
                    </Tooltip>
                    <Popconfirm
                      title={t('settings.plugins.deleteConfirm')}
                      onConfirm={() => handleDelete(plugin)}
                    >
                      <Tooltip title={t('common.delete')}>
                        <Button
                          size="small"
                          type="text"
                          className="wa-icon-btn"
                          danger
                          icon={<DeleteOutlined />}
                          aria-label={t('common.delete')}
                        />
                      </Tooltip>
                    </Popconfirm>
                  </div>
                </div>

                <Typography.Paragraph className="wa-plugin-card-desc">
                  {plugin.description || t('settings.plugins.noDescription')}
                </Typography.Paragraph>

                <div className="wa-plugin-card-foot">
                  <span className={`wa-plugin-status is-${plugin.status}`}>
                    <span className="wa-plugin-status-dot" />
                    {t(`settings.plugins.status_${plugin.status}`)}
                  </span>
                  {plugin.statusMessage && (plugin.status === 'error' || plugin.status === 'invalid') && (
                    <Tooltip title={plugin.statusMessage}>
                      <span className="wa-plugin-error">{plugin.statusMessage}</span>
                    </Tooltip>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </Spin>

      <PluginSettingsDrawer
        plugin={settingsPlugin}
        onClose={() => setSettingsPlugin(null)}
      />
    </div>
  )
}

export default PluginsSection
