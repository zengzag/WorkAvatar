import { describe, it, expect } from 'vitest'
import {
  addHostFsBookmark,
  addHostFsTag,
  createEmptyHostFsPrefs,
  deleteHostFsTag,
  getHostFsPathTagIds,
  isHostFsBookmarked,
  listHostFsTagged,
  normalizeHostFsPath,
  removeHostFsBookmark,
  renameHostFsTag,
  sanitizeHostFsPrefs,
  setHostFsLastPath,
  setHostFsPathTags,
  toggleHostFsBookmark,
} from '../../../src/components/workbench/host-fs-prefs'
import {
  buildPathCrumbs,
  extOf,
  filterHostEntries,
  sortHostEntries,
} from '../../../src/components/workbench/host-fs-utils'

describe('host-fs-prefs / 路径规范化与偏好', () => {
  it('规范化路径并保留根路径', () => {
    expect(normalizeHostFsPath('C:\\Users\\a\\')).toBe('C:\\Users\\a')
    expect(normalizeHostFsPath('C:\\')).toBe('C:\\')
    expect(normalizeHostFsPath('/home/a///')).toBe('/home/a')
    expect(normalizeHostFsPath('/')).toBe('/')
    expect(normalizeHostFsPath('')).toBe('')
  })

  it('固定文件夹：添加、去重、取消固定', () => {
    let prefs = createEmptyHostFsPrefs()
    prefs = addHostFsBookmark(prefs, '/home/a', 'a')
    expect(isHostFsBookmarked(prefs, '/home/a/')).toBe(true)
    expect(prefs.bookmarks).toHaveLength(1)
    expect(addHostFsBookmark(prefs, '/home/a', 'dup')).toBe(prefs)
    prefs = toggleHostFsBookmark(prefs, '/home/a')
    expect(prefs.bookmarks).toHaveLength(0)
    prefs = addHostFsBookmark(prefs, '/home/b')
    expect(prefs.bookmarks[0].name).toBe('/home/b')
    prefs = removeHostFsBookmark(prefs, '/home/b')
    expect(prefs.bookmarks).toHaveLength(0)
  })

  it('标签：创建、重名拒绝、重命名、删除时清理关联', () => {
    let prefs = createEmptyHostFsPrefs()
    const first = addHostFsTag(prefs, '重要')
    expect(first.tag).toBeTruthy()
    expect(first.tag!.color).toBeTruthy()
    prefs = first.prefs
    expect(addHostFsTag(prefs, '重要').error).toBe('DUPLICATE')
    expect(addHostFsTag(prefs, '  ').error).toBe('EMPTY')
    const second = addHostFsTag(prefs, '待处理')
    prefs = second.prefs
    prefs = setHostFsPathTags(prefs, { path: '/home/a/report.pdf', name: 'report.pdf', isDirectory: false }, [first.tag!.id, second.tag!.id])
    expect(getHostFsPathTagIds(prefs, '/home/a/report.pdf')).toEqual([first.tag!.id, second.tag!.id])
    prefs = renameHostFsTag(prefs, first.tag!.id, '紧急')
    expect(prefs.tags.find((tag) => tag.id === first.tag!.id)?.name).toBe('紧急')
    prefs = deleteHostFsTag(prefs, first.tag!.id)
    expect(prefs.tags.some((tag) => tag.id === first.tag!.id)).toBe(false)
    expect(getHostFsPathTagIds(prefs, '/home/a/report.pdf')).toEqual([second.tag!.id])
    prefs = deleteHostFsTag(prefs, second.tag!.id)
    expect(prefs.tagged).toEqual({})
  })

  it('标签视图按目录优先排序，非法标签 id 被过滤，清空标签移除条目', () => {
    let prefs = createEmptyHostFsPrefs()
    const created = addHostFsTag(prefs, '资料')
    prefs = created.prefs
    const tagId = created.tag!.id
    prefs = setHostFsPathTags(prefs, { path: '/home/b/file.txt', name: 'file.txt', isDirectory: false }, [tagId, 'unknown'])
    prefs = setHostFsPathTags(prefs, { path: '/home/a/docs', name: 'docs', isDirectory: true }, [tagId])
    const items = listHostFsTagged(prefs, tagId)
    expect(items.map((item) => item.name)).toEqual(['docs', 'file.txt'])
    expect(items[0].tagIds).toEqual([tagId])
    prefs = setHostFsPathTags(prefs, { path: '/home/a/docs', name: 'docs', isDirectory: true }, [])
    expect(listHostFsTagged(prefs, tagId).map((item) => item.name)).toEqual(['file.txt'])
  })

  it('lastPath 记录最近目录，sanitize 过滤损坏数据', () => {
    let prefs = createEmptyHostFsPrefs()
    prefs = setHostFsLastPath(prefs, '/home/a/')
    expect(prefs.lastPath).toBe('/home/a')
    const sanitized = sanitizeHostFsPrefs({
      bookmarks: [{ path: '/home/a/', name: 'a' }, { path: '' }, 'bad'],
      tags: [{ id: 't1', name: '重要', color: '#ff0000' }, { id: 't1', name: '重复' }, { id: 't2', name: '重要' }],
      tagged: {
        '/home/a/x.txt': { name: 'x.txt', isDirectory: false, tagIds: ['t1', 'missing'] },
        '/home/a/y.txt': { name: 'y.txt', isDirectory: false, tagIds: ['missing'] },
      },
      lastPath: '/home/b/',
    })
    expect(sanitized.bookmarks).toEqual([{ path: '/home/a', name: 'a' }])
    expect(sanitized.tags).toHaveLength(1)
    expect(sanitized.tagged['/home/a/x.txt'].tagIds).toEqual(['t1'])
    expect(sanitized.tagged['/home/a/y.txt']).toBeUndefined()
    expect(sanitized.lastPath).toBe('/home/b')
    expect(sanitizeHostFsPrefs(null)).toEqual(createEmptyHostFsPrefs())
  })
})

