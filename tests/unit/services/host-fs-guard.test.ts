import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { isRestrictedHostPath } from '../../../electron/main/services/host-fs-guard'

describe('host-fs-guard / 宿主机敏感路径护栏', () => {
  let dataDir = ''

  beforeAll(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-guard-'))
  })

  afterAll(() => {
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  it('应用数据目录内的私钥/数据库/日志/插件库受保护', () => {
    expect(isRestrictedHostPath(path.join(dataDir, 'remote', 'tls', 'server.key'), dataDir)).toBe(true)
    expect(isRestrictedHostPath(path.join(dataDir, 'workavatar.db'), dataDir)).toBe(true)
    expect(isRestrictedHostPath(path.join(dataDir, 'workavatar.db-wal'), dataDir)).toBe(true)
    expect(isRestrictedHostPath(path.join(dataDir, 'workavatar-kms.db'), dataDir)).toBe(true)
    expect(isRestrictedHostPath(path.join(dataDir, '.log', 'app', 'a.log'), dataDir)).toBe(true)
    expect(isRestrictedHostPath(path.join(dataDir, 'plugin-data', 'notes', 'index.db'), dataDir)).toBe(true)
  })

  it('数据目录中的工作区/上传/附件等用户内容可访问', () => {
    expect(isRestrictedHostPath(path.join(dataDir, 'employees', 'e1', 'task', 'out.docx'), dataDir)).toBe(false)
    expect(isRestrictedHostPath(path.join(dataDir, 'web-uploads', 'abcd1234', 'a.txt'), dataDir)).toBe(false)
    expect(isRestrictedHostPath(path.join(dataDir, 'attachments', 'aa', 'x.png'), dataDir)).toBe(false)
  })

  it('常见凭据文件与凭据目录受保护', () => {
    expect(isRestrictedHostPath('/home/user/.ssh/id_rsa')).toBe(true)
    expect(isRestrictedHostPath('/home/user/.ssh/config')).toBe(true)
    expect(isRestrictedHostPath('/home/user/.aws/credentials')).toBe(true)
    expect(isRestrictedHostPath('/home/user/project/.env')).toBe(true)
    expect(isRestrictedHostPath('/home/user/project/.env.local')).toBe(true)
    expect(isRestrictedHostPath('/home/user/cert/server.pem')).toBe(true)
    expect(isRestrictedHostPath('/home/user/cert/private.key')).toBe(true)
    expect(isRestrictedHostPath('/home/user/.kube/config')).toBe(true)
    expect(isRestrictedHostPath('/home/user/repo/.git/config')).toBe(true)
    expect(isRestrictedHostPath('/home/user/backup.kdbx')).toBe(true)
    expect(isRestrictedHostPath('C:\\Users\\a\\AppData\\Roaming\\Microsoft\\Credentials\\abc')).toBe(true)
  })

  it('普通用户文件不受影响', () => {
    expect(isRestrictedHostPath('/home/user/report.pdf')).toBe(false)
    expect(isRestrictedHostPath('/home/user/notes/host-note.txt')).toBe(false)
    expect(isRestrictedHostPath('/home/user/keys/id_rsa.pub')).toBe(false)
    expect(isRestrictedHostPath('/home/user/project/src/env.ts')).toBe(false)
  })
})
