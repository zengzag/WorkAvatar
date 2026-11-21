import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Tooltip, theme } from 'antd'
import { useTranslation } from 'react-i18next'
import { CloseOutlined, MessageOutlined, SendOutlined } from '@ant-design/icons'
import type { ButlerQuote } from '../../../electron/shared/channels/butler'

interface ButlerComposerProps {
  quote: ButlerQuote | null
  onClearQuote: () => void
  onSend: (text: string) => void
  sending: boolean
  inputRef?: React.RefObject<HTMLTextAreaElement | null>
}

/** 管家输入区：始终可用，不因任何回复而阻塞；支持引用条。 */
const ButlerComposer: React.FC<ButlerComposerProps> = ({ quote, onClearQuote, onSend, sending, inputRef }) => {
  const { t } = useTranslation()
  const { token } = theme.useToken()
  const [text, setText] = useState('')
  const localRef = useRef<HTMLTextAreaElement>(null)
  const ref = inputRef || localRef

  const autoresize = useCallback(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`
  }, [ref])

  useEffect(() => { autoresize() }, [text, autoresize])

  useEffect(() => {
    if (quote) ref.current?.focus()
  }, [quote, ref])

  const submit = () => {
    const content = text.trim()
    if (!content) return
    onSend(content)
    setText('')
    requestAnimationFrame(() => {
      autoresize()
      ref.current?.focus()
    })
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      submit()
    }
  }

  const authorLabel = quote
    ? quote.author === 'user'
      ? t('butler.quote.authorUser')
      : quote.author === 'job'
        ? t('butler.quote.authorJob')
        : t('butler.quote.authorButler')
    : ''

  return (
    <div className="butler-composer-dock">
      <div className="butler-composer">
        {quote && (
          <div className="butler-quote-bar" data-testid="butler-quote-bar">
            <MessageOutlined className="butler-quote-icon" />
            <span className="butler-quote-author">{authorLabel}</span>
            <span className="butler-quote-excerpt">{quote.excerpt}</span>
            <button
              type="button"
              className="butler-quote-close"
              aria-label={t('butler.quote.remove')}
              onClick={onClearQuote}
            >
              <CloseOutlined />
            </button>
          </div>
        )}
        <div className="butler-composer-row">
          <textarea
            ref={ref}
            className="butler-composer-input"
            data-testid="butler-composer-input"
            value={text}
            placeholder={t('butler.composer.placeholder')}
            rows={1}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={handleKeyDown}
          />
          <Tooltip title={t('butler.composer.send')}>
            <Button
              type="primary"
              shape="circle"
              icon={<SendOutlined />}
              data-testid="butler-composer-send"
              disabled={!text.trim()}
              loading={sending}
              onClick={submit}
            />
          </Tooltip>
        </div>
      </div>
      <div className="butler-composer-hint" style={{ color: token.colorTextQuaternary }}>
        {t('butler.composer.hint')}
      </div>
    </div>
  )
}

export default ButlerComposer
