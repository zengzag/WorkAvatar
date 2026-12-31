import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { getHostFsRoots, listHostDir } from '../../../electron/main/services/host-fs.service'

describe('host-fs.service / 宿主机文件浏览', () => {
  let tempDir = ''

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-hostfs-'))
    fs.mkdirSync(path.join(tempDir, 'b-dir'))
    fs.mkdirSync(path.join(tempDir, 'a-dir'))
    fs.writeFileSync(path.join(tempDir, 'plain.txt'), 'hello')
    fs.writeFileSync(path.join(tempDir, 'data.json'), '{}')
    fs.writeFileSync(path.join(tempDir, 'B.md'), '# title')
  })

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it('返回存在的常用位置与默认目录', () => {
    const info = getHostFsRoots()
    expect(info.defaultPath).toBeTruthy()
    expect(info.roots.some((root) => root.kind === 'home')).toBe(true)
    expect(info.roots.every((root) => fs.existsSync(root.path))).toBe(true)
  })

  it('列出目录内容：目录优先、按名称自然排序、带元数据', async () => {
    const res = await listHostDir(tempDir)
    expect(res.success).toBe(true)
    expect(res.path).toBe(fs.realpathSync.native(tempDir))
    expect(res.parent).toBeTruthy()
    expect(res.entries.map((entry) => entry.name)).toEqual([
      'a-dir', 'b-dir', 'B.md', 'data.json', 'plain.txt',
    ])
    const file = res.entries.find((entry) => entry.name === 'plain.txt')!
    expect(file.isDirectory).toBe(false)
    expect(file.ext).toBe('txt')
    expect(file.size).toBe(5)
    expect(file.mtime).toBeGreaterThan(0)
    const dir = res.entries.find((entry) => entry.name === 'a-dir')!
    expect(dir.isDirectory).toBe(true)
    expect(dir.ext).toBe('')
  })

  it('路径为文件时返回 NOT_DIRECTORY，不存在时返回 ENOENT', async () => {
    const fileRes = await listHostDir(path.join(tempDir, 'plain.txt'))
    expect(fileRes.success).toBe(false)
    expect(fileRes.error).toBe('NOT_DIRECTORY')

    const missing = await listHostDir(path.join(tempDir, 'not-exists'))
    expect(missing.success).toBe(false)
    expect(missing.error).toBe('ENOENT')
  })

  it('空路径默认返回用户主目录', async () => {
    const res = await listHostDir('')
    expect(res.success).toBe(true)
    expect(res.path).toBe(fs.realpathSync.native(os.homedir()))
  })

  it('敏感文件/目录不出现在列表中，进入敏感目录返回 RESTRICTED', async () => {
    const guardDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-hostfs-guard-'))
    try {
      fs.mkdirSync(path.join(guardDir, '.ssh'))
      fs.writeFileSync(path.join(guardDir, '.ssh', 'id_rsa'), 'secret')
      fs.writeFileSync(path.join(guardDir, '.env'), 'SECRET=1')
      fs.writeFileSync(path.join(guardDir, 'normal.txt'), 'ok')
      const res = await listHostDir(guardDir, { dataDir: tempDir })
      expect(res.success).toBe(true)
      expect(res.entries.map((entry) => entry.name)).toEqual(['normal.txt'])
      const sshRes = await listHostDir(path.join(guardDir, '.ssh'), { dataDir: tempDir })
      expect(sshRes.success).toBe(false)
      expect(sshRes.error).toBe('RESTRICTED')
    } finally {
      fs.rmSync(guardDir, { recursive: true, force: true })
    }
  })

  it('数据目录下的应用私有目录与数据库被隐藏', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-hostfs-data-'))
    try {
      fs.mkdirSync(path.join(dataDir, 'remote', 'tls'), { recursive: true })
      fs.writeFileSync(path.join(dataDir, 'remote', 'tls', 'server.key'), 'k')
      fs.writeFileSync(path.join(dataDir, 'workavatar.db'), 'db')
      fs.mkdirSync(path.join(dataDir, 'employees', 'e1'), { recursive: true })
      fs.writeFileSync(path.join(dataDir, 'employees', 'e1', 'out.txt'), 'ok')
      const res = await listHostDir(dataDir, { dataDir })
      expect(res.success).toBe(true)
      expect(res.entries.map((entry) => entry.name)).toEqual(['employees'])
      const remoteRes = await listHostDir(path.join(dataDir, 'remote'), { dataDir })
      expect(remoteRes.success).toBe(false)
      expect(remoteRes.error).toBe('RESTRICTED')
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
