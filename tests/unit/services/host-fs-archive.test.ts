import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import AdmZip from 'adm-zip'
import { createHostFilesZip, DEFAULT_HOST_ZIP_LIMITS } from '../../../electron/main/services/host-fs-archive'

describe('host-fs-archive / 宿主机文件 zip 打包', () => {
  let tempDir = ''
  let dataDir = ''

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-zip-'))
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-zip-data-'))
    fs.writeFileSync(path.join(tempDir, 'a.txt'), 'AAA')
    fs.writeFileSync(path.join(tempDir, 'b.txt'), 'BBB')
    fs.mkdirSync(path.join(tempDir, 'sub', 'deep'), { recursive: true })
    fs.writeFileSync(path.join(tempDir, 'sub', 'c.txt'), 'CCC')
    fs.writeFileSync(path.join(tempDir, 'sub', 'deep', 'd.txt'), 'DDD')
    fs.writeFileSync(path.join(tempDir, '.env'), 'SECRET')
    fs.mkdirSync(path.join(tempDir, '.ssh'))
    fs.writeFileSync(path.join(tempDir, '.ssh', 'id_rsa'), 'KEY')
  })

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  const names = (buf: Buffer) => new AdmZip(buf).getEntries().map((entry) => entry.entryName).sort()
  const content = (buf: Buffer, name: string) => new AdmZip(buf).getEntry(name)?.getData().toString('utf8')

  it('单文件打包返回文件名与内容', () => {
    const res = createHostFilesZip([path.join(tempDir, 'a.txt')], dataDir)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.fileName).toBe('a.txt.zip')
    expect(res.fileCount).toBe(1)
    expect(content(res.buffer, 'a.txt')).toBe('AAA')
  })

  it('多文件/目录递归打包并跳过敏感项', () => {
    const res = createHostFilesZip([path.join(tempDir, 'a.txt'), path.join(tempDir, 'sub')], dataDir)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(names(res.buffer)).toEqual(['a.txt', 'sub/c.txt', 'sub/deep/d.txt'])
    expect(res.fileCount).toBe(3)
    expect(res.fileName.endsWith('.zip')).toBe(true)
  })

  it('同名文件自动去重', () => {
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-zip-dup-'))
    try {
      fs.writeFileSync(path.join(dir2, 'a.txt'), 'A2')
      const res = createHostFilesZip([path.join(tempDir, 'a.txt'), path.join(dir2, 'a.txt')], dataDir)
      expect(res.ok).toBe(true)
      if (!res.ok) return
      expect(names(res.buffer)).toEqual(['a-1.txt', 'a.txt'])
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true })
    }
  })

  it('拒绝敏感路径、不存在路径与非绝对路径', () => {
    const restricted = createHostFilesZip([path.join(tempDir, '.env')], dataDir)
    expect(restricted.ok).toBe(false)
    if (!restricted.ok) expect(restricted.status).toBe(403)
    const missing = createHostFilesZip([path.join(tempDir, 'nope.txt')], dataDir)
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error).toBe('NOT_FOUND')
    const relative = createHostFilesZip(['a.txt'], dataDir)
    expect(relative.ok).toBe(false)
    if (!relative.ok) expect(relative.error).toBe('INVALID_PATHS')
    const empty = createHostFilesZip([], dataDir)
    expect(empty.ok).toBe(false)
  })

  it('超出大小/文件数限制时返回对应错误', () => {
    const tooLarge = createHostFilesZip([path.join(tempDir, 'a.txt')], dataDir, {
      ...DEFAULT_HOST_ZIP_LIMITS,
      maxTotalBytes: 2,
    })
    expect(tooLarge.ok).toBe(false)
    if (!tooLarge.ok) expect(tooLarge.error).toBe('ZIP_TOO_LARGE')
    const tooMany = createHostFilesZip([path.join(tempDir, 'sub')], dataDir, {
      ...DEFAULT_HOST_ZIP_LIMITS,
      maxFiles: 1,
    })
    expect(tooMany.ok).toBe(false)
    if (!tooMany.ok) expect(tooMany.error).toBe('ZIP_TOO_MANY_FILES')
  })
})