describe('host-fs-utils / 排序筛选与面包屑', () => {
  const entries = [
    { name: 'b-dir', isDirectory: true, size: 0, mtime: 1 },
    { name: 'a-dir', isDirectory: true, size: 0, mtime: 2 },
    { name: 'big.txt', isDirectory: false, size: 300, mtime: 5 },
    { name: 'small.txt', isDirectory: false, size: 10, mtime: 9 },
  ]

  it('目录优先且支持按名称/大小/时间排序', () => {
    expect(sortHostEntries(entries, 'name', 'asc').map((entry) => entry.name)).toEqual([
      'a-dir', 'b-dir', 'big.txt', 'small.txt',
    ])
    expect(sortHostEntries(entries, 'name', 'desc').map((entry) => entry.name)).toEqual([
      'a-dir', 'b-dir', 'small.txt', 'big.txt',
    ])
    expect(sortHostEntries(entries, 'size', 'desc').map((entry) => entry.name)).toEqual([
      'a-dir', 'b-dir', 'big.txt', 'small.txt',
    ])
    expect(sortHostEntries(entries, 'mtime', 'desc').map((entry) => entry.name)).toEqual([
      'a-dir', 'b-dir', 'small.txt', 'big.txt',
    ])
  })

  it('筛选忽略大小写并保留空关键字结果', () => {
    expect(filterHostEntries(entries, 'BIG').map((entry) => entry.name)).toEqual(['big.txt'])
    expect(filterHostEntries(entries, '  ')).toHaveLength(4)
  })

  it('面包屑拆分 Windows 与 Unix 路径', () => {
    expect(buildPathCrumbs('C:\\Users\\zengz')).toEqual([
      { label: 'C:', path: 'C:\\' },
      { label: 'Users', path: 'C:\\Users' },
      { label: 'zengz', path: 'C:\\Users\\zengz' },
    ])
    expect(buildPathCrumbs('/home/user')).toEqual([
      { label: '/', path: '/' },
      { label: 'home', path: '/home' },
      { label: 'user', path: '/home/user' },
    ])
    expect(buildPathCrumbs('')).toEqual([])
  })

  it('提取扩展名', () => {
    expect(extOf('report.PDF')).toBe('pdf')
    expect(extOf('.env')).toBe('')
    expect(extOf('noext')).toBe('')
  })
})
