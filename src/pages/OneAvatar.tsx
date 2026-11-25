import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { App, Button, Dropdown, Spin, Tooltip, theme } from 'antd'
import type { MenuProps } from 'antd'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import {
  AppstoreOutlined,
  ArrowDownOutlined,
  EllipsisOutlined,
  MoonOutlined,
  SettingOutlined,
  SunOutlined,
  TranslationOutlined,
  UnorderedListOutlined,
  UserAddOutlined,
  FileTextOutlined,
  CalendarOutlined,
  SafetyCertificateOutlined,
} from '@ant-design/icons'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import { markdownComponents } from '../components/workbench/markdown-components'
import { useButlerThread } from '../hooks/useButlerThread'
import ButlerJobCard from '../components/butler/ButlerJobCard'
import ButlerDeliveryCard from '../components/butler/ButlerDeliveryCard'
import ButlerComposer from '../components/butler/ButlerComposer'
import ButlerJobDrawer from '../components/butler/ButlerJobDrawer'
import ButlerMessageMenu, { type ButlerMessageMenuState } from '../components/butler/ButlerMessageMenu'
import { useWorkspaceModeStore } from '../stores/workspace-mode.store'
import { useAppearanceStore, getEffectiveTheme } from '../stores/appearance.store'
import { useButlerPreferencesStore } from '../components/butler/butler-preferences.store'
import { requestPendingTaskJump } from '../utils/pending-task-jump'
import type {
  ButlerBoardTask,
  ButlerMessage,
  ButlerQuote,
  ButlerTurn,
} from '../../electron/shared/channels/butler'
import i18n from '../i18n'
import '../components/butler/butler.css'

const SUGGESTIONS = [
  { key: 'weekly', icon: <FileTextOutlined /> },
  { key: 'contract', icon: <SafetyCertificateOutlined /> },
  { key: 'todo', icon: <CalendarOutlined /> },
  { key: 'employee', icon: <UserAddOutlined /> },
]

/** 轮次颜色：同一轮的用户消息、回复、任务卡共享一个色相，形成群聊式归属 */
function turnColor(turnId: string): string {
  let hash = 0
  for (let i = 0; i < turnId.length; i++) hash = (hash * 31 + turnId.charCodeAt(i)) >>> 0
  const hue = hash % 360
  return `hsl(${hue} 58% 52%)`
}

function isTerminalTurn(state?: string): boolean {
  return state === 'settled' || state === 'cancelled' || state === 'failed'
}

