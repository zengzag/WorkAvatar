import React, { useCallback, useEffect, useState } from 'react'
import {
  App,
  Button,
  Input,
  InputNumber,
  Popconfirm,
  Switch,
  Tag,
  Tooltip,
} from 'antd'
import {
  ApiOutlined,
  ClockCircleOutlined,
  DisconnectOutlined,
  DownOutlined,
  FileTextOutlined,
  GlobalOutlined,
  InfoCircleOutlined,
  KeyOutlined,
  LaptopOutlined,
  LinkOutlined,
  LockOutlined,
  ReloadOutlined,
  RightOutlined,
  SafetyCertificateOutlined,
  WarningOutlined,
  WifiOutlined,
} from '@ant-design/icons'
import { useTranslation } from 'react-i18next'
import type {
  RemoteAuditEntry,
  RemoteDeviceInfo,
  RemoteStatus,
} from '../../../electron/shared/ipc-channels'
import { REMOTE_DEFAULT_PORT, REMOTE_WEB_HOME_PATH } from '../../../electron/shared/remote/protocol'
import { validateFixedPairCode } from '../../../electron/shared/remote/fixed-pair-code'

const POLL_INTERVAL_MS = 3000

function formatDateTime(ts?: number | null): string {
  if (!ts) return '-'
  try {
    return new Date(ts < 1e12 ? ts * 1000 : ts).toLocaleString()
  } catch {
    return '-'
  }
}

