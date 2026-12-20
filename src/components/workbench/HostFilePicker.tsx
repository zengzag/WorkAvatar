import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { App, Button, Checkbox, Empty, Input, Modal, Popover, Space, Spin, Tooltip, Typography, theme } from 'antd'
import {
  ArrowLeftOutlined,
  ArrowRightOutlined,
  ArrowUpOutlined,
  CheckOutlined,
  CloseOutlined,
  DeleteOutlined,
  DesktopOutlined,
  DownloadOutlined,
  EditOutlined,
  EyeOutlined,
  FileTextOutlined,
  FolderOutlined,
  HomeOutlined,
  HddOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
  StarFilled,
  StarOutlined,
  TagOutlined,
} from '@ant-design/icons'
import { useTranslation } from 'react-i18next'
import type { HostFsEntry, HostFsRoot, HostFsRootKind } from '../../../electron/shared/channels/host-fs'
import { downloadHostTargets, type HostDownloadTarget } from '../../utils/host-file-download'
import FilePreview, { getFileColor, getFileIcon } from './FilePreview'
import {
  addHostFsBookmark,
  addHostFsTag,
  deleteHostFsTag,
  getHostFsPathTagIds,
  isHostFsBookmarked,
  listHostFsTagged,
  loadHostFsPrefs,
  removeHostFsBookmark,
  renameHostFsTag,
  sameHostFsPath,
  saveHostFsPrefs,
  setHostFsLastPath,
  setHostFsPathTags,
  toggleHostFsBookmark,
  type HostFsPrefs,
  type HostFsTag,
  type HostFsTaggedItem,
} from './host-fs-prefs'
import {
  basenameOf,
  buildPathCrumbs,
  extOf,
  filterHostEntries,
  formatFileSize,
  formatMtime,
  sortHostEntries,
  type HostFsSortDir,
  type HostFsSortKey,
} from './host-fs-utils'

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

const ICON_BUTTON_STYLE: React.CSSProperties = { width: 24, height: 24, minWidth: 24, padding: 0 }
const ELLIPSIS: React.CSSProperties = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }

function entryFromTagged(item: HostFsTaggedItem): HostFsEntry {
  return {
    name: item.name,
    path: item.path,
    isDirectory: item.isDirectory,
    ext: item.isDirectory ? '' : extOf(item.name),
    size: 0,
    mtime: 0,
  }
}

function parentOfPath(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, '')
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (idx <= 0) return trimmed.slice(0, idx + 1) || ''
  return trimmed.slice(0, idx)
}

interface TagAssignContentProps {
  tags: HostFsTag[]
  tagIds: string[]
  onToggle: (tagId: string) => void
  onCreate: (name: string) => boolean
}

const TagAssignContent: React.FC<TagAssignContentProps> = ({ tags, tagIds, onToggle, onCreate }) => {
  const { t } = useTranslation()
  const { token } = theme.useToken()
  const [name, setName] = useState('')

  const submit = () => {
    if (!name.trim()) return
    if (onCreate(name)) setName('')
  }

  return (
    <div style={{ width: 228 }} data-testid="host-fs-tag-popover">
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, maxHeight: 168, overflowY: 'auto' }}>
        {tags.length === 0 && (
          <Text type="secondary" style={{ fontSize: 12 }}>{t('workbench.hostFiles.tagEmpty')}</Text>
        )}
        {tags.map((tag) => {
          const active = tagIds.includes(tag.id)
          return (
            <button
              key={tag.id}
              type="button"
              data-testid="host-fs-tag-option"
              data-name={tag.name}
              onClick={() => onToggle(tag.id)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: '2px 8px',
                borderRadius: 10,
                cursor: 'pointer',
                fontSize: 12,
                lineHeight: '18px',
                fontFamily: 'inherit',
                border: `1px solid ${active ? tag.color : token.colorBorderSecondary}`,
                background: active ? `${tag.color}1f` : 'transparent',
                color: active ? tag.color : token.colorText,
              }}
            >
              <span style={{ width: 6, height: 6, borderRadius: '50%', background: tag.color, flexShrink: 0 }} />
              {tag.name}
              {active && <CheckOutlined style={{ fontSize: 10 }} />}
            </button>
          )
        })}
      </div>
      <div style={{ display: 'flex', gap: 4, marginTop: 8 }}>
        <Input
          size="small"
          value={name}
          onChange={(event) => setName(event.target.value)}
          onPressEnter={submit}
          placeholder={t('workbench.hostFiles.newTagPlaceholder')}
          maxLength={24}
          data-testid="host-fs-tag-create-input"
        />
        <Button
          size="small"
          type="primary"
          disabled={!name.trim()}
          onClick={submit}
          data-testid="host-fs-tag-create-confirm"
        >
          {t('workbench.hostFiles.add')}
        </Button>
      </div>
    </div>
  )
}

