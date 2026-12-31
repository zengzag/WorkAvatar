import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

interface MacTrafficLightsProps {
  onClose: () => void
  onMinimize: () => void
  onZoom: () => void
  isMaximized?: boolean
}

/**
 * macOS 风格窗口控制（红/黄/绿交通灯）：
 * - 固定在标题栏左侧，按系统顺序 关闭(红) / 最小化(黄) / 缩放(绿) 排列
 * - 悬停整组才显示图标，窗口失焦时变灰（悬停时恢复彩色并显示图标）
 */
const MacTrafficLights: React.FC<MacTrafficLightsProps> = ({ onClose, onMinimize, onZoom, isMaximized }) => {
  const { t } = useTranslation()
  const [focused, setFocused] = useState(() => (typeof document === 'undefined' ? true : document.hasFocus()))

  useEffect(() => {
    const onFocus = () => setFocused(true)
    const onBlur = () => setFocused(false)
    window.addEventListener('focus', onFocus)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('blur', onBlur)
    }
  }, [])

  return (
    <div
      className={`wa-traffic-lights${focused ? '' : ' is-inactive'}`}
      data-testid="mac-traffic-lights"
      style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        className="wa-traffic-btn wa-traffic-close"
        aria-label={t('common.close')}
        onClick={onClose}
      >
        <span className="wa-traffic-dot">
          <svg className="wa-traffic-glyph wa-traffic-glyph-stroke" viewBox="0 0 8 8" aria-hidden="true">
            <path d="M2.3 2.3 L5.7 5.7 M5.7 2.3 L2.3 5.7" />
          </svg>
        </span>
      </button>
      <button
        type="button"
        className="wa-traffic-btn wa-traffic-minimize"
        aria-label={t('common.minimize')}
        onClick={onMinimize}
      >
        <span className="wa-traffic-dot">
          <svg className="wa-traffic-glyph wa-traffic-glyph-stroke" viewBox="0 0 8 8" aria-hidden="true">
            <path d="M1.7 4 H6.3" />
          </svg>
        </span>
      </button>
      <button
        type="button"
        className="wa-traffic-btn wa-traffic-zoom"
        aria-label={isMaximized ? t('common.restore') : t('common.maximize')}
        onClick={onZoom}
      >
        <span className="wa-traffic-dot">
          {isMaximized ? (
            <svg className="wa-traffic-glyph wa-traffic-glyph-fill" viewBox="0 0 8 8" aria-hidden="true">
              <path d="M1.2 1.2 H3.6 L1.2 3.6 Z M6.8 6.8 H4.4 L6.8 4.4 Z" />
            </svg>
          ) : (
            <svg className="wa-traffic-glyph wa-traffic-glyph-fill" viewBox="0 0 8 8" aria-hidden="true">
              <path d="M6.8 1.2 V3.6 L4.4 1.2 Z M1.2 6.8 V4.4 L3.6 6.8 Z" />
            </svg>
          )}
        </span>
      </button>
    </div>
  )
}

export default MacTrafficLights
