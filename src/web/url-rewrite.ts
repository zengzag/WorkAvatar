import { isCustomResourceUrl, toBrowserResourceUrl } from '../../electron/shared/remote/web-resource-url'

const URL_ATTRS = ['src', 'href', 'poster'] as const
const CUSTOM_URL_RE = /url\((['"]?)((?:app-file|wa-attachment|plugin):\/\/[^)'"]+)\1\)/g

function rewriteElement(el: Element): void {
  for (const attr of URL_ATTRS) {
    const val = el.getAttribute(attr)
    if (val && isCustomResourceUrl(val)) {
      el.setAttribute(attr, toBrowserResourceUrl(val))
    }
  }
  const style = el.getAttribute('style')
  if (style && style.includes('://') && /(?:app-file|wa-attachment|plugin):/.test(style)) {
    const next = style.replace(CUSTOM_URL_RE, (_m, _q: string, raw: string) => `url("${toBrowserResourceUrl(raw)}")`)
    if (next !== style) el.setAttribute('style', next)
  }
}

function scan(root: ParentNode): void {
  if (root instanceof Element) rewriteElement(root)
  root.querySelectorAll?.('*').forEach((el) => rewriteElement(el))
}

/**
 * 浏览器模式下把 DOM / fetch 中的自定义协议地址（app-file:// / wa-attachment:// / plugin://）
 * 重写为宿主 HTTPS 端点，插件等未改造代码生成的资源地址也可正常显示。
 */
export function installResourceUrlRewrite(): void {
  if ((window as any).__waUrlRewriteInstalled) return
  ;(window as any).__waUrlRewriteInstalled = true

  const origFetch = window.fetch.bind(window)
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof input === 'string' && isCustomResourceUrl(input)) {
      return origFetch(toBrowserResourceUrl(input), init)
    }
    if (input instanceof URL && isCustomResourceUrl(input.href)) {
      return origFetch(toBrowserResourceUrl(input.href), init)
    }
    return origFetch(input as any, init)
  }) as typeof window.fetch

  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === 'attributes' && m.target instanceof Element) {
        rewriteElement(m.target)
      } else if (m.type === 'childList') {
        m.addedNodes.forEach((node) => {
          if (node instanceof Element) scan(node)
        })
      }
    }
  })
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['src', 'href', 'poster', 'style'],
  })

  const initialScan = () => scan(document.documentElement)
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initialScan, { once: true })
  } else {
    initialScan()
  }
}
