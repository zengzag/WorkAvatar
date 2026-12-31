import { describe, it, expect } from 'vitest'
import { toBrowserResourceUrl, isCustomResourceUrl } from '../../../electron/shared/remote/web-resource-url'

describe('web-resource-url / toBrowserResourceUrl', () => {
  it('wa-attachment 转为附件 HTTPS 端点', () => {
    expect(toBrowserResourceUrl('wa-attachment://local/' + 'a'.repeat(64) + '.png')).toBe(
      '/api/blob/attachment/' + 'a'.repeat(64) + '.png',
    )
  })

  it('app-file 两种写法都转为文件端点', () => {
    expect(toBrowserResourceUrl('app-file:///C:/Users/a.png')).toBe(
      '/api/blob/file?path=' + encodeURIComponent('C:/Users/a.png'),
    )
    expect(toBrowserResourceUrl('app-file://local/C:/notes/a.png')).toBe(
      '/api/blob/file?path=' + encodeURIComponent('C:/notes/a.png'),
    )
  })

  it('plugin 资源转为同源插件端点', () => {
    expect(toBrowserResourceUrl('plugin://notes/renderer/index.js?v=1')).toBe(
      '/api/plugin/notes/renderer/index.js?v=1',
    )
  })

  it('普通 URL 原样返回', () => {
    expect(toBrowserResourceUrl('https://example.com/a.png')).toBe('https://example.com/a.png')
    expect(toBrowserResourceUrl('data:image/png;base64,xx')).toBe('data:image/png;base64,xx')
    expect(toBrowserResourceUrl('')).toBe('')
  })

  it('isCustomResourceUrl 只识别三类自定义协议', () => {
    expect(isCustomResourceUrl('app-file:///C:/a')).toBe(true)
    expect(isCustomResourceUrl('wa-attachment://local/x.png')).toBe(true)
    expect(isCustomResourceUrl('plugin://notes/a.js')).toBe(true)
    expect(isCustomResourceUrl('https://example.com')).toBe(false)
  })
})
