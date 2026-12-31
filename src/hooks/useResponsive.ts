import { useEffect, useState } from 'react'

/** 手机等窄屏布局断点，与 responsive.css 中的媒体查询保持一致 */
export const MOBILE_MEDIA_QUERY = '(max-width: 768px)'
/** 触屏设备（无悬停且主指针为粗指针，避免带鼠标的触屏笔记本被误判） */
export const TOUCH_MEDIA_QUERY = '(hover: none) and (pointer: coarse)'

function matchesQuery(query: string): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia(query).matches
}

/** 非 hook 场景读取当前是否窄屏（用于状态初始值） */
export function isMobileViewport(): boolean {
  return matchesQuery(MOBILE_MEDIA_QUERY)
}

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => matchesQuery(query))

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mql = window.matchMedia(query)
    const onChange = () => setMatches(mql.matches)
    onChange()
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange)
      return () => mql.removeEventListener('change', onChange)
    }
    mql.addListener(onChange)
    return () => mql.removeListener(onChange)
  }, [query])

  return matches
}

export function useIsMobile(): boolean {
  return useMediaQuery(MOBILE_MEDIA_QUERY)
}

export function useIsTouch(): boolean {
  return useMediaQuery(TOUCH_MEDIA_QUERY)
}
