// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest'
import { getAttachmentDisplayUrls } from '../../../src/utils/attachment-display'

const HASH = 'a'.repeat(64)
const REF = `wa-attachment://local/${HASH}.png`

afterEach(() => {
  delete (window as any).electronAPI
})

describe('attachment-display / 远程图片地址', () => {
  it('浏览器模式缩略图走压缩变体，原图单独地址供预览使用', () => {
    ;(window as any).electronAPI = { remote: { isBrowser: true } }
    expect(getAttachmentDisplayUrls(REF)).toEqual({
      thumb: `/api/blob/attachment/${HASH}.png?variant=llm`,
      full: `/api/blob/attachment/${HASH}.png`,
    })
  })

  it('桌面模式保持自定义协议引用不变', () => {
    ;(window as any).electronAPI = { remote: { isBrowser: false } }
    expect(getAttachmentDisplayUrls(REF)).toEqual({ thumb: REF, full: REF })
  })

  it('data URL 与普通地址原样返回', () => {
    ;(window as any).electronAPI = { remote: { isBrowser: true } }
    const dataUrl = 'data:image/png;base64,AAAA'
    expect(getAttachmentDisplayUrls(dataUrl)).toEqual({ thumb: dataUrl, full: dataUrl })
    expect(getAttachmentDisplayUrls('/api/blob/file?path=x')).toEqual({
      thumb: '/api/blob/file?path=x',
      full: '/api/blob/file?path=x',
    })
  })
})
