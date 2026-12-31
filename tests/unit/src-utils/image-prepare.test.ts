import { describe, it, expect } from 'vitest'
import { shouldReencodeBrowserImage } from '../../../src/utils/image-prepare'

describe('image-prepare / 浏览器图片压缩判定', () => {
  it('超过体积阈值或分辨率上限的常见图片需要重编码', () => {
    expect(shouldReencodeBrowserImage({ size: 2 * 1024 * 1024, width: 1000, height: 800, type: 'image/jpeg' })).toBe(true)
    expect(shouldReencodeBrowserImage({ size: 100 * 1024, width: 4096, height: 3072, type: 'image/png' })).toBe(true)
  })

  it('小图、动图、SVG 与非图片保持原样', () => {
    expect(shouldReencodeBrowserImage({ size: 200 * 1024, width: 800, height: 600, type: 'image/png' })).toBe(false)
    expect(shouldReencodeBrowserImage({ size: 5 * 1024 * 1024, width: 4096, height: 4096, type: 'image/gif' })).toBe(false)
    expect(shouldReencodeBrowserImage({ size: 5 * 1024 * 1024, width: 4096, height: 4096, type: 'image/svg+xml' })).toBe(false)
    expect(shouldReencodeBrowserImage({ size: 5 * 1024 * 1024, width: 4096, height: 4096, type: 'application/pdf' })).toBe(false)
  })
})
