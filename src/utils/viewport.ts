/**
 * 移动浏览器视口同步：
 * - 写入 --wa-vv-height 为 visualViewport 高度，解决 iOS 软键盘弹出后 100vh 不收缩、
 *   输入区被键盘遮挡的问题（Android 同时配合 viewport interactive-widget=resizes-content）。
 * - iOS 软键盘弹起时布局视口高度不变、仅 visualViewport 大幅收缩，此时标记 wa-keyboard-open，
 *   窄屏下临时收起底部导航给输入区腾出空间。仅在键盘真正弹起时切换，避免输入框聚焦瞬间
 *   触发重排导致点击落空。
 */
export function installViewportHeightSync(): () => void {
  if (typeof window === 'undefined') return () => {}
  const root = document.documentElement

  const applyViewport = () => {
    const vv = window.visualViewport
    const height = vv ? vv.height : window.innerHeight
    if (Number.isFinite(height) && height > 0) {
      root.style.setProperty('--wa-vv-height', `${Math.round(height)}px`)
    }
    const keyboardOpen = !!vv && window.innerHeight - vv.height > 150
    root.classList.toggle('wa-keyboard-open', keyboardOpen)
  }

  applyViewport()

  const vv = window.visualViewport
  if (vv) {
    vv.addEventListener('resize', applyViewport)
    vv.addEventListener('scroll', applyViewport)
  }
  window.addEventListener('resize', applyViewport)
  window.addEventListener('orientationchange', applyViewport)

  return () => {
    if (vv) {
      vv.removeEventListener('resize', applyViewport)
      vv.removeEventListener('scroll', applyViewport)
    }
    window.removeEventListener('resize', applyViewport)
    window.removeEventListener('orientationchange', applyViewport)
    root.classList.remove('wa-keyboard-open')
  }
}
