import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Button, Checkbox, Empty, Input, Modal, Space, Spin, Tooltip, Typography, theme } from 'antd'
import {
  ArrowUpOutlined,
  DesktopOutlined,
  DownloadOutlined,
  EyeOutlined,
  FileTextOutlined,
  FolderOutlined,
  HomeOutlined,
  HddOutlined,
  ReloadOutlined,
} from '@ant-design/icons'
import { useTranslation } from 'react-i18next'
import type { HostFsEntry, HostFsRoot, HostFsRootKind } from '../../../electron/shared/channels/host-fs'
import type { GeneratedFileInfo } from '../../types'
import FilePreview, { getFileColor, getFileIcon } from './FilePreview'

const { Text } = Typography

export interface HostFileSelection {
  path: string
  name: string
}

interface HostFilePickerProps {
  open: boolean
  /** files：多选文件添加到对话；directory：选择宿主机目录作为任务工作区 */
  mode?: 'files' | 'directory'
  onClose: () => void
  onSelectFiles?: (files: HostFileSelection[]) => void
  onSelectDirectory?: (dir: HostFileSelection) => void
}

const ROOT_ICONS: Record<HostFsRootKind, React.FC<{ style?: React.CSSProperties }>> = {
  home: HomeOutlined,
  desktop: DesktopOutlined,
  documents: FileTextOutlined,
  downloads: DownloadOutlined,
  drive: HddOutlined,
  custom: FolderOutlined,
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '-'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`
}

function formatMtime(ms: number): string {
  if (!ms) return '-'
  try {
    return new Date(ms).toLocaleString()
  } catch {
    return '-'
  }
}

function basenameOf(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, '')
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return idx >= 0 ? trimmed.slice(idx + 1) || trimmed : trimmed
}

function samePath(a: string, b: string): boolean {
  if (!a || !b) return false
  const na = a.replace(/[\\/]+$/, '').toLowerCase()
  const nb = b.replace(/[\\/]+$/, '').toLowerCase()
  return na === nb
}

/** 宿主机文件选择器：浏览宿主机目录、预览文件，并选择文件或目录 */
const HostFilePicker: React.FC<HostFilePickerProps> = ({
  open,
  mode = 'files',
  onClose,
  onSelectFiles,
  onSelectDirectory,
}) => {
  const { t } = useTranslation()
  const { token } = theme.useToken()
  const [roots, setRoots] = useState<HostFsRoot[]>([])
  const [currentPath, setCurrentPath] = useState('')
  const [parentPath, setParentPath] = useState<string | null>(null)
  const [pathInput, setPathInput] = useState('')
  const [entries, setEntries] = useState<HostFsEntry[]>([])
  const [truncated, setTruncated] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<Record<string, HostFsEntry>>({})
  const [preview, setPreview] = useState<GeneratedFileInfo | null>(null)

  const loadDir = useCallback(async (target?: string) => {
    const api = window.electronAPI?.hostFs
    if (!api) return
    setLoading(true)
    setError('')
    try {
      const res = await api.listDir({ path: target || '' })
      if (res?.success) {
        setCurrentPath(res.path)
        setPathInput(res.path)
        setParentPath(res.parent)
        setEntries(res.entries || [])
        setTruncated(!!res.truncated)
      } else {
        setError(res?.error || 'ERROR')
      }
    } catch (err: any) {
      setError(String(err?.message || err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    setSelected({})
    setPreview(null)
    setEntries([])
    setError('')
    setTruncated(false)
    let cancelled = false
    const init = async () => {
      const api = window.electronAPI?.hostFs
      if (!api) return
      setLoading(true)
      try {
        const res = await api.getRoots()
        if (cancelled) return
        setRoots(res?.roots || [])
        await loadDir(res?.defaultPath || '')
      } catch (err: any) {
        if (!cancelled) setError(String(err?.message || err))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void init()
    return () => { cancelled = true }
  }, [open, loadDir])

  const rootLabel = useCallback((root: HostFsRoot): string => {
    switch (root.kind) {
      case 'home': return t('workbench.hostFiles.rootHome')
      case 'desktop': return t('workbench.hostFiles.rootDesktop')
      case 'documents': return t('workbench.hostFiles.rootDocuments')
      case 'downloads': return t('workbench.hostFiles.rootDownloads')
      case 'drive': return root.path
      default: return root.name || root.path
    }
  }, [t])

  const errorText = useMemo(() => {
    if (!error) return ''
    if (error === 'ENOENT') return t('workbench.hostFiles.errNotFound')
    if (error === 'EACCES' || error === 'EPERM') return t('workbench.hostFiles.errNoPermission')
    if (error === 'NOT_DIRECTORY') return t('workbench.hostFiles.errNotDirectory')
    return t('workbench.hostFiles.loadError', { error })
  }, [error, t])

  const selectedEntries = useMemo(() => Object.values(selected), [selected])

  const toggleSelect = useCallback((entry: HostFsEntry) => {
    setSelected((prev) => {
      const next = { ...prev }
      if (next[entry.path]) delete next[entry.path]
      else next[entry.path] = entry
      return next
    })
  }, [])

  const handleAddFiles = useCallback(() => {
    if (selectedEntries.length === 0) return
    onSelectFiles?.(selectedEntries.map((entry) => ({ path: entry.path, name: entry.name })))
  }, [onSelectFiles, selectedEntries])

  const handleSelectDirectory = useCallback(() => {
    if (!currentPath) return
    onSelectDirectory?.({ path: currentPath, name: basenameOf(currentPath) || currentPath })
  }, [currentPath, onSelectDirectory])

  const footer = (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
      <Text type="secondary" ellipsis style={{ fontSize: 12, flex: 1, minWidth: 0 }}>
        {mode === 'files'
          ? t('workbench.hostFiles.selected', { count: selectedEntries.length })
          : currentPath}
      </Text>
      <Space size={8}>
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        {mode === 'directory' ? (
          <Button
            type="primary"
            disabled={!currentPath || loading}
            onClick={handleSelectDirectory}
            data-testid="host-fs-select-dir"
          >
            {t('workbench.hostFiles.selectCurrentDir')}
          </Button>
        ) : (
          <Button
            type="primary"
            disabled={selectedEntries.length === 0}
            onClick={handleAddFiles}
            data-testid="host-fs-add"
          >
            {t('workbench.hostFiles.addSelected', { count: selectedEntries.length })}
          </Button>
        )}
      </Space>
    </div>
  )

  return (
    <>
      <Modal
        open={open}
        title={mode === 'directory' ? t('workbench.hostFiles.titleDirectory') : t('workbench.hostFiles.title')}
        width={820}
        onCancel={onClose}
        footer={footer}
        destroyOnHidden
      >
        <div data-testid="host-file-picker" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {roots.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {roots.map((root) => {
                const Icon = ROOT_ICONS[root.kind] || FolderOutlined
                const active = samePath(currentPath, root.path)
                return (
                  <Button
                    key={`${root.kind}-${root.path}`}
                    size="small"
                    type={active ? 'primary' : 'default'}
                    icon={<Icon />}
                    onClick={() => void loadDir(root.path)}
                    data-testid="host-fs-root"
                  >
                    {rootLabel(root)}
                  </Button>
                )
              })}
            </div>
          )}

          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <Tooltip title={t('workbench.hostFiles.up')}>
              <Button
                size="small"
                icon={<ArrowUpOutlined />}
                disabled={!parentPath || loading}
                onClick={() => { if (parentPath) void loadDir(parentPath) }}
                data-testid="host-fs-up"
              />
            </Tooltip>
            <Input
              size="small"
              value={pathInput}
              onChange={(event) => setPathInput(event.target.value)}
              onPressEnter={() => void loadDir(pathInput)}
              placeholder={t('workbench.hostFiles.addressPlaceholder')}
              allowClear
              data-testid="host-fs-path"
            />
            <Tooltip title={t('workbench.hostFiles.refresh')}>
              <Button
                size="small"
                icon={<ReloadOutlined />}
                disabled={!currentPath || loading}
                onClick={() => void loadDir(currentPath)}
              />
            </Tooltip>
          </div>

          {errorText && (
            <Text type="danger" style={{ fontSize: 12 }} data-testid="host-fs-error">{errorText}</Text>
          )}

          <div
            style={{
              height: 380,
              overflowY: 'auto',
              border: `1px solid ${token.colorBorderSecondary}`,
              borderRadius: token.borderRadiusLG,
              background: token.colorBgContainer,
              position: 'relative',
            }}
          >
            {loading ? (
              <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <Spin />
              </div>
            ) : entries.length === 0 ? (
              <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t('workbench.hostFiles.empty')} />
              </div>
            ) : (
              entries.map((entry) => {
                const isSelected = !!selected[entry.path]
                const IconComp = entry.isDirectory ? FolderOutlined : getFileIcon(entry.ext)
                const iconColor = entry.isDirectory ? token.colorWarning : getFileColor(entry.ext)
                return (
                  <div
                    key={entry.path}
                    data-testid={entry.isDirectory ? 'host-fs-dir' : 'host-fs-file'}
                    data-name={entry.name}
                    onClick={() => {
                      if (entry.isDirectory) void loadDir(entry.path)
                      else if (mode !== 'directory') toggleSelect(entry)
                    }}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      padding: '6px 10px',
                      cursor: 'pointer',
                      background: isSelected ? token.colorPrimaryBg : 'transparent',
                      borderBottom: `1px solid ${token.colorBorderSecondary}`,
                    }}
                    onMouseEnter={(event) => {
                      if (!isSelected) event.currentTarget.style.background = token.colorBgTextHover
                    }}
                    onMouseLeave={(event) => {
                      event.currentTarget.style.background = isSelected ? token.colorPrimaryBg : 'transparent'
                    }}
                  >
                    {mode === 'files' && !entry.isDirectory && (
                      <Checkbox
                        checked={isSelected}
                        onClick={(event) => event.stopPropagation()}
                        onChange={() => toggleSelect(entry)}
                      />
                    )}
                    <IconComp style={{ color: iconColor, fontSize: 16, flexShrink: 0 }} />
                    <span
                      title={entry.path}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        fontSize: 13,
                        color: token.colorText,
                      }}
                    >
                      {entry.name}
                    </span>
                    {entry.isDirectory ? (
                      <span style={{ fontSize: 12, color: token.colorTextTertiary, flexShrink: 0 }}>›</span>
                    ) : (
                      <>
                        <span style={{ fontSize: 11, color: token.colorTextTertiary, flexShrink: 0, width: 74, textAlign: 'right' }}>
                          {formatFileSize(entry.size)}
                        </span>
                        <span style={{ fontSize: 11, color: token.colorTextTertiary, flexShrink: 0, width: 138, textAlign: 'right' }}>
                          {formatMtime(entry.mtime)}
                        </span>
                        <Tooltip title={t('workbench.hostFiles.preview')}>
                          <Button
                            type="text"
                            size="small"
                            icon={<EyeOutlined style={{ fontSize: 13 }} />}
                            data-testid="host-fs-preview"
                            onClick={(event) => {
                              event.stopPropagation()
                              setPreview({
                                path: entry.path,
                                name: entry.name,
                                ext: entry.ext,
                                size: entry.size,
                                mtime: entry.mtime,
                              })
                            }}
                          />
                        </Tooltip>
                      </>
                    )}
                  </div>
                )
              })
            )}
          </div>

          {truncated && (
            <Text type="secondary" style={{ fontSize: 12 }}>
              {t('workbench.hostFiles.truncated', { count: entries.length })}
            </Text>
          )}
        </div>
      </Modal>

      <Modal
        open={!!preview}
        title={preview?.name}
        width={920}
        footer={null}
        onCancel={() => setPreview(null)}
        destroyOnHidden
        styles={{ body: { height: '68vh', padding: 0, overflow: 'hidden' } }}
      >
        {preview && (
          <div data-testid="host-file-preview" style={{ height: '100%' }}>
            <FilePreview file={preview} hideSystemActions />
          </div>
        )}
      </Modal>
    </>
  )
}

export default HostFilePicker