function formatCountdown(expiresAt: number, now: number): string {
  const remain = Math.max(0, Math.floor((expiresAt - now) / 1000))
  const m = Math.floor(remain / 60)
  const s = remain % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

const RemoteAccessSection: React.FC = () => {
  const { t } = useTranslation()
  const { message } = App.useApp()
  const isBrowserRuntime = window.electronAPI.remote?.isBrowser === true

  const [status, setStatus] = useState<RemoteStatus | null>(null)
  const [devices, setDevices] = useState<RemoteDeviceInfo[]>([])
  const [audit, setAudit] = useState<RemoteAuditEntry[]>([])
  const [port, setPort] = useState<number>(REMOTE_DEFAULT_PORT)
  const [toggling, setToggling] = useState(false)
  const [now, setNow] = useState<number>(Date.now())
  const [fixedCodeInput, setFixedCodeInput] = useState('')
  const [fixedCodeSaving, setFixedCodeSaving] = useState(false)
  const [devicesExpanded, setDevicesExpanded] = useState(true)
  const [auditExpanded, setAuditExpanded] = useState(false)

  const refresh = useCallback(async () => {
    try {
      const [st, devList, auditList] = await Promise.all([
        window.electronAPI.remote.getStatus() as Promise<RemoteStatus>,
        window.electronAPI.remote.listDevices() as Promise<RemoteDeviceInfo[]>,
        window.electronAPI.remote.listAudit(50) as Promise<RemoteAuditEntry[]>,
      ])
      if (st) {
        setStatus(st)
        setPort((prev) => (prev === REMOTE_DEFAULT_PORT ? st.port : prev))
      }
      setDevices(Array.isArray(devList) ? devList : [])
      setAudit(Array.isArray(auditList) ? auditList : [])
    } catch {
      /* 状态刷新失败保持旧值 */
    }
  }, [])

  useEffect(() => {
    refresh()
    const timer = setInterval(refresh, POLL_INTERVAL_MS)
    const clock = setInterval(() => setNow(Date.now()), 1000)
    return () => {
      clearInterval(timer)
      clearInterval(clock)
    }
  }, [refresh])

  const handleToggle = useCallback(async (enabled: boolean) => {
    setToggling(true)
    try {
      const res = await window.electronAPI.remote.setEnabled({ enabled, port })
      if (res?.success) {
        message.success(enabled ? t('settings.remoteAccess.enabledToast') : t('settings.remoteAccess.disabledToast'))
      } else {
        message.error(res?.error || t('settings.remoteAccess.toggleFailed'))
      }
      await refresh()
    } catch (err: any) {
      message.error(String(err?.message || err))
    } finally {
      setToggling(false)
    }
  }, [message, port, refresh, t])

  const handleApplyPort = useCallback(async () => {
    if (!status) return
    try {
      const res = await window.electronAPI.remote.setEnabled({ enabled: status.enabled, port })
      if (res?.success) message.success(t('settings.saved'))
      else message.error(res?.error || t('settings.remoteAccess.toggleFailed'))
      await refresh()
    } catch (err: any) {
      message.error(String(err?.message || err))
    }
  }, [message, port, refresh, status, t])

  const handleGeneratePairing = useCallback(async () => {
    try {
      await window.electronAPI.remote.generatePairing()
      await refresh()
    } catch (err: any) {
      message.error(String(err?.message || err))
    }
  }, [message, refresh])

  const handleSaveFixedCode = useCallback(async () => {
    if (!validateFixedPairCode(fixedCodeInput).ok) {
      message.error(t('settings.remoteAccess.fixedCodeWeak'))
      return
    }
    setFixedCodeSaving(true)
    try {
      const res = await window.electronAPI.remote.setFixedPairCode(fixedCodeInput) as { success?: boolean; error?: string }
      if (res?.success) {
        message.success(t('settings.remoteAccess.fixedCodeSaved'))
        setFixedCodeInput('')
        await refresh()
      } else {
        message.error(
          res?.error === 'REMOTE_FIXED_CODE_WEAK'
            ? t('settings.remoteAccess.fixedCodeWeak')
            : (res?.error || t('settings.remoteAccess.toggleFailed')),
        )
      }
    } catch (err: any) {
      message.error(String(err?.message || err))
    } finally {
      setFixedCodeSaving(false)
    }
  }, [fixedCodeInput, message, refresh, t])

  const handleClearFixedCode = useCallback(async () => {
    try {
      await window.electronAPI.remote.clearFixedPairCode()
      message.success(t('settings.remoteAccess.fixedCodeCleared'))
      await refresh()
    } catch (err: any) {
      message.error(String(err?.message || err))
    }
  }, [message, refresh, t])

  const handleRevokeDevice = useCallback(async (id: string) => {
    try {
      await window.electronAPI.remote.revokeDevice(id)
      message.success(t('settings.remoteAccess.deviceRevoked'))
      await refresh()
    } catch (err: any) {
      message.error(String(err?.message || err))
    }
  }, [message, refresh, t])

  const handleDisconnectAll = useCallback(async () => {
    try {
      await window.electronAPI.remote.disconnectAll()
      message.success(t('settings.remoteAccess.disconnectedAll'))
      await refresh()
    } catch (err: any) {
      message.error(String(err?.message || err))
    }
  }, [message, refresh, t])

  const handlePolicyToggle = useCallback(async (checked: boolean) => {
    try {
      const current = await window.electronAPI.remote.getPolicy()
      await window.electronAPI.remote.setPolicy({ ...current, strict: checked })
      await refresh()
    } catch (err: any) {
      message.error(String(err?.message || err))
    }
  }, [message, refresh])

  const handleRevokeAllDevices = useCallback(async () => {
    try {
      await window.electronAPI.remote.revokeAllDevices()
      message.success(t('settings.remoteAccess.devicesRevokedAll'))
      await refresh()
    } catch (err: any) {
      message.error(String(err?.message || err))
    }
  }, [message, refresh, t])

  const handleDeleteDevice = useCallback(async (id: string) => {
    try {
      await window.electronAPI.remote.deleteDevice(id)
      message.success(t('settings.remoteAccess.deviceDeleted'))
      await refresh()
    } catch (err: any) {
      message.error(String(err?.message || err))
    }
  }, [message, refresh, t])

  // 浏览器端不提供本机的远程访问配置与连接管理
  if (isBrowserRuntime) return null

  const pairingValid = status?.pairing && status.pairing.expiresAt > now
  const sessions = status?.sessions || []
  const busySession = sessions.length
  const onlineDeviceIds = new Set(sessions.map((s) => s.deviceId))
  const isDeviceExpired = (d: RemoteDeviceInfo) => !d.revokedAt && !!d.expiresAt && d.expiresAt * 1000 <= now
  const activeDeviceCount = devices.filter((d) => !d.revokedAt && !isDeviceExpired(d)).length
  const sortedDevices = [...devices].sort((a, b) => {
    const rank = (d: RemoteDeviceInfo) => {
      if (d.revokedAt || isDeviceExpired(d)) return 2
      return onlineDeviceIds.has(d.id) ? 0 : 1
    }
    return rank(a) - rank(b)
  })

  const hintTip = (title: string, testId: string) => (
    <Tooltip title={title} placement="top" styles={{ container: { maxWidth: 360 } }}>
      <InfoCircleOutlined data-testid={testId} className="wa-remote-hint-icon" />
    </Tooltip>
  )

  return (
    <div className="wa-remote">
      <header className="wa-remote-hero">
        <div className="wa-remote-hero-main">
          <span className="wa-remote-hero-icon"><WifiOutlined /></span>
          <div className="wa-remote-hero-text">
            <div className="wa-remote-hero-title">
              {t('settings.remoteAccess.title')}
              <Tooltip
                placement="right"
                styles={{ container: { maxWidth: 360 } }}
                title={
                  <div>
                    <div style={{ fontWeight: 600, marginBottom: 4 }}>{t('settings.remoteAccess.securityNotice')}</div>
                    <div>{t('settings.remoteAccess.securityNoticeDesc')}</div>
                  </div>
                }
              >
                <WarningOutlined data-testid="remote-access-security-tip" className="wa-remote-warn" />
              </Tooltip>
            </div>
            <div className="wa-remote-hero-sub">{t('settings.remoteAccess.headerSubtitle')}</div>
          </div>
        </div>
        <span className={`wa-remote-status${status?.running ? ' is-running' : ''}`}>
          <span className="wa-remote-status-dot" />
          {status?.running ? t('settings.remoteAccess.running') : t('settings.remoteAccess.stopped')}
        </span>
      </header>

      {/* 本机服务 */}
      <section className="wa-remote-card">
        <div className="wa-remote-switch-row">
          <div className="wa-remote-switch-text">
            <span className="wa-remote-switch-title">
              {t('settings.remoteAccess.allowRemoteTitle')}
              {hintTip(t('settings.remoteAccess.allowRemoteDesc'), 'remote-access-allow-tip')}
            </span>
          </div>
          <Switch
            checked={!!status?.enabled}
            loading={toggling}
            onChange={handleToggle}
            data-testid="remote-access-enable"
          />
        </div>

        <div className="wa-remote-strip">
          <span className="wa-remote-field-label">{t('settings.remoteAccess.port')}</span>
          <InputNumber
            min={1024}
            max={65535}
            value={port}
            onChange={(v) => setPort(typeof v === 'number' ? v : REMOTE_DEFAULT_PORT)}
            style={{ width: 110 }}
            data-testid="remote-access-port"
          />
          <Button onClick={handleApplyPort} data-testid="remote-access-apply-port">
            {t('settings.remoteAccess.applyPort')}
          </Button>
          {status?.error && <span className="wa-remote-error">{status.error}</span>}
        </div>

        <div className="wa-remote-strict">
          <span className="wa-remote-strict-icon"><SafetyCertificateOutlined /></span>
          <div className="wa-remote-strict-text">
            <span className="wa-remote-switch-title">
              {t('settings.remoteAccess.strictMode')}
              {hintTip(t('settings.remoteAccess.strictModeDesc'), 'remote-access-strict-tip')}
            </span>
          </div>
          <Switch
            checked={status?.policy?.strict !== false}
            onChange={handlePolicyToggle}
            data-testid="remote-access-strict-mode"
          />
        </div>
      </section>

      {/* 连接与配对：服务运行时展示 */}
      {status?.running && (
        <section className="wa-remote-card">
          <div className="wa-remote-card-head">
            <div className="wa-remote-card-title">
              <span className="wa-remote-card-icon"><LinkOutlined /></span>
              <span>{t('settings.remoteAccess.connectionTitle')}</span>
            </div>
          </div>

          <div className="wa-remote-panels">
            <div className="wa-remote-panel">
              <div className="wa-remote-panel-head">
                <span className="wa-remote-panel-label">
                  <GlobalOutlined />
                  {t('settings.remoteAccess.webUrls')}
                </span>
                {hintTip(t('settings.remoteAccess.webHint'), 'remote-access-web-hint-tip')}
              </div>
              <div className="wa-remote-urls">
                {((status.addresses || []).length > 0 ? status.addresses : ['127.0.0.1']).map((ip) => (
                  <div key={`web-${ip}`} className="wa-remote-url" data-testid="remote-access-web-url">
                    <LinkOutlined />
                    <span>https://{ip}:{status.port}{REMOTE_WEB_HOME_PATH}</span>
                  </div>
                ))}
              </div>
            </div>

            <div className="wa-remote-pair">
              <div className="wa-remote-pair-main">
                <span className="wa-remote-panel-label">
                  <KeyOutlined />
                  {t('settings.remoteAccess.pairCode')}
                </span>
                <div className="wa-remote-pair-row">
                  {pairingValid ? (
                    <>
                      <span className="wa-remote-pair-code" data-testid="remote-access-pair-code">
                        {status!.pairing!.code}
                      </span>
                      <span className="wa-remote-pair-ttl">
                        <ClockCircleOutlined />
                        {t('settings.remoteAccess.pairCodeTtl', { ttl: formatCountdown(status!.pairing!.expiresAt, now) })}
                      </span>
                    </>
                  ) : (
                    <span className="wa-remote-pair-expired">{t('settings.remoteAccess.pairCodeExpired')}</span>
                  )}
                </div>
              </div>
              <Button icon={<ReloadOutlined />} onClick={handleGeneratePairing} data-testid="remote-access-generate-pairing">
                {t('settings.remoteAccess.generatePairCode')}
              </Button>
            </div>

            <div className="wa-remote-panel">
              <div className="wa-remote-panel-head">
                <span className="wa-remote-panel-label">
                  <LockOutlined />
                  {t('settings.remoteAccess.fixedCodeLabel')}
                </span>
                {hintTip(t('settings.remoteAccess.fixedCodeHint'), 'remote-access-fixed-code-tip')}
                {status.fixedPairCodeSet && (
                  <Tooltip title={t('settings.remoteAccess.fixedCodeEnabledHint')} placement="top">
                    <Tag color="success" style={{ marginInlineEnd: 0 }} data-testid="remote-access-fixed-code-enabled">
                      {t('settings.remoteAccess.fixedCodeSet')}
                    </Tag>
                  </Tooltip>
                )}
              </div>
              <div className="wa-remote-fixed-row">
                <Input.Password
                  value={fixedCodeInput}
                  onChange={(e) => setFixedCodeInput(e.target.value)}
                  placeholder={t('settings.remoteAccess.fixedCodePlaceholder')}
                  maxLength={15}
                  style={{ width: 280 }}
                  data-testid="remote-access-fixed-code"
                />
                <Button
                  onClick={handleSaveFixedCode}
                  loading={fixedCodeSaving}
                  data-testid="remote-access-save-fixed-code"
                >
                  {status.fixedPairCodeSet
                    ? t('settings.remoteAccess.fixedCodeUpdate')
                    : t('settings.remoteAccess.fixedCodeSave')}
                </Button>
                {status.fixedPairCodeSet && (
                  <Popconfirm
                    title={t('settings.remoteAccess.fixedCodeClearConfirm')}
                    onConfirm={handleClearFixedCode}
                  >
                    <Button danger data-testid="remote-access-clear-fixed-code">
                      {t('settings.remoteAccess.fixedCodeClear')}
                    </Button>
                  </Popconfirm>
                )}
              </div>
            </div>
          </div>
        </section>
      )}

      {/* 当前远程连接 */}
      <section className="wa-remote-card">
        <div className="wa-remote-card-head">
          <div className="wa-remote-card-title">
            <span className="wa-remote-card-icon"><ApiOutlined /></span>
            <span>{t('settings.remoteAccess.activeSessions', { count: busySession })}</span>
          </div>
          <Button
            danger
            icon={<DisconnectOutlined />}
            disabled={busySession === 0}
            onClick={handleDisconnectAll}
            data-testid="remote-access-disconnect-all"
          >
            {t('settings.remoteAccess.disconnectAll')}
          </Button>
        </div>
        {sessions.length === 0 ? (
          <div className="wa-remote-empty">
            <DisconnectOutlined />
            <span>{t('settings.remoteAccess.noSessions')}</span>
          </div>
        ) : (
          <div className="wa-remote-list">
            {sessions.map((s) => (
              <div key={s.sessionId} className="wa-remote-row">
                <span className="wa-remote-row-icon"><ApiOutlined /></span>
                <div className="wa-remote-row-main">
                  <div className="wa-remote-row-title">
                    <span className="wa-remote-live-dot" />
                    <span className="wa-remote-device-name">{s.deviceName}</span>
                  </div>
                  <div className="wa-remote-row-meta">
                    <span>{s.address}</span>
                    {s.appVersion && <span>{/^\d/.test(s.appVersion) ? `v${s.appVersion}` : s.appVersion}</span>}
                    <span>{formatDateTime(s.connectedAt)}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 已登录设备 */}
      <section className="wa-remote-card">
        <div className="wa-remote-card-head">
          <div className="wa-remote-card-title">
            <span className="wa-remote-card-icon"><LaptopOutlined /></span>
            <span>{t('settings.remoteAccess.pairedDevices', { count: devices.length })}</span>
            {hintTip(t('settings.remoteAccess.devicesHint'), 'remote-access-devices-tip')}
          </div>
          <div className="wa-remote-head-actions">
            <Button
              type="text"
              icon={devicesExpanded ? <DownOutlined /> : <RightOutlined />}
              onClick={() => setDevicesExpanded((v) => !v)}
              data-testid="remote-access-toggle-devices"
            >
              {devicesExpanded ? t('settings.remoteAccess.devicesCollapse') : t('settings.remoteAccess.devicesExpand')}
            </Button>
            <Popconfirm
              title={t('settings.remoteAccess.revokeAllConfirm')}
              onConfirm={handleRevokeAllDevices}
            >
              <Button
                danger
                disabled={activeDeviceCount === 0}
                data-testid="remote-access-revoke-all"
              >
                {t('settings.remoteAccess.revokeAll')}
              </Button>
            </Popconfirm>
          </div>
        </div>
        {devicesExpanded && (
          devices.length === 0 ? (
            <div className="wa-remote-empty">
              <LaptopOutlined />
              <span>{t('settings.remoteAccess.noDevices')}</span>
            </div>
          ) : (
            <div className="wa-remote-list" data-testid="remote-access-device-list">
              {sortedDevices.map((d) => {
                const expired = isDeviceExpired(d)
                const online = !d.revokedAt && !expired && onlineDeviceIds.has(d.id)
                const inactive = !!d.revokedAt || expired
                return (
                  <div key={d.id} className={`wa-remote-row${inactive ? ' is-muted' : ''}`}>
                    <span className="wa-remote-row-icon"><LaptopOutlined /></span>
                    <div className="wa-remote-row-main">
                      <div className="wa-remote-row-title">
                        <Tooltip title={d.userAgent || undefined}>
                          <span className="wa-remote-device-name">{d.name}</span>
                        </Tooltip>
                        {d.revokedAt ? (
                          <Tag style={{ marginInlineEnd: 0 }}>{t('settings.remoteAccess.revoked')}</Tag>
                        ) : expired ? (
                          <Tag style={{ marginInlineEnd: 0 }}>{t('settings.remoteAccess.expired')}</Tag>
                        ) : (
                          <Tag color="success" style={{ marginInlineEnd: 0 }}>{t('settings.remoteAccess.active')}</Tag>
                        )}
                        {online && (
                          <Tag color="processing" style={{ marginInlineEnd: 0 }}>{t('settings.remoteAccess.online')}</Tag>
                        )}
                      </div>
                      <div className="wa-remote-row-meta">
                        <span>{d.lastIp || '-'}</span>
                        <span>{t('settings.remoteAccess.lastSeen')}: {formatDateTime(d.lastSeenAt)}</span>
                        {d.expiresAt && (
                          <span>{t('settings.remoteAccess.credentialExpires')}: {formatDateTime(d.expiresAt)}</span>
                        )}
                      </div>
                    </div>
                    <div className="wa-remote-row-actions">
                      {!d.revokedAt && !expired && (
                        <Popconfirm
                          title={t('settings.remoteAccess.revokeConfirm')}
                          onConfirm={() => handleRevokeDevice(d.id)}
                        >
                          <Button size="small" danger data-testid={`remote-access-revoke-${d.id}`}>
                            {t('settings.remoteAccess.revoke')}
                          </Button>
                        </Popconfirm>
                      )}
                      <Popconfirm
                        title={d.revokedAt || expired
                          ? t('settings.remoteAccess.deleteConfirm')
                          : t('settings.remoteAccess.deleteActiveConfirm')}
                        onConfirm={() => handleDeleteDevice(d.id)}
                      >
                        <Button size="small" danger data-testid={`remote-access-delete-${d.id}`}>
                          {t('settings.remoteAccess.delete')}
                        </Button>
                      </Popconfirm>
                    </div>
                  </div>
                )
              })}
            </div>
          )
        )}
      </section>

      {/* 远程操作审计 */}
      {audit.length > 0 && (
        <section className="wa-remote-card">
          <div className="wa-remote-card-head">
            <div className="wa-remote-card-title">
              <span className="wa-remote-card-icon"><FileTextOutlined /></span>
              <span>{t('settings.remoteAccess.auditTitle', { count: audit.length })}</span>
            </div>
            <Button
              type="text"
              icon={auditExpanded ? <DownOutlined /> : <RightOutlined />}
              onClick={() => setAuditExpanded((v) => !v)}
              data-testid="remote-access-toggle-audit"
            >
              {auditExpanded ? t('settings.remoteAccess.auditCollapse') : t('settings.remoteAccess.auditExpand')}
            </Button>
          </div>
          {auditExpanded && (
            <div className="wa-remote-audit">
              {audit.map((a) => (
                <div key={a.id} className="wa-remote-audit-row">
                  <span className="wa-remote-audit-time">{formatDateTime(a.createdAt)}</span>
                  <Tag
                    color={a.kind === 'denied' || a.kind === 'login_failed' || a.kind === 'blocked' ? 'error' : a.kind === 'connect' ? 'success' : a.kind === 'disconnect' ? 'default' : 'processing'}
                    style={{ marginInlineEnd: 0 }}
                  >
                    {a.kind}
                  </Tag>
                  {a.channel ? (
                    <>
                      <span className="wa-remote-audit-channel">{a.channel}</span>
                      {a.summary && <span className="wa-remote-audit-summary">{a.summary}</span>}
                    </>
                  ) : (
                    <span className="wa-remote-audit-summary">{a.summary}</span>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  )
}

export default RemoteAccessSection