/** 宿主机文件管理器：浏览/预览/下载宿主机文件，固定文件夹与标签，并可选择文件或目录 */
const HostFilePicker: React.FC<HostFilePickerProps> = ({
  open,
  mode = 'files',
  onClose,
  onSelectFiles,
  onSelectDirectory,
}) => {
  const { t } = useTranslation()
  const { token } = theme.useToken()
  const { message } = App.useApp()

  const [roots, setRoots] = useState<HostFsRoot[]>([])
  const [currentPath, setCurrentPath] = useState('')
  const [parentPath, setParentPath] = useState<string | null>(null)
  const [pathInput, setPathInput] = useState('')
  const [entries, setEntries] = useState<HostFsEntry[]>([])
  const [truncated, setTruncated] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<Record<string, HostFsEntry>>({})
  const [preview, setPreview] = useState<HostFsEntry | null>(null)
  const [prefs, setPrefs] = useState<HostFsPrefs>(() => loadHostFsPrefs())
  const prefsRef = useRef(prefs)
  const loadSeqRef = useRef(0)
  const [activeTagId, setActiveTagId] = useState<string | null>(null)
  const [filterText, setFilterText] = useState('')
  const [sortKey, setSortKey] = useState<HostFsSortKey>('name')
  const [sortDir, setSortDir] = useState<HostFsSortDir>('asc')
  const [history, setHistory] = useState<{ stack: string[]; index: number }>({ stack: [], index: -1 })
  const [downloading, setDownloading] = useState(false)
  const [creatingTag, setCreatingTag] = useState(false)
  const [newTagName, setNewTagName] = useState('')
  const [editingTagId, setEditingTagId] = useState<string | null>(null)
  const [editingTagName, setEditingTagName] = useState('')
  const [addingBookmark, setAddingBookmark] = useState(false)
  const [bookmarkPathInput, setBookmarkPathInput] = useState('')

  prefsRef.current = prefs

  const applyPrefs = useCallback((updater: (prev: HostFsPrefs) => HostFsPrefs) => {
    const next = updater(prefsRef.current)
    if (next === prefsRef.current) return
    prefsRef.current = next
    saveHostFsPrefs(next)
    setPrefs(next)
  }, [])

  const loadDir = useCallback(async (target?: string, options?: { history?: 'push' | 'none' }) => {
    const api = window.electronAPI?.hostFs
    if (!api) return
    const seq = ++loadSeqRef.current
    setLoading(true)
    setError('')
    try {
      const res = await api.listDir({ path: target || '' })
      if (seq !== loadSeqRef.current) return
      if (res?.success) {
        setCurrentPath(res.path)
        setPathInput(res.path)
        setParentPath(res.parent)
        setEntries(res.entries || [])
        setTruncated(!!res.truncated)
        setActiveTagId(null)
        setFilterText('')
        applyPrefs((prev) => setHostFsLastPath(prev, res.path))
        if (options?.history !== 'none') {
          setHistory((prev) => {
            const stack = prev.stack.slice(0, prev.index + 1)
            if (stack[stack.length - 1] === res.path) return prev
            stack.push(res.path)
            return { stack, index: stack.length - 1 }
          })
        }
      } else {
        setError(res?.error || 'ERROR')
      }
    } catch (err: any) {
      if (seq === loadSeqRef.current) setError(String(err?.message || err))
    } finally {
      if (seq === loadSeqRef.current) setLoading(false)
    }
  }, [applyPrefs])

  useEffect(() => {
    if (!open) return
    setSelected({})
    setPreview(null)
    setEntries([])
    setError('')
    setTruncated(false)
    setActiveTagId(null)
    setFilterText('')
    setCreatingTag(false)
    setNewTagName('')
    setEditingTagId(null)
    setEditingTagName('')
    setAddingBookmark(false)
    setBookmarkPathInput('')
    setHistory({ stack: [], index: -1 })
    loadSeqRef.current += 1
    const openToken = loadSeqRef.current
    const latestPrefs = loadHostFsPrefs()
    prefsRef.current = latestPrefs
    setPrefs(latestPrefs)
    let cancelled = false
    const init = async () => {
      const api = window.electronAPI?.hostFs
      if (!api) return
      setLoading(true)
      try {
        const res = await api.getRoots()
        if (cancelled) return
        setRoots(res?.roots || [])
        if (loadSeqRef.current !== openToken) return
        const defaultPath = res?.defaultPath || ''
        if (latestPrefs.lastPath) {
          const tried = await api.listDir({ path: latestPrefs.lastPath })
          if (cancelled || loadSeqRef.current !== openToken) return
          if (tried?.success) {
            await loadDir(tried.path)
            return
          }
        }
        await loadDir(defaultPath)
      } catch (err: any) {
        if (!cancelled && loadSeqRef.current === openToken) setError(String(err?.message || err))
      } finally {
        if (!cancelled && loadSeqRef.current === openToken) setLoading(false)
      }
    }
    void init()
    return () => { cancelled = true }
  }, [open, loadDir])

  const errorText = useMemo(() => {
    if (!error) return ''
    if (error === 'ENOENT') return t('workbench.hostFiles.errNotFound')
    if (error === 'EACCES' || error === 'EPERM') return t('workbench.hostFiles.errNoPermission')
    if (error === 'NOT_DIRECTORY') return t('workbench.hostFiles.errNotDirectory')
    if (error === 'RESTRICTED') return t('workbench.hostFiles.errRestricted')
    return t('workbench.hostFiles.loadError', { error })
  }, [error, t])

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

  const visibleEntries = useMemo(
    () => sortHostEntries(filterHostEntries(entries, filterText), sortKey, sortDir),
    [entries, filterText, sortKey, sortDir],
  )

  const selectableFiles = useMemo(
    () => visibleEntries.filter((entry) => !entry.isDirectory),
    [visibleEntries],
  )
  const allSelected = selectableFiles.length > 0 && selectableFiles.every((entry) => !!selected[entry.path])
  const someSelected = selectableFiles.some((entry) => !!selected[entry.path])

  const selectedEntries = useMemo(() => Object.values(selected), [selected])

  const activeTag = useMemo(
    () => prefs.tags.find((tag) => tag.id === activeTagId) || null,
    [prefs.tags, activeTagId],
  )
  const taggedItems = useMemo(
    () => (activeTag ? filterHostEntries(listHostFsTagged(prefs, activeTag.id), filterText) : []),
    [prefs, activeTag, filterText],
  )

  const tagCounts = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const entry of Object.values(prefs.tagged)) {
      for (const id of entry.tagIds) counts[id] = (counts[id] || 0) + 1
    }
    return counts
  }, [prefs.tagged])

  const crumbs = useMemo(() => buildPathCrumbs(currentPath), [currentPath])
  const pinnedCurrent = useMemo(
    () => !!currentPath && isHostFsBookmarked(prefs, currentPath),
    [prefs, currentPath],
  )
  const canBack = history.index > 0
  const canForward = history.index >= 0 && history.index < history.stack.length - 1

  const toggleSelect = useCallback((entry: HostFsEntry) => {
    setSelected((prev) => {
      const next = { ...prev }
      if (next[entry.path]) delete next[entry.path]
      else next[entry.path] = entry
      return next
    })
  }, [])

  const toggleSelectAll = useCallback(() => {
    setSelected((prev) => {
      const next = { ...prev }
      if (allSelected) {
        for (const entry of selectableFiles) delete next[entry.path]
      } else {
        for (const entry of selectableFiles) next[entry.path] = entry
      }
      return next
    })
  }, [allSelected, selectableFiles])

  const handleSort = useCallback((key: HostFsSortKey) => {
    if (sortKey === key) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'))
    } else {
      setSortKey(key)
      setSortDir(key === 'name' ? 'asc' : 'desc')
    }
  }, [sortKey])

  const goBack = useCallback(() => {
    if (history.index <= 0) return
    const target = history.stack[history.index - 1]
    setHistory((prev) => ({ ...prev, index: prev.index - 1 }))
    void loadDir(target, { history: 'none' })
  }, [history, loadDir])

  const goForward = useCallback(() => {
    if (history.index < 0 || history.index >= history.stack.length - 1) return
    const target = history.stack[history.index + 1]
    setHistory((prev) => ({ ...prev, index: prev.index + 1 }))
    void loadDir(target, { history: 'none' })
  }, [history, loadDir])

  const handleDownload = useCallback(async (targets: HostDownloadTarget[]) => {
    if (targets.length === 0 || downloading) return
    setDownloading(true)
    try {
      await downloadHostTargets(targets)
    } catch (err: any) {
      const code = String(err?.message || err)
      if (code === 'REMOTE_NEED_AUTH') return
      let text = t('workbench.hostFiles.downloadFailed', { error: code })
      if (code === 'RESTRICTED') text = t('workbench.hostFiles.errRestricted')
      else if (code === 'ZIP_TOO_LARGE') text = t('workbench.hostFiles.downloadTooLarge')
      else if (code === 'ZIP_TOO_MANY_FILES') text = t('workbench.hostFiles.downloadTooMany')
      else if (code === 'ZIP_EMPTY') text = t('workbench.hostFiles.downloadEmpty')
      else if (code === 'BUSY') text = t('workbench.hostFiles.downloadBusy')
      message.error(text)
    } finally {
      setDownloading(false)
    }
  }, [downloading, message, t])

  const handleAddFiles = useCallback(() => {
    if (selectedEntries.length === 0) return
    onSelectFiles?.(selectedEntries.map((entry) => ({ path: entry.path, name: entry.name })))
  }, [onSelectFiles, selectedEntries])

  const handleSelectDirectory = useCallback(() => {
    if (!currentPath) return
    onSelectDirectory?.({ path: currentPath, name: basenameOf(currentPath) || currentPath })
  }, [currentPath, onSelectDirectory])

  const togglePinCurrent = useCallback(() => {
    if (!currentPath) return
    applyPrefs((prev) => toggleHostFsBookmark(prev, currentPath, basenameOf(currentPath) || currentPath))
  }, [applyPrefs, currentPath])

  const submitBookmarkPath = useCallback(() => {
    const raw = bookmarkPathInput.trim()
    if (!raw) return
    applyPrefs((prev) => addHostFsBookmark(prev, raw))
    setBookmarkPathInput('')
    setAddingBookmark(false)
  }, [applyPrefs, bookmarkPathInput])

  const submitNewTag = useCallback(() => {
    const result = addHostFsTag(prefsRef.current, newTagName)
    if (!result.tag) {
      if (result.error === 'DUPLICATE') message.warning(t('workbench.hostFiles.tagDuplicate'))
      return
    }
    applyPrefs(() => result.prefs)
    setNewTagName('')
    setCreatingTag(false)
  }, [applyPrefs, message, newTagName, t])

  const commitTagRename = useCallback(() => {
    if (!editingTagId) return
    applyPrefs((prev) => renameHostFsTag(prev, editingTagId, editingTagName))
    setEditingTagId(null)
    setEditingTagName('')
  }, [applyPrefs, editingTagId, editingTagName])

  const handleDeleteTag = useCallback((tagId: string) => {
    applyPrefs((prev) => deleteHostFsTag(prev, tagId))
    if (activeTagId === tagId) setActiveTagId(null)
    if (editingTagId === tagId) setEditingTagId(null)
  }, [activeTagId, applyPrefs, editingTagId])

  const handleTogglePathTag = useCallback((item: { path: string; name: string; isDirectory: boolean }, tagId: string) => {
    const current = getHostFsPathTagIds(prefsRef.current, item.path)
    const nextIds = current.includes(tagId) ? current.filter((id) => id !== tagId) : [...current, tagId]
    applyPrefs((prev) => setHostFsPathTags(prev, item, nextIds))
  }, [applyPrefs])

  const handleCreateTagForPath = useCallback((item: { path: string; name: string; isDirectory: boolean }, rawName: string): boolean => {
    const result = addHostFsTag(prefsRef.current, rawName)
    if (!result.tag) {
      if (result.error === 'DUPLICATE') message.warning(t('workbench.hostFiles.tagDuplicate'))
      return false
    }
    const current = getHostFsPathTagIds(result.prefs, item.path)
    const next = setHostFsPathTags(result.prefs, item, [...current, result.tag.id])
    applyPrefs(() => next)
    return true
  }, [applyPrefs, message, t])

  const renderTagChip = (tag: HostFsTag) => (
    <span
      key={tag.id}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 3,
        padding: '0 6px',
        height: 18,
        borderRadius: 9,
        fontSize: 10,
        lineHeight: '18px',
        background: `${tag.color}1f`,
        color: tag.color,
        border: `1px solid ${tag.color}33`,
        maxWidth: 96,
        flexShrink: 0,
      }}
    >
      <span style={{ width: 5, height: 5, borderRadius: '50%', background: tag.color, flexShrink: 0 }} />
      <span style={ELLIPSIS}>{tag.name}</span>
    </span>
  )

  const hoverRow = (active: boolean) => ({
    onMouseEnter: (event: React.MouseEvent<HTMLDivElement>) => {
      if (!active) event.currentTarget.style.background = token.colorBgTextHover
    },
    onMouseLeave: (event: React.MouseEvent<HTMLDivElement>) => {
      event.currentTarget.style.background = active ? token.colorPrimaryBg : 'transparent'
    },
  })

  const renderActions = (entry: HostFsEntry) => {
    const tagIds = getHostFsPathTagIds(prefs, entry.path)
    const item = { path: entry.path, name: entry.name, isDirectory: entry.isDirectory }
    return (
      <div
        style={{ display: 'flex', alignItems: 'center', gap: 2, flexShrink: 0, width: 84, justifyContent: 'flex-end' }}
        onClick={(event) => event.stopPropagation()}
      >
        {!entry.isDirectory && (
          <Tooltip title={t('workbench.hostFiles.preview')}>
            <Button
              type="text"
              size="small"
              icon={<EyeOutlined style={{ fontSize: 13 }} />}
              data-testid="host-fs-preview"
              onClick={() => setPreview(entry)}
              style={ICON_BUTTON_STYLE}
            />
          </Tooltip>
        )}
        <Tooltip title={t('workbench.hostFiles.download')}>
          <Button
            type="text"
            size="small"
            icon={<DownloadOutlined style={{ fontSize: 13 }} />}
            data-testid="host-fs-download"
            disabled={downloading}
            onClick={() => void handleDownload([{ path: entry.path, name: entry.name, isDirectory: entry.isDirectory }])}
            style={ICON_BUTTON_STYLE}
          />
        </Tooltip>
        <Popover
          trigger="click"
          placement="bottomRight"
          destroyOnHidden
          content={(
            <TagAssignContent
              tags={prefs.tags}
              tagIds={tagIds}
              onToggle={(tagId) => handleTogglePathTag(item, tagId)}
              onCreate={(name) => handleCreateTagForPath(item, name)}
            />
          )}
        >
          <Button
            type="text"
            size="small"
            icon={<TagOutlined style={{ fontSize: 13, color: tagIds.length > 0 ? token.colorPrimary : undefined }} />}
            data-testid="host-fs-row-tag"
            title={t('workbench.hostFiles.assignTags')}
            style={ICON_BUTTON_STYLE}
          />
        </Popover>
      </div>
    )
  }

  const renderEntryRow = (entry: HostFsEntry) => {
    const isSelected = !!selected[entry.path]
    const IconComp = entry.isDirectory ? FolderOutlined : getFileIcon(entry.ext)
    const iconColor = entry.isDirectory ? token.colorWarning : getFileColor(entry.ext)
    const entryTagIds = getHostFsPathTagIds(prefs, entry.path)
    const entryTags = prefs.tags.filter((tag) => entryTagIds.includes(tag.id))
    return (
      <div
        key={entry.path}
        data-testid={entry.isDirectory ? 'host-fs-dir' : 'host-fs-file'}
        data-name={entry.name}
        onClick={() => {
          if (entry.isDirectory) void loadDir(entry.path)
          else if (mode !== 'directory') toggleSelect(entry)
        }}
        onDoubleClick={(event) => {
          if (!entry.isDirectory) {
            event.stopPropagation()
            setPreview(entry)
          }
        }}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '5px 12px',
          cursor: 'pointer',
          background: isSelected ? token.colorPrimaryBg : 'transparent',
          borderBottom: `1px solid ${token.colorBorderSecondary}`,
          fontSize: 13,
          color: token.colorText,
        }}
        {...hoverRow(isSelected)}
      >
        {mode === 'files' && (
          entry.isDirectory ? (
            <span style={{ width: 16, flexShrink: 0 }} />
          ) : (
            <Checkbox
              checked={isSelected}
              onClick={(event) => event.stopPropagation()}
              onChange={() => toggleSelect(entry)}
            />
          )
        )}
        <IconComp style={{ color: iconColor, fontSize: 16, flexShrink: 0 }} />
        <span style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 6 }}>
          <span title={entry.path} style={{ ...ELLIPSIS, fontSize: 13 }}>{entry.name}</span>
          {entryTags.map(renderTagChip)}
        </span>
        {entry.isDirectory ? (
          <>
            <span className="wa-hostfs-col-size" style={{ width: 74, flexShrink: 0 }} />
            <span className="wa-hostfs-col-mtime" style={{ width: 138, flexShrink: 0 }} />
            <span style={{ color: token.colorTextTertiary, fontSize: 12, flexShrink: 0 }}>›</span>
          </>
        ) : (
          <>
            <span className="wa-hostfs-col-size" style={{ fontSize: 11, color: token.colorTextTertiary, flexShrink: 0, width: 74, textAlign: 'right' }}>
              {formatFileSize(entry.size)}
            </span>
            <span className="wa-hostfs-col-mtime" style={{ fontSize: 11, color: token.colorTextTertiary, flexShrink: 0, width: 138, textAlign: 'right' }}>
              {formatMtime(entry.mtime)}
            </span>
          </>
        )}
        {renderActions(entry)}
      </div>
    )
  }

  const renderTaggedRow = (item: HostFsTaggedItem) => {
    const entry = entryFromTagged(item)
    const isSelected = !!selected[item.path]
    const IconComp = item.isDirectory ? FolderOutlined : getFileIcon(entry.ext)
    const iconColor = item.isDirectory ? token.colorWarning : getFileColor(entry.ext)
    const entryTags = prefs.tags.filter((tag) => item.tagIds.includes(tag.id))
    const parent = parentOfPath(item.path)
    return (
      <div
        key={item.path}
        data-testid="host-fs-tagged-item"
        data-name={item.name}
        data-path={item.path}
        onClick={() => {
          if (item.isDirectory) void loadDir(item.path)
          else if (mode !== 'directory') toggleSelect(entry)
        }}
        onDoubleClick={(event) => {
          if (!item.isDirectory) {
            event.stopPropagation()
            setPreview(entry)
          }
        }}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '6px 12px',
          cursor: 'pointer',
          background: isSelected ? token.colorPrimaryBg : 'transparent',
          borderBottom: `1px solid ${token.colorBorderSecondary}`,
          fontSize: 13,
          color: token.colorText,
        }}
        {...hoverRow(isSelected)}
      >
        {mode === 'files' && (
          item.isDirectory ? (
            <span style={{ width: 16, flexShrink: 0 }} />
          ) : (
            <Checkbox
              checked={isSelected}
              onClick={(event) => event.stopPropagation()}
              onChange={() => toggleSelect(entry)}
            />
          )
        )}
        <IconComp style={{ color: iconColor, fontSize: 16, flexShrink: 0 }} />
        <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <span title={item.path} style={{ ...ELLIPSIS, fontSize: 13 }}>{item.name}</span>
            {entryTags.map(renderTagChip)}
          </span>
          <span title={parent} style={{ ...ELLIPSIS, fontSize: 11, color: token.colorTextTertiary }}>{parent}</span>
        </span>
        {renderActions(entry)}
      </div>
    )
  }

  const footer = (
    <div className="wa-hostfs-footer" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
      <Text type="secondary" ellipsis style={{ fontSize: 12, flex: 1, minWidth: 0 }}>
        {mode === 'files'
          ? t('workbench.hostFiles.selected', { count: selectedEntries.length })
          : currentPath}
      </Text>
      <Space size={8}>
        {selectedEntries.length > 0 && (
          <Button
            icon={<DownloadOutlined />}
            loading={downloading}
            disabled={loading}
            onClick={() => void handleDownload(selectedEntries.map((entry) => ({
              path: entry.path,
              name: entry.name,
              isDirectory: entry.isDirectory,
            })))}
            data-testid="host-fs-download-selected"
          >
            {t('workbench.hostFiles.downloadSelected', { count: selectedEntries.length })}
          </Button>
        )}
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

  const sidebarItemStyle = (active: boolean): React.CSSProperties => ({
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    padding: '4px 6px',
    borderRadius: 6,
    cursor: 'pointer',
    fontSize: 13,
    color: token.colorText,
    background: active ? token.colorPrimaryBg : 'transparent',
  })

  const sortLabel = (label: string, key: HostFsSortKey) => (
    `${label}${sortKey === key ? (sortDir === 'asc' ? ' ↑' : ' ↓') : ''}`
  )

  const columnHeaderStyle: React.CSSProperties = {
    border: 'none',
    background: 'transparent',
    padding: 0,
    cursor: 'pointer',
    fontFamily: 'inherit',
    fontSize: 11,
    color: token.colorTextTertiary,
  }

  return (
    <>
      <Modal
        open={open}
        title={mode === 'directory' ? t('workbench.hostFiles.titleDirectory') : t('workbench.hostFiles.title')}
        width={980}
        onCancel={onClose}
        footer={footer}
        destroyOnHidden
        rootClassName="wa-hostfs-modal"
        styles={{ body: { padding: 0 } }}
      >
        <div
          data-testid="host-file-picker"
          className="wa-hostfs-layout"
          style={{
            display: 'flex',
            height: 560,
            borderTop: `1px solid ${token.colorBorderSecondary}`,
            background: token.colorBgContainer,
          }}
        >
          <aside
            className="wa-hostfs-aside"
            style={{
              width: 208,
              flexShrink: 0,
              borderRight: `1px solid ${token.colorBorderSecondary}`,
              background: token.colorBgLayout,
              padding: 8,
              overflowY: 'auto',
            }}
          >
            {roots.length > 0 && (
              <div style={{ marginBottom: 10 }}>
                <div style={{ fontSize: 11, color: token.colorTextTertiary, padding: '4px 6px' }}>
                  {t('workbench.hostFiles.sectionLocations')}
                </div>
                {roots.map((root) => {
                  const Icon = ROOT_ICONS[root.kind] || FolderOutlined
                  const active = !activeTagId && sameHostFsPath(currentPath, root.path)
                  return (
                    <div
                      key={`${root.kind}-${root.path}`}
                      data-testid="host-fs-root"
                      data-path={root.path}
                      title={root.path}
                      onClick={() => void loadDir(root.path)}
                      style={sidebarItemStyle(active)}
                      {...hoverRow(active)}
                    >
                      <Icon style={{ fontSize: 14, color: token.colorTextSecondary, flexShrink: 0 }} />
                      <span style={{ ...ELLIPSIS, flex: 1 }}>{rootLabel(root)}</span>
                    </div>
                  )
                })}
              </div>
            )}

            <div style={{ marginBottom: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '4px 6px' }}>
                <span style={{ fontSize: 11, color: token.colorTextTertiary }}>{t('workbench.hostFiles.sectionBookmarks')}</span>
                <Tooltip title={t('workbench.hostFiles.addBookmark')}>
                  <Button
                    type="text"
                    size="small"
                    icon={<PlusOutlined style={{ fontSize: 11 }} />}
                    onClick={() => {
                      setAddingBookmark((prev) => !prev)
                      setBookmarkPathInput(currentPath)
                    }}
                    data-testid="host-fs-bookmark-add"
                    style={{ width: 20, height: 20, minWidth: 20 }}
                  />
                </Tooltip>
              </div>
              {addingBookmark && (
                <div style={{ display: 'flex', gap: 4, padding: '2px 4px 6px' }}>
                  <Input
                    size="small"
                    autoFocus
                    value={bookmarkPathInput}
                    onChange={(event) => setBookmarkPathInput(event.target.value)}
                    onPressEnter={submitBookmarkPath}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') {
                        setAddingBookmark(false)
                        setBookmarkPathInput('')
                      }
                    }}
                    placeholder={t('workbench.hostFiles.bookmarkPathPlaceholder')}
                    data-testid="host-fs-bookmark-path-input"
                  />
                  <Button size="small" type="primary" disabled={!bookmarkPathInput.trim()} onClick={submitBookmarkPath}>
                    {t('workbench.hostFiles.add')}
                  </Button>
                </div>
              )}
              {prefs.bookmarks.length === 0 ? (
                !addingBookmark && (
                  <div style={{ fontSize: 11, color: token.colorTextTertiary, padding: '2px 6px', lineHeight: 1.5 }}>
                    {t('workbench.hostFiles.bookmarkEmpty')}
                  </div>
                )
              ) : (
                prefs.bookmarks.map((bookmark) => {
                  const active = !activeTagId && sameHostFsPath(currentPath, bookmark.path)
                  return (
                    <div
                      key={bookmark.path}
                      data-testid="host-fs-bookmark-item"
                      data-path={bookmark.path}
                      title={bookmark.path}
                      onClick={() => void loadDir(bookmark.path)}
                      style={sidebarItemStyle(active)}
                      {...hoverRow(active)}
                    >
                      <FolderOutlined style={{ fontSize: 14, color: token.colorWarning, flexShrink: 0 }} />
                      <span style={{ ...ELLIPSIS, flex: 1 }}>{bookmark.name}</span>
                      <Button
                        type="text"
                        size="small"
                        icon={<CloseOutlined style={{ fontSize: 10 }} />}
                        title={t('workbench.hostFiles.removeBookmark')}
                        data-testid="host-fs-bookmark-remove"
                        onClick={(event) => {
                          event.stopPropagation()
                          applyPrefs((prev) => removeHostFsBookmark(prev, bookmark.path))
                        }}
                        style={{ width: 18, height: 18, minWidth: 18, padding: 0 }}
                      />
                    </div>
                  )
                })
              )}
            </div>

            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '4px 6px' }}>
                <span style={{ fontSize: 11, color: token.colorTextTertiary }}>{t('workbench.hostFiles.sectionTags')}</span>
                <Tooltip title={t('workbench.hostFiles.addTag')}>
                  <Button
                    type="text"
                    size="small"
                    icon={<PlusOutlined style={{ fontSize: 11 }} />}
                    onClick={() => {
                      setCreatingTag((prev) => !prev)
                      setNewTagName('')
                    }}
                    data-testid="host-fs-tag-add"
                    style={{ width: 20, height: 20, minWidth: 20 }}
                  />
                </Tooltip>
              </div>
              {creatingTag && (
                <div style={{ display: 'flex', gap: 4, padding: '2px 4px 6px' }}>
                  <Input
                    size="small"
                    autoFocus
                    value={newTagName}
                    onChange={(event) => setNewTagName(event.target.value)}
                    onPressEnter={submitNewTag}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') {
                        setCreatingTag(false)
                        setNewTagName('')
                      }
                    }}
                    placeholder={t('workbench.hostFiles.tagNamePlaceholder')}
                    maxLength={24}
                    data-testid="host-fs-tag-name-input"
                  />
                  <Button size="small" type="primary" disabled={!newTagName.trim()} onClick={submitNewTag} data-testid="host-fs-tag-create">
                    {t('workbench.hostFiles.add')}
                  </Button>
                </div>
              )}
              {prefs.tags.length === 0 ? (
                !creatingTag && (
                  <div style={{ fontSize: 11, color: token.colorTextTertiary, padding: '2px 6px', lineHeight: 1.5 }}>
                    {t('workbench.hostFiles.tagEmpty')}
                  </div>
                )
              ) : (
                prefs.tags.map((tag) => {
                  const active = activeTagId === tag.id
                  const isEditing = editingTagId === tag.id
                  return (
                    <div
                      key={tag.id}
                      data-testid="host-fs-tag-item"
                      data-name={tag.name}
                      onClick={() => {
                        if (isEditing) return
                        setActiveTagId(tag.id)
                        setFilterText('')
                      }}
                      style={sidebarItemStyle(active)}
                      {...hoverRow(active)}
                    >
                      <span style={{ width: 8, height: 8, borderRadius: '50%', background: tag.color, flexShrink: 0 }} />
                      {isEditing ? (
                        <Input
                          size="small"
                          autoFocus
                          value={editingTagName}
                          maxLength={24}
                          onChange={(event) => setEditingTagName(event.target.value)}
                          onClick={(event) => event.stopPropagation()}
                          onPressEnter={commitTagRename}
                          onBlur={commitTagRename}
                          onKeyDown={(event) => {
                            if (event.key === 'Escape') {
                              setEditingTagId(null)
                              setEditingTagName('')
                            }
                          }}
                          data-testid="host-fs-tag-rename-input"
                        />
                      ) : (
                        <>
                          <span style={{ ...ELLIPSIS, flex: 1 }}>{tag.name}</span>
                          <span style={{ fontSize: 11, color: token.colorTextTertiary, flexShrink: 0 }}>
                            {tagCounts[tag.id] || 0}
                          </span>
                          <Button
                            type="text"
                            size="small"
                            icon={<EditOutlined style={{ fontSize: 11 }} />}
                            title={t('workbench.hostFiles.renameTag')}
                            onClick={(event) => {
                              event.stopPropagation()
                              setEditingTagId(tag.id)
                              setEditingTagName(tag.name)
                            }}
                            style={{ width: 18, height: 18, minWidth: 18, padding: 0 }}
                          />
                          <Button
                            type="text"
                            size="small"
                            icon={<DeleteOutlined style={{ fontSize: 11 }} />}
                            title={t('workbench.hostFiles.deleteTag')}
                            data-testid="host-fs-tag-delete"
                            onClick={(event) => {
                              event.stopPropagation()
                              handleDeleteTag(tag.id)
                            }}
                            style={{ width: 18, height: 18, minWidth: 18, padding: 0 }}
                          />
                        </>
                      )}
                    </div>
                  )
                })
              )}
            </div>
          </aside>

          <section style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
            <div
              style={{
                padding: '10px 12px 8px',
                borderBottom: `1px solid ${token.colorBorderSecondary}`,
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div className="wa-hostfs-toolbar" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <Tooltip title={t('workbench.hostFiles.back')}>
                  <Button
                    size="small"
                    icon={<ArrowLeftOutlined />}
                    disabled={!canBack || loading}
                    onClick={goBack}
                    data-testid="host-fs-back"
                  />
                </Tooltip>
                <Tooltip title={t('workbench.hostFiles.forward')}>
                  <Button
                    size="small"
                    icon={<ArrowRightOutlined />}
                    disabled={!canForward || loading}
                    onClick={goForward}
                    data-testid="host-fs-forward"
                  />
                </Tooltip>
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
                  onChange={(event) => {
                    setPathInput(event.target.value)
                    // 用户手动输入地址时作废在途的自动加载，避免初始目录结果覆盖输入
                    loadSeqRef.current += 1
                    setLoading(false)
                  }}
                  onPressEnter={(event) => void loadDir(event.currentTarget.value)}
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
                    data-testid="host-fs-refresh"
                  />
                </Tooltip>
                <Tooltip title={pinnedCurrent ? t('workbench.hostFiles.unpinCurrent') : t('workbench.hostFiles.pinCurrent')}>
                  <Button
                    size="small"
                    icon={pinnedCurrent
                      ? <StarFilled style={{ color: token.colorWarning }} />
                      : <StarOutlined />}
                    disabled={!currentPath || loading}
                    onClick={togglePinCurrent}
                    data-testid="host-fs-pin"
                  />
                </Tooltip>
                <Tooltip title={t('workbench.hostFiles.downloadDir')}>
                  <Button
                    size="small"
                    icon={<DownloadOutlined />}
                    loading={downloading}
                    disabled={!currentPath || loading}
                    onClick={() => void handleDownload([{
                      path: currentPath,
                      name: basenameOf(currentPath) || currentPath,
                      isDirectory: true,
                    }])}
                    data-testid="host-fs-download-dir"
                  />
                </Tooltip>
              </div>

              <div className="wa-hostfs-subbar" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                {activeTag ? (
                  <div
                    style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 6 }}
                    data-testid="host-fs-tag-view-header"
                  >
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: activeTag.color, flexShrink: 0 }} />
                    <span style={{ ...ELLIPSIS, fontSize: 13, fontWeight: 500 }}>{activeTag.name}</span>
                    <span style={{ fontSize: 12, color: token.colorTextTertiary, flexShrink: 0 }}>({taggedItems.length})</span>
                  </div>
                ) : (
                  <div
                    style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 2, overflow: 'hidden', whiteSpace: 'nowrap' }}
                    data-testid="host-fs-breadcrumb"
                  >
                    {crumbs.map((crumb, index) => (
                      <React.Fragment key={crumb.path}>
                        {index > 0 && <span style={{ color: token.colorTextQuaternary, fontSize: 12 }}>/</span>}
                        <button
                          type="button"
                          data-testid="host-fs-crumb"
                          title={crumb.path}
                          onClick={() => {
                            if (!sameHostFsPath(crumb.path, currentPath)) void loadDir(crumb.path)
                          }}
                          style={{
                            border: 'none',
                            background: 'transparent',
                            padding: '2px 4px',
                            borderRadius: 4,
                            cursor: 'pointer',
                            fontFamily: 'inherit',
                            fontSize: 12,
                            maxWidth: 160,
                            ...ELLIPSIS,
                            color: index === crumbs.length - 1 ? token.colorText : token.colorTextSecondary,
                          }}
                        >
                          {crumb.label}
                        </button>
                      </React.Fragment>
                    ))}
                  </div>
                )}
                <Input
                  size="small"
                  allowClear
                  prefix={<SearchOutlined style={{ fontSize: 12, color: token.colorTextTertiary }} />}
                  value={filterText}
                  onChange={(event) => setFilterText(event.target.value)}
                  placeholder={t('workbench.hostFiles.filterPlaceholder')}
                  style={{ width: 170, flexShrink: 0 }}
                  data-testid="host-fs-filter"
                />
              </div>
            </div>

            {errorText && (
              <div style={{ padding: '6px 12px' }}>
                <Text type="danger" style={{ fontSize: 12 }} data-testid="host-fs-error">{errorText}</Text>
              </div>
            )}

            {!activeTag && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '5px 12px',
                  fontSize: 11,
                  color: token.colorTextTertiary,
                  borderBottom: `1px solid ${token.colorBorderSecondary}`,
                  background: token.colorFillQuaternary,
                }}
              >
                {mode === 'files' && (
                  <Checkbox
                    checked={allSelected}
                    indeterminate={!allSelected && someSelected}
                    disabled={selectableFiles.length === 0}
                    onChange={toggleSelectAll}
                    data-testid="host-fs-select-all"
                  />
                )}
                <span style={{ width: 16, flexShrink: 0 }} />
                <button type="button" style={{ ...columnHeaderStyle, flex: 1, textAlign: 'left' }} onClick={() => handleSort('name')} data-testid="host-fs-sort-name">
                  {sortLabel(t('workbench.hostFiles.colName'), 'name')}
                </button>
                <button type="button" className="wa-hostfs-col-size" style={{ ...columnHeaderStyle, width: 74, textAlign: 'right' }} onClick={() => handleSort('size')} data-testid="host-fs-sort-size">
                  {sortLabel(t('workbench.hostFiles.colSize'), 'size')}
                </button>
                <button type="button" className="wa-hostfs-col-mtime" style={{ ...columnHeaderStyle, width: 138, textAlign: 'right' }} onClick={() => handleSort('mtime')} data-testid="host-fs-sort-mtime">
                  {sortLabel(t('workbench.hostFiles.colMtime'), 'mtime')}
                </button>
                <span style={{ width: 84, flexShrink: 0 }} />
              </div>
            )}

            <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', position: 'relative' }}>
              {loading ? (
                <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <Spin />
                </div>
              ) : activeTag ? (
                taggedItems.length === 0 ? (
                  <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t('workbench.hostFiles.taggedEmpty')} />
                  </div>
                ) : (
                  taggedItems.map(renderTaggedRow)
                )
              ) : visibleEntries.length === 0 ? (
                <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <Empty
                    image={Empty.PRESENTED_IMAGE_SIMPLE}
                    description={entries.length > 0 && filterText.trim()
                      ? t('workbench.hostFiles.filterEmpty')
                      : t('workbench.hostFiles.empty')}
                  />
                </div>
              ) : (
                visibleEntries.map(renderEntryRow)
              )}
            </div>

            {truncated && (
              <div style={{ padding: '4px 12px', borderTop: `1px solid ${token.colorBorderSecondary}` }}>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  {t('workbench.hostFiles.truncated', { count: entries.length })}
                </Text>
              </div>
            )}
          </section>
        </div>
      </Modal>

      <Modal
        open={!!preview}
        title={preview?.name}
        width={920}
        onCancel={() => setPreview(null)}
        destroyOnHidden
        rootClassName="wa-hostfs-modal wa-hostfs-preview-modal"
        footer={(
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <Button
              icon={<DownloadOutlined />}
              loading={downloading}
              disabled={!preview}
              onClick={() => {
                if (preview) void handleDownload([{ path: preview.path, name: preview.name }])
              }}
              data-testid="host-fs-preview-download"
            >
              {t('workbench.hostFiles.download')}
            </Button>
            <Button type="primary" onClick={() => setPreview(null)}>
              {t('workbench.hostFiles.close')}
            </Button>
          </div>
        )}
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