const OneAvatarPage: React.FC = () => {
  const { t } = useTranslation()
  const { message: toast, modal } = App.useApp()
  const { token } = theme.useToken()
  const navigate = useNavigate()
  const setWorkspaceMode = useWorkspaceModeStore((s) => s.setMode)
  const lastProPath = useWorkspaceModeStore((s) => s.lastProPath)
  const themeMode = useAppearanceStore((s) => s.themeMode)
  const setThemeMode = useAppearanceStore((s) => s.setThemeMode)
  const avatar = useButlerPreferencesStore((s) => s.avatar)
  const initializePreferences = useButlerPreferencesStore((s) => s.initialize)

  const thread = useButlerThread()

  const [quote, setQuote] = useState<ButlerQuote | null>(null)
  const [menu, setMenu] = useState<(ButlerMessageMenuState & { message: ButlerMessage }) | null>(null)
  const [jobDrawerOpen, setJobDrawerOpen] = useState(false)
  const [activeJobId, setActiveJobId] = useState<string | null>(null)
  const [tasks, setTasks] = useState<ButlerBoardTask[]>([])
  const [loadingTasks, setLoadingTasks] = useState(false)
  const [highlightId, setHighlightId] = useState<string | null>(null)
  const [hasNewContent, setHasNewContent] = useState(false)
  const nearBottomRef = useRef(true)

  const scrollRef = useRef<HTMLDivElement>(null)
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => { void initializePreferences() }, [initializePreferences])

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' })
    nearBottomRef.current = true
    setHasNewContent(false)
  }, [])

  const handleScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 96
    nearBottomRef.current = near
    if (near) setHasNewContent(false)
  }, [])

  // 首屏与流式内容：贴近底部时自动跟随，上滚阅读时不抢位置
  useEffect(() => {
    if (thread.loading) return
    if (nearBottomRef.current) {
      const el = scrollRef.current
      if (el) el.scrollTop = el.scrollHeight
    } else {
      setHasNewContent(true)
    }
  }, [thread.messages, thread.loading])

  const scrollToMessage = useCallback((messageId: string) => {
    const el = scrollRef.current?.querySelector<HTMLElement>(`[data-message-id="${messageId}"]`)
    if (!el) return
    el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    setHighlightId(messageId)
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current)
    highlightTimerRef.current = setTimeout(() => setHighlightId(null), 1800)
  }, [])

  const quoteMessage = useCallback((message: ButlerMessage) => {
    const job = message.jobId ? thread.jobs[message.jobId] : undefined
    const next: ButlerQuote = {
      messageId: message.id,
      kind: message.kind,
      turnId: message.turnId,
      jobId: message.jobId,
      excerpt: job ? `${job.title}（${t(`butler.jobs.status.${job.status}`, { defaultValue: job.status })}）` : message.content.slice(0, 140),
      author: message.role === 'user' ? 'user' : (message.jobId ? 'job' : 'butler'),
    }
    setQuote(next)
    setMenu(null)
    setJobDrawerOpen(false)
    requestAnimationFrame(() => composerRef.current?.focus())
  }, [thread.jobs, t])

  const deleteMessage = useCallback((message: ButlerMessage) => {
    setMenu(null)
    const isUser = message.role === 'user'
    modal.confirm({
      title: t('butler.delete.title'),
      content: isUser ? t('butler.delete.turnContent') : t('butler.delete.content'),
      okText: t('common.delete'),
      okButtonProps: { danger: true },
      cancelText: t('common.cancel'),
      onOk: async () => {
        const ok = await thread.deleteMessage(message.id)
        if (!ok) throw new Error(t('butler.delete.failed'))
      },
    })
  }, [modal, thread, t])

  const send = useCallback(async (text: string) => {
    const ok = await thread.send(text, quote || undefined)
    if (ok) setQuote(null)
  }, [thread, quote])

  const refreshTasks = useCallback(async () => {
    try {
      const list = await window.electronAPI.butler.listTasks()
      setTasks(Array.isArray(list) ? list : [])
    } catch { /* ignore */ }
  }, [])

  const openBoard = useCallback((jobId: string | null = null) => {
    setActiveJobId(jobId)
    setJobDrawerOpen(true)
  }, [])

  // 看板打开期间保持与主窗口任务同步（任务可能被主窗口删除）
  useEffect(() => {
    if (!jobDrawerOpen) return
    let alive = true
    const load = async () => {
      try {
        const list = await window.electronAPI.butler.listTasks()
        if (alive) setTasks(Array.isArray(list) ? list : [])
      } catch { /* ignore */ }
    }
    setLoadingTasks(true)
    void load().finally(() => { if (alive) setLoadingTasks(false) })
    const timer = setInterval(() => { void load() }, 3000)
    return () => { alive = false; clearInterval(timer) }
  }, [jobDrawerOpen])

  const jumpToTask = useCallback((task: ButlerBoardTask) => {
    setJobDrawerOpen(false)
    setActiveJobId(null)
    setWorkspaceMode('pro')
    navigate('/tasks')
    requestPendingTaskJump(task.employeeId, task.conversationId)
  }, [navigate, setWorkspaceMode])

  const stopJob = useCallback(async (jobId: string) => {
    await thread.cancelJob(jobId)
    await refreshTasks()
  }, [thread, refreshTasks])

  const stopTask = useCallback(async (task: ButlerBoardTask) => {
    await thread.cancelTask(task.jobId, task.runId)
    await refreshTasks()
  }, [thread, refreshTasks])

  const greeting = useMemo(() => {
    const hour = new Date().getHours()
    if (hour < 5 || hour >= 18) return t('butler.greetingEvening')
    if (hour < 12) return t('butler.greetingMorning')
    return t('butler.greetingAfternoon')
  }, [t])

  const moreItems: MenuProps['items'] = [
    {
      key: 'settings',
      icon: <SettingOutlined />,
      label: t('butler.more.settings'),
      onClick: () => { setWorkspaceMode('pro'); navigate('/settings') },
    },
    {
      key: 'theme',
      icon: getEffectiveTheme(themeMode) === 'dark' ? <SunOutlined /> : <MoonOutlined />,
      label: t('butler.more.theme'),
      onClick: () => setThemeMode(getEffectiveTheme(themeMode) === 'dark' ? 'light' : 'dark'),
    },
    {
      key: 'language',
      icon: <TranslationOutlined />,
      label: t('butler.more.language'),
      onClick: () => useAppearanceStore.getState().setLocale(i18n.language.startsWith('zh') ? 'en-US' : 'zh-CN'),
    },
    { type: 'divider' },
    {
      key: 'pro',
      icon: <AppstoreOutlined />,
      label: t('butler.more.pro'),
      onClick: () => { setWorkspaceMode('pro'); navigate(lastProPath || '/tasks') },
    },
  ]

  const renderTurnStatus = (message: ButlerMessage) => {
    const turn: ButlerTurn | undefined = thread.turns[message.turnId]
    if (!turn || isTerminalTurn(turn.state)) return null
    if (turn.state === 'monitoring') {
      return (
        <div className="butler-turn-status" data-testid="butler-turn-status">
          <span className="butler-turn-dot" />
          {t('butler.turn.monitoring')}
        </div>
      )
    }
    if (turn.state === 'replying') {
      const hasAnswer = thread.messages.some(item => item.turnId === turn.id && item.kind === 'answer')
      if (hasAnswer) return null
    }
    return (
      <div className="butler-turn-status" data-testid="butler-turn-status">
        <span className="butler-turn-dot" />
        {t(`butler.turn.${turn.state}`, { defaultValue: turn.state })}
      </div>
    )
  }

  const renderContent = (message: ButlerMessage) => {
    if (message.kind === 'job_card') {
      return (
        <ButlerJobCard
          message={message}
          job={message.jobId ? thread.jobs[message.jobId] : undefined}
          onQuote={quoteMessage}
          onStop={(jobId) => { void stopJob(jobId) }}
          onOpenDetail={(jobId) => openBoard(jobId)}
        />
      )
    }
    if (message.kind === 'delivery') {
      return (
        <div className="butler-delivery">
          <div className="markdown-content butler-markdown">
            <ReactMarkdown remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeKatex]} components={markdownComponents}>
              {message.content}
            </ReactMarkdown>
          </div>
          <ButlerDeliveryCard message={message} onQuote={quoteMessage} />
        </div>
      )
    }
    if (message.kind === 'system') {
      return <div className="butler-system-line">{message.content}</div>
    }
    if (message.kind === 'error') {
      return <div className="butler-error-line" style={{ color: token.colorError }}>{message.content}</div>
    }
    return (
      <div className="markdown-content butler-markdown">
        <ReactMarkdown remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeKatex]} components={markdownComponents}>
          {message.content}
        </ReactMarkdown>
      </div>
    )
  }

  const renderMessage = (message: ButlerMessage) => {
    const turn = thread.turns[message.turnId]
    const color = turnColor(message.turnId || message.id)
    const isUser = message.role === 'user'
    const streaming = !isUser && !isTerminalTurn(turn?.state) && turn?.state === 'replying'
    const canHandle = !!message.jobId

    return (
      <div key={message.id} className="butler-msg-block">
        <div
          className={`butler-msg-row is-${isUser ? 'user' : 'butler'}${highlightId === message.id ? ' is-highlight' : ''}`}
          data-message-id={message.id}
          data-testid={isUser ? 'butler-user-message' : 'butler-assistant-message'}
          style={{ ['--butler-turn-color' as any]: color }}
          onContextMenu={(event) => {
            event.preventDefault()
            setMenu({ x: event.clientX, y: event.clientY, canHandle, message })
          }}
        >
          {isUser ? (
            <div className="butler-user-bubble">
              {message.quote && (
                <button
                  type="button"
                  className="butler-inline-quote"
                  onClick={() => scrollToMessage(message.quote!.messageId)}
                >
                  <span className="butler-inline-quote-author">
                    {message.quote.author === 'user'
                      ? t('butler.quote.authorUser')
                      : message.quote.author === 'job'
                        ? t('butler.quote.authorJob')
                        : t('butler.quote.authorButler')}
                  </span>
                  <span className="butler-inline-quote-text">{message.quote.excerpt}</span>
                </button>
              )}
              <div className="butler-user-text">{message.content}</div>
            </div>
          ) : (
            <div className="butler-assistant-lane">
              {renderContent(message)}
              {streaming && <span className="butler-caret" />}
            </div>
          )}
        </div>
        {isUser && renderTurnStatus(message)}
      </div>
    )
  }

  return (
    <div className="butler-page" data-testid="oneavatar-page">
      <header className="butler-header" data-testid="butler-header">
        <div className="butler-header-id">
          <span
            className="butler-avatar"
            style={avatar.color ? ({ ['--butler-avatar-color']: avatar.color } as React.CSSProperties) : undefined}
          >
            {avatar.char || 'O'}
          </span>
          <span className="butler-header-title">OneAvatar</span>
          <span className="butler-header-state">
            <span className={`butler-live-dot${thread.runningTurnCount > 0 ? ' is-busy' : ''}`} />
            {thread.runningTurnCount > 0
              ? t('butler.status.working', { count: thread.runningTurnCount })
              : t('butler.status.online')}
          </span>
        </div>
        <div className="butler-header-actions">
          {thread.runningJobCount > 0 && (
            <button
              type="button"
              className="butler-chip is-running"
              data-testid="butler-jobs-pill"
              onClick={() => openBoard()}
            >
              <span className="butler-chip-dot" />
              {t('butler.status.jobs', { count: thread.runningJobCount })}
            </button>
          )}
          <Tooltip title={t('butler.jobs.title')}>
            <button
              type="button"
              className="butler-icon-btn"
              data-testid="butler-jobs-btn"
              aria-label={t('butler.jobs.title')}
              onClick={() => openBoard()}
            >
              <UnorderedListOutlined />
            </button>
          </Tooltip>
          <Dropdown menu={{ items: moreItems }} trigger={['click']} placement="bottomRight">
            <button
              type="button"
              className="butler-icon-btn"
              data-testid="butler-more-btn"
              aria-label={t('butler.more.title')}
            >
              <EllipsisOutlined />
            </button>
          </Dropdown>
        </div>
      </header>

      <main
        className="butler-scroll"
        ref={scrollRef}
        onScroll={handleScroll}
        data-testid="butler-message-list"
      >
        <div className="butler-inner">
          {thread.loading ? (
            <div className="butler-loading"><Spin /></div>
          ) : thread.messages.length === 0 ? (
            <div className="butler-intro" data-testid="butler-intro">
              <div className="butler-intro-mark">{avatar.char || 'O'}</div>
              <h1>{greeting}</h1>
              <p>{t('butler.greetingSub')}</p>
              <div className="butler-suggestions">
                {SUGGESTIONS.map(item => (
                  <button
                    key={item.key}
                    type="button"
                    className="butler-suggestion"
                    data-testid={`butler-suggestion-${item.key}`}
                    onClick={() => { void send(t(`butler.suggestion.${item.key}.prompt`)) }}
                  >
                    <span className="butler-suggestion-icon">{item.icon}</span>
                    <span className="butler-suggestion-title">{t(`butler.suggestion.${item.key}.title`)}</span>
                    <span className="butler-suggestion-desc">{t(`butler.suggestion.${item.key}.desc`)}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <>
              {thread.hasOlderMessages && (
                <div className="butler-load-older">
                  <Button size="small" type="text" onClick={() => { void thread.loadOlder() }}>
                    {t('butler.loadOlder')}
                  </Button>
                </div>
              )}
              {thread.messages.map(renderMessage)}
            </>
          )}
        </div>
      </main>

      {hasNewContent && (
        <button
          type="button"
          className="butler-new-content"
          onClick={() => scrollToBottom(true)}
          data-testid="butler-new-content"
        >
          <ArrowDownOutlined />
          {t('butler.newContent')}
        </button>
      )}

      <ButlerComposer
        quote={quote}
        onClearQuote={() => setQuote(null)}
        onSend={(text) => { void send(text) }}
        sending={thread.sending}
        inputRef={composerRef}
      />

      {menu && (
        <ButlerMessageMenu
          menu={menu}
          onQuote={() => quoteMessage(menu.message)}
          onHandle={() => quoteMessage(menu.message)}
          onCopy={() => {
            void navigator.clipboard.writeText(menu.message.content).catch(() => toast.error(t('butler.copyFailed')))
            setMenu(null)
          }}
          onDelete={() => deleteMessage(menu.message)}
          onClose={() => setMenu(null)}
        />
      )}

      <ButlerJobDrawer
        open={jobDrawerOpen}
        tasks={tasks}
        activeJobId={activeJobId}
        loading={loadingTasks}
        onSelectJob={(jobId) => setActiveJobId(jobId)}
        onJump={jumpToTask}
        onStop={(task) => { void stopTask(task) }}
        onClose={() => { setJobDrawerOpen(false); setActiveJobId(null) }}
      />
    </div>
  )
}

export default OneAvatarPage
