import { describe, it, expect } from 'vitest'
import { hostFileDownloadUrl, parseDownloadFileName } from '../../../src/utils/host-file-download'

describe('host-file-download / 下载辅助', () => {
  it('生成带下载标记的文件 URL 并编码特殊字符', () => {
    expect(hostFileDownloadUrl('C:\\Users\\a b\\报告#1.pdf')).toBe(
      `/api/blob/file?path=${encodeURIComponent('C:\\Users\\a b\\报告#1.pdf')}&download=1`,
    )
  })

  it('解析 Content-Disposition 中的 UTF-8 与普通文件名', () => {
    expect(parseDownloadFileName(`attachment; filename="report.pdf"; filename*=UTF-8''%E6%8A%A5%E5%91%8A.pdf`)).toBe('报告.pdf')
    expect(parseDownloadFileName('attachment; filename="fallback.zip"')).toBe('fallback.zip')
    expect(parseDownloadFileName('')).toBe('')
  })
})
