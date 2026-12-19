import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  App,
  Button,
  InputNumber,
  Popconfirm,
  Space,
  Switch,
  Tag,
  Tooltip,
  Typography,
  theme,
} from 'antd'
import {
  DisconnectOutlined,
  ReloadOutlined,
  WarningOutlined,
} from '@ant-design/icons'
import { useTranslation } from 'react-i18next'
import type {
  RemoteAuditEntry,
  RemoteDeviceInfo,
  RemoteStatus,
} from '../../../electron/shared/ipc-channels'
import { REMOTE_DEFAULT_PORT } from '../../../electron/shared/remote/protocol'

const { Title, Text } = Typography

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
  const { token } = theme.useToken()
  const isBrowserRuntime = window.electronAPI.remote?.isBrowser === true

  const [status, setStatus] = useState<RemoteStatus | null>(null)
  const [devices, setDevices] = useState<RemoteDeviceInfo[]>([])
  const [audit, setAudit] = useState<RemoteAuditEntry[]>([])
  const [port, setPort] = useState<number>(REMOTE_DEFAULT_PORT)
  const [toggling, setToggling] = useState(false)
  const [now, setNow] = useState<number>(Date.now())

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

  const cardStyle = useMemo<React.CSSProperties>(() => ({
    border: `1px solid ${token.colorBorderSecondary}`,
    borderRadius: token.borderRadiusLG,
    padding: token.padding,
    background: token.colorFillQuaternary,
  }), [token])

  // 浏览器端不提供本机的远程访问配置与连接管理
  if (isBrowserRuntime) return null

  const pairingValid = status?.pairing && status.pairing.expiresAt > now
  const busySession = status?.sessions?.length || 0

  return (
    <div>
      <Title level={5} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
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
          <WarningOutlined
            data-testid="remote-access-security-tip"
            style={{ color: token.colorWarning, fontSize: 14, cursor: 'help' }}
          />
        </Tooltip>
      </Title>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        {/* ===== 本机：允许远程访问 ===== */}
        <div style={cardStyle}>
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <Text strong>{t('settings.remoteAccess.allowRemoteTitle')}</Text>
                <br />
                <Text type="secondary" style={{ fontSize: 12 }}>
                  {t('settings.remoteAccess.allowRemoteDesc')}
                </Text>
              </div>
              <Switch
                checked={!!status?.enabled}
                loading={toggling}
                onChange={handleToggle}
                data-testid="remote-access-enable"
              />
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <Text type="secondary" style={{ fontSize: 12 }}>{t('settings.remoteAccess.port')}</Text>
              <InputNumber
                min={1024}
                max={65535}
                value={port}
                onChange={(v) => setPort(typeof v === 'number' ? v : REMOTE_DEFAULT_PORT)}
                style={{ width: 110 }}
                data-testid="remote-access-port"
              />
              <Button size="small" onClick={handleApplyPort} data-testid="remote-access-apply-port">
                {t('settings.remoteAccess.applyPort')}
              </Button>
              {status?.running ? (
                <Tag color="success">{t('settings.remoteAccess.running')}</Tag>
              ) : (
                <Tag>{t('settings.remoteAccess.stopped')}</Tag>
              )}
              {status?.error && <Text type="danger" style={{ fontSize: 12 }}>{status.error}</Text>}
            </div>

            {status?.running && (
              <>
                <div>
                  <Text type="secondary" style={{ fontSize: 12 }}>{t('settings.remoteAccess.webUrls')}</Text>
                  <div style={{ marginTop: 4, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {((status.addresses || []).length > 0 ? status.addresses : ['127.0.0.1']).map((ip) => (
                      <Tag key={`web-${ip}`} color="processing" style={{ fontFamily: 'var(--font-mono, monospace)' }} data-testid="remote-access-web-url">
                        https://{ip}:{status.port}
                      </Tag>
                    ))}
                  </div>
                  <Text type="secondary" style={{ fontSize: 12 }}>{t('settings.remoteAccess.webHint')}</Text>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                  <div>
                    <Text type="secondary" style={{ fontSize: 12 }}>{t('settings.remoteAccess.pairCode')}</Text>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4 }}>
                      {pairingValid ? (
                        <>
                          <Text strong style={{ fontSize: 22, letterSpacing: 4, fontFamily: 'var(--font-mono, monospace)' }} data-testid="remote-access-pair-code">
                            {status!.pairing!.code}
                          </Text>
                          <Text type="secondary" style={{ fontSize: 12 }}>
                            {t('settings.remoteAccess.pairCodeTtl', { ttl: formatCountdown(status!.pairing!.expiresAt, now) })}
                          </Text>
                        </>
                      ) : (
                        <Text type="secondary">{t('settings.remoteAccess.pairCodeExpired')}</Text>
                      )}
                      <Button size="small" icon={<ReloadOutlined />} onClick={handleGeneratePairing} data-testid="remote-access-generate-pairing">
                        {t('settings.remoteAccess.generatePairCode')}
                      </Button>
                    </div>
                  </div>
                </div>

                <Tooltip title={t('settings.remoteAccess.fingerprintTip')}>
                  <div>
                    <Text type="secondary" style={{ fontSize: 12 }}>{t('settings.remoteAccess.fingerprint')}</Text>
                    <div style={{ fontFamily: 'var(--font-mono, monospace)', fontSize: 12, wordBreak: 'break-all' }}>
                      {status.fingerprint || '-'}
                    </div>
                  </div>
                </Tooltip>
              </>
            )}

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <Text strong>{t('settings.remoteAccess.strictMode')}</Text>
                <br />
                <Text type="secondary" style={{ fontSize: 12 }}>
                  {t('settings.remoteAccess.strictModeDesc')}
                </Text>
              </div>
              <Switch
                checked={status?.policy?.strict !== false}
                onChange={handlePolicyToggle}
                data-testid="remote-access-strict-mode"
              />
            </div>
          </Space>
        </div>

        {/* ===== 已连接会话 ===== */}
        <div style={cardStyle}>
          <Space direction="vertical" size={8} style={{ width: '100%' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <Text strong>{t('settings.remoteAccess.activeSessions', { count: busySession })}</Text>
              <Button
                size="small"
                danger
                icon={<DisconnectOutlined />}
                disabled={busySession === 0}
                onClick={handleDisconnectAll}
                data-testid="remote-access-disconnect-all"
              >
                {t('settings.remoteAccess.disconnectAll')}
              </Button>
            </div>
            {(status?.sessions || []).length === 0 ? (
              <Text type="secondary" style={{ fontSize: 12 }}>{t('settings.remoteAccess.noSessions')}</Text>
            ) : (
              (status!.sessions || []).map((s) => (
                <div key={s.sessionId} style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <Tag color="processing">{s.deviceName}</Tag>
                  <Text type="secondary" style={{ fontSize: 12 }}>{s.address}</Text>
                  {s.appVersion && <Text type="secondary" style={{ fontSize: 12 }}>v{s.appVersion}</Text>}
                  <Text type="secondary" style={{ fontSize: 12 }}>{formatDateTime(s.connectedAt)}</Text>
                </div>
              ))
            )}
          </Space>
        </div>

        {/* ===== 已配对设备 ===== */}
        <div style={cardStyle}>
          <Space direction="vertical" size={8} style={{ width: '100%' }}>
            <Text strong>{t('settings.remoteAccess.pairedDevices', { count: devices.length })}</Text>
            {devices.length === 0 ? (
              <Text type="secondary" style={{ fontSize: 12 }}>{t('settings.remoteAccess.noDevices')}</Text>
            ) : devices.map((d) => (
              <div key={d.id} style={{ display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <Tag>{d.name}</Tag>
                  {d.revokedAt ? (
                    <Tag color="default">{t('settings.remoteAccess.revoked')}</Tag>
                  ) : (
                    <Tag color="success">{t('settings.remoteAccess.active')}</Tag>
                  )}
                  <Text type="secondary" style={{ fontSize: 12 }}>{d.lastIp || '-'}</Text>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {t('settings.remoteAccess.lastSeen')}: {formatDateTime(d.lastSeenAt)}
                  </Text>
                </div>
                {!d.revokedAt && (
                  <Popconfirm
                    title={t('settings.remoteAccess.revokeConfirm')}
                    onConfirm={() => handleRevokeDevice(d.id)}
                  >
                    <Button size="small" danger data-testid={`remote-access-revoke-${d.id}`}>
                      {t('settings.remoteAccess.revoke')}
                    </Button>
                  </Popconfirm>
                )}
              </div>
            ))}
          </Space>
        </div>

        {/* ===== 审计日志 ===== */}
        {audit.length > 0 && (
          <div style={cardStyle}>
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              <Text strong>{t('settings.remoteAccess.auditTitle')}</Text>
              <div style={{ maxHeight: 220, overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 4 }}>
                {audit.map((a) => (
                  <div key={a.id} style={{ fontSize: 12, display: 'flex', gap: 8, alignItems: 'baseline' }}>
                    <Text type="secondary" style={{ fontSize: 12, flexShrink: 0 }}>{formatDateTime(a.createdAt)}</Text>
                    <Tag
                      color={a.kind === 'denied' ? 'error' : a.kind === 'connect' ? 'success' : a.kind === 'disconnect' ? 'default' : 'processing'}
                      style={{ marginInlineEnd: 0 }}
                    >
                      {a.kind}
                    </Tag>
                    <Text style={{ fontSize: 12 }}>{a.channel || a.summary}</Text>
                    {a.channel && a.summary && (
                      <Text type="secondary" style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 260 }}>
                        {a.summary}
                      </Text>
                    )}
                  </div>
                ))}
              </div>
            </Space>
          </div>
        )}
      </div>
    </div>
  )
}

export default RemoteAccessSection
