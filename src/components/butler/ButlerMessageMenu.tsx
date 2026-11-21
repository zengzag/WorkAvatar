import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { CopyOutlined, DeleteOutlined, MessageOutlined, UnorderedListOutlined } from '@ant-design/icons'

export interface ButlerMessageMenuState {
  x: number
  y: number
  canHandle: boolean
}

interface ButlerMessageMenuProps {
  menu: ButlerMessageMenuState
  onQuote: () => void
  onHandle: () => void
  onCopy: () => void
  onDelete: () => void
  onClose: () => void
}

/** 消息右键菜单：引用 / 在对话中处理 / 复制 / 删除 */
const ButlerMessageMenu: React.FC<ButlerMessageMenuProps> = ({ menu, onQuote, onHandle, onCopy, onDelete, onClose }) => {
  const { t } = useTranslation()

  useEffect(() => {
    const onDown = () => onClose()
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  return (
    <div
      className="butler-msg-menu"
      style={{ left: menu.x, top: menu.y }}
      data-testid="butler-msg-menu"
      onMouseDown={(event) => event.stopPropagation()}
    >
      <button type="button" onClick={onQuote} data-testid="butler-msg-quote">
        <MessageOutlined />
        {t('butler.menu.quote')}
      </button>
      {menu.canHandle && (
        <button type="button" onClick={onHandle} data-testid="butler-msg-handle">
          <UnorderedListOutlined />
          {t('butler.menu.handle')}
        </button>
      )}
      <button type="button" onClick={onCopy} data-testid="butler-msg-copy">
        <CopyOutlined />
        {t('butler.menu.copy')}
      </button>
      <button type="button" className="is-danger" onClick={onDelete} data-testid="butler-msg-delete">
        <DeleteOutlined />
        {t('butler.menu.delete')}
      </button>
    </div>
  )
}

export default ButlerMessageMenu
