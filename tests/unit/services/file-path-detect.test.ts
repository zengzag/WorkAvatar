import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { detectFilePaths } from '../../../electron/main/services/file-path-detect'

let dir = ''
let fileWithSpace = ''
let folder = ''
let nestedFile = ''

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-path-detect-'))
  fileWithSpace = path.join(dir, '报告 2024.docx')
  fs.writeFileSync(fileWithSpace, 'x')
  folder = path.join(dir, '数据')
  fs.mkdirSync(folder)
  nestedFile = path.join(folder, '明细.xlsx')
  fs.writeFileSync(nestedFile, 'x')
})

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('detectFilePaths', () => {
  it('识别夹在正文中的文件路径', () => {
    const text = `请分析${fileWithSpace}的内容`
    const result = detectFilePaths(text)
    expect(result).toHaveLength(1)
    expect(result[0].path).toBe(fileWithSpace)
    expect(text.slice(result[0].start, result[0].end)).toBe(fileWithSpace)
    expect(result[0].isDirectory).toBe(false)
  })

  it('识别文件夹路径并标记目录', () => {
    const result = detectFilePaths(`打开${folder}看看`)
    expect(result).toHaveLength(1)
    expect(result[0].path).toBe(folder)
    expect(result[0].isDirectory).toBe(true)
  })

  it('识别同一段文本里的多个路径', () => {
    const result = detectFilePaths(`${nestedFile} 和 ${folder}`)
    expect(result.map((item) => item.path)).toEqual([nestedFile, folder])
  })

  it('路径后跟英文正文时也能识别', () => {
    const result = detectFilePaths(`open ${nestedFile} for details`)
    expect(result).toHaveLength(1)
    expect(result[0].path).toBe(nestedFile)
  })

  it('不把不存在的路径转成令牌', () => {
    const missing = path.join(dir, 'missing-file.txt')
    expect(detectFilePaths(`看下 ${missing} 这个文件`)).toEqual([])
  })

  it('剔除路径后的正文标点', () => {
    const result = detectFilePaths(`参考（${nestedFile}）。`)
    expect(result).toHaveLength(1)
    expect(result[0].path).toBe(nestedFile)
  })

  it('忽略不含路径的普通文本', () => {
    expect(detectFilePaths('这里没有路径，只有说明。')).toEqual([])
  })
})
