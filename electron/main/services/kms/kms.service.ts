import type Database from 'better-sqlite3'
import fs from 'fs'
import { promises as fsp } from 'fs'
import path from 'path'
import KMSDatabaseService from './kms-database.service'
import KMSCrawlerService, { SKIP_DIRS as CRAWLER_SKIP_DIRS, SUPPORTED_EXTENSIONS } from './kms-crawler.service'
import KMSSearchEngineService, { type SearchResult, type SearchOptions, type SourceType } from './kms-search-engine.service'
import KMSIndexManagerService, { type IndexProgress, type AutoIndexConfig, type AutoIndexStatus } from './kms-index-manager.service'
import KMSIndexWorkerClientService from './kms-index-worker-client.service'
import KMSAutoIndexService from './kms-auto-index.service'
import KMSSearchHistoryService from './kms-search-history.service'
import KMSFileReaderService from './kms-file-reader.service'
import KMSSearchDirWatcherService from './kms-search-dir-watcher.service'
import KMSEverythingService, { type EverythingSearchScope, type EverythingTestResult } from './kms-everything.service'
import KMSKeywordStatsService from './kms-keyword-stats.service'
import KMSKnowledgeCardService from './kms-knowledge-card.service'
import KMSContentVersionService from './kms-content-version.service'
import KMSStopWordsService from './kms-stop-words.service'
import LLMClientService from '../llm-client.service'
import { generateId, calculateFileHash } from '../common-utils'
import { createLogger } from '../logger'
import {
  getKmsLLMConfig as resolveKmsLLMConfig,
  getKmsSummaryLLMConfig as resolveKmsSummaryLLMConfig,
  getKmsEmbeddingConfig as resolveKmsEmbeddingConfig,
  getKmsSettings as readKmsSettings,
  setKmsSettings as writeKmsSettings,
  type KmsLLMConfig,
  type KmsEmbeddingConfig,
  type KmsSettings,
} from './kms-config-helpers'
import {
  generateCollectionSummary as generateCollectionSummaryViaLLM,
  saveCollectionSummary,
} from './kms-collection-llm-helpers'

const logger = createLogger('KMS')

// embeddedFileIds 缓存：避免每次 getFileSummaries 都全量扫描向量库的 DISTINCT file_id
let _embeddedFileIdsCache: Set<string> | null = null
let _embeddedFileIdsCacheTime = 0
const EMBEDDED_FILE_IDS_CACHE_TTL = 60000
const QUERY_EMBEDDING_CACHE_TTL = 10 * 60 * 1000
const QUERY_EMBEDDING_CACHE_MAX = 200

/** Everything 搜索结果的文件 id 前缀：文件可能不在索引库中，预览时按路径解析 */
const EVERYTHING_FILE_ID_PREFIX = 'everything:'

/** 路径比较归一化（Windows 大小写不敏感） */
function normalizePathForCompare(value: string): string {
  return String(value || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
}

function parseExtensionList(value: string | null | undefined): string[] {
  return String(value || '')
    .split(',')
    .map(e => e.trim().toLowerCase().replace(/^\./, ''))
    .filter(Boolean)
}

/**
 * KMS 顶层服务（外观模式）
 * 组合爬虫、搜索引擎、索引管理器三个子服务，提供统一的API
 */
class KMSService {
  private db: Database.Database
  private static instance: KMSService
  private progressListeners: Set<(progress: IndexProgress) => void> = new Set()
  /**
   * 进度推送节流：批量索引上千文件时，逐文件/逐段落产生大量进度事件，
   * 直接转发会导致 IPC 消息洪泛 → 主线程事件循环饱和 + 渲染进程 React 频繁重渲染 → UI 卡死。
   *
   * 策略：trailing-edge 节流，间隔 PROGRESS_THROTTLE_MS 内只保留最新一条进度，到点刷新；
   * done/error 等终止阶段立即下发，保证 UI 及时感知完成/取消。
   */
  private static readonly PROGRESS_THROTTLE_MS = 300
  private lastProgressNotifyAt: number = 0
  private pendingProgress: IndexProgress | null = null
  private progressFlushTimer: NodeJS.Timeout | null = null
  private queryEmbeddingCache: Map<string, { embedding: Float32Array; expiresAt: number }> = new Map()

  private constructor() {
    this.db = KMSDatabaseService.getInstance().getDb()
    // 将自动索引进度转发到进度通知通道，供前端感知
    KMSIndexManagerService.getInstance().setAutoIndexProgressCallback((progress) => {
      this.notifyProgress(progress)
    })
    // Worker 客户端的进度回调也转发到统一进度通道
    KMSIndexWorkerClientService.getInstance().setProgressCallback((progress) => {
      this.notifyProgress(progress)
    })
    // 确保"手动文件源"虚拟目录存在（用于合集文件注册）
    this.ensureManualSourceDir()
    // 文件搜索目录：注册监听回调 + 启动实时监听与兜底重扫
    this.initSearchDirWatchers()
  }

  /**
   * 手动文件源虚拟目录的路径标记
   * 合集中不在任何索引目录下的文件，dir_id 指向此虚拟目录（enabled=0，不参与扫描）
   */
  private static readonly MANUAL_SOURCE_PATH = '__manual_files__'
  private manualSourceDirId: string | null = null

  /**
   * 确保手动文件源虚拟目录存在
   * 合集文件如果不在任何索引目录中，会注册到此目录下
   */
  private ensureManualSourceDir(): void {
    const existing = this.db.prepare(
      "SELECT id FROM kms_index_dirs WHERE dir_path = ?"
    ).get(KMSService.MANUAL_SOURCE_PATH) as any

    if (existing) {
      this.manualSourceDirId = existing.id
      return
    }

    const id = generateId()
    this.db.prepare(`
      INSERT INTO kms_index_dirs (id, dir_path, display_name, enabled, recursive, file_extensions)
      VALUES (?, ?, ?, 0, 0, '')
    `).run(id, KMSService.MANUAL_SOURCE_PATH, '手动添加的文件')
    this.manualSourceDirId = id
    logger.info('手动文件源虚拟目录已创建')
  }

  static getInstance(): KMSService {
    if (!KMSService.instance) {
      KMSService.instance = new KMSService()
    }
    return KMSService.instance
  }

  addIndexDir(dirPath: string, displayName?: string, recursive: boolean = true, fileExtensions?: string[]): any {
    if (!fs.existsSync(dirPath)) {
      throw new Error(`目录不存在: ${dirPath}`)
    }

    // 兼容 Windows 大小写不敏感：先按原路径查，再用归一化路径查
    const existing = this.db.prepare(
      'SELECT * FROM kms_index_dirs WHERE dir_path = ? OR LOWER(dir_path) = LOWER(?)'
    ).get(dirPath, dirPath) as any

    if (existing) {
      // 已存在相同目录，更新可修改字段并返回
      this.db.prepare(`
        UPDATE kms_index_dirs
        SET display_name = ?, recursive = ?, file_extensions = ?, updated_at = unixepoch()
        WHERE id = ?
      `).run(
        displayName || existing.display_name,
        recursive !== undefined ? (recursive ? 1 : 0) : existing.recursive,
        fileExtensions?.join(',') || existing.file_extensions,
        existing.id
      )
      return this.getIndexDir(existing.id)
    }

    const id = generateId()
    this.db.prepare(`
      INSERT INTO kms_index_dirs (id, dir_path, display_name, recursive, file_extensions)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, dirPath, displayName || dirPath.split(/[\\/]/).pop() || dirPath, recursive ? 1 : 0, fileExtensions?.join(',') || '')

    return this.getIndexDir(id)
  }

  updateIndexDir(id: string, updates: { displayName?: string; enabled?: boolean; recursive?: boolean; fileExtensions?: string[] }): any {
    const sets: string[] = []
    const params: any[] = []

    if (updates.displayName !== undefined) {
      sets.push('display_name = ?')
      params.push(updates.displayName)
    }
    if (updates.enabled !== undefined) {
      sets.push('enabled = ?')
      params.push(updates.enabled ? 1 : 0)
    }
    if (updates.recursive !== undefined) {
      sets.push('recursive = ?')
      params.push(updates.recursive ? 1 : 0)
    }
    if (updates.fileExtensions !== undefined) {
      sets.push('file_extensions = ?')
      params.push(updates.fileExtensions.join(','))
    }

    if (sets.length === 0) return this.getIndexDir(id)

    sets.push('updated_at = unixepoch()')
    params.push(id)

    this.db.prepare(`UPDATE kms_index_dirs SET ${sets.join(', ')} WHERE id = ?`).run(...params)
    return this.getIndexDir(id)
  }

  /**
   * 删除索引目录（轻量操作，不阻塞 UI）。
   *
   * 分类处理该目录下的文件：
   * - 仍属于至少一个合集的文件：迁移到虚拟手动目录（保留索引与文件记录）
   * - 不属于任何合集的文件：删除 kms_files、kms_search_index、kms_paragraphs 记录，FTS5 / 向量库孤儿留给数据库清理
   *
   * 搜索已 JOIN kms_files，删除文件记录后搜索结果自动排除。
   * 残留的 FTS5 / embedding 孤儿记录可通过「设置 > 数据库清理」回收空间。
   *
   * 旧实现逐文件清理 FTS5 + 向量库导致 1000+ 文件目录卡死主线程。
   */
  deleteIndexDir(id: string): { migrated: number; removed: number } {
    const searchEngine = KMSSearchEngineService.getInstance()

    // 1. 收集该目录下所有文件 ID
    const files = this.db.prepare('SELECT id FROM kms_files WHERE dir_id = ?').all(id) as any[]
    if (files.length === 0) {
      this.db.prepare('DELETE FROM kms_index_dirs WHERE id = ?').run(id)
      searchEngine.invalidateCache()
      return { migrated: 0, removed: 0 }
    }
    const allFileIds = files.map(f => f.id)

    // 2. 仅查询本目录内属于合集的文件（避免全表扫描）
    const inCollectionSet = new Set<string>()
    for (let i = 0; i < allFileIds.length; i += 500) {
      const batch = allFileIds.slice(i, i + 500)
      const placeholders = batch.map(() => '?').join(',')
      const rows = this.db.prepare(
        `SELECT DISTINCT file_id FROM kms_file_collections WHERE file_id IN (${placeholders})`
      ).all(...batch) as any[]
      for (const r of rows) inCollectionSet.add(r.file_id)
    }

    const toMigrate = allFileIds.filter(fid => inCollectionSet.has(fid))
    const toRemove = allFileIds.filter(fid => !inCollectionSet.has(fid))

    // 3. 全部操作在单一事务中完成（轻量 UPDATE / DELETE，不碰 FTS5 / 向量库）
    const tx = this.db.transaction(() => {
      // 迁移合集文件到虚拟手动目录
      if (toMigrate.length > 0 && this.manualSourceDirId) {
        for (let i = 0; i < toMigrate.length; i += 500) {
          const batch = toMigrate.slice(i, i + 500)
          const placeholders = batch.map(() => '?').join(',')
          this.db.prepare(
            `UPDATE kms_files SET dir_id = ? WHERE id IN (${placeholders})`
          ).run(this.manualSourceDirId, ...batch)
        }
      }

      // 删除非合集文件记录（FTS5 / embedding 孤儿留给数据库清理）
      for (let i = 0; i < toRemove.length; i += 500) {
        const batch = toRemove.slice(i, i + 500)
        const placeholders = batch.map(() => '?').join(',')
        this.db.prepare(`DELETE FROM kms_search_index WHERE file_id IN (${placeholders})`).run(...batch)
        this.db.prepare(`DELETE FROM kms_paragraphs WHERE file_id IN (${placeholders})`).run(...batch)
        this.db.prepare(`DELETE FROM kms_files WHERE id IN (${placeholders})`).run(...batch)
      }

      // 删除目录记录
      this.db.prepare('DELETE FROM kms_index_dirs WHERE id = ?').run(id)
    })
    tx()

    searchEngine.invalidateCache()

    logger.info(
      `删除索引目录 ${id}：迁移 ${toMigrate.length} 个文件到手动目录，移除 ${toRemove.length} 个文件记录（FTS5/向量库孤儿待清理）`
    )

    return { migrated: toMigrate.length, removed: toRemove.length }
  }

  getIndexDir(id: string): any {
    return this.db.prepare('SELECT * FROM kms_index_dirs WHERE id = ?').get(id)
  }

  listIndexDirs(): any[] {
    return this.db.prepare(
      `SELECT d.*,
        (SELECT COUNT(*) FROM kms_files f WHERE f.dir_id = d.id) as file_count
       FROM kms_index_dirs d
       WHERE d.dir_path != ?
       ORDER BY d.created_at ASC`
    ).all(KMSService.MANUAL_SOURCE_PATH)
  }

  // ==================== 文件搜索目录（仅文件名搜索，不索引） ====================

  /**
   * 跳过常见开发/缓存目录，避免扫描无意义的文件夹。
   * 文件搜索目录不做默认扩展名限制，因此不共享索引目录的 SKIP 逻辑。
   */
  private static readonly SEARCH_DIR_SKIP_DIRS = new Set([
    'node_modules', '.git', '.svn', '.hg',
    '__pycache__', '.DS_Store', 'Thumbs.db',
    '.vscode', '.idea', '.trae',
    'dist', 'build', 'out', 'target',
  ])

  /** 同一搜索目录的并发扫描去重 */
  private searchDirScanning = new Set<string>()

  /** 启动文件搜索目录监听，并异步兜底重扫（覆盖应用关闭期间的磁盘变化） */
  private initSearchDirWatchers(): void {
    KMSSearchDirWatcherService.getInstance().setRescanCallback(async (dirId) => {
      await this.refreshSearchDir(dirId)
    })
    const dirs = this.db.prepare('SELECT id, dir_path FROM kms_search_dirs WHERE enabled = 1').all() as any[]
    if (dirs.length === 0) return
    setImmediate(() => {
      for (const dir of dirs) {
        this.refreshSearchDir(dir.id).catch((err: any) => {
          logger.warn(`文件搜索目录启动重扫失败 (${dir.dir_path}): ${err?.message || err}`)
        })
      }
    })
  }

  listSearchDirs(): any[] {
    return this.db.prepare(
      `SELECT d.*,
        (SELECT COUNT(*) FROM kms_search_dir_files f WHERE f.dir_id = d.id) as file_count
       FROM kms_search_dirs d
       ORDER BY d.created_at ASC`
    ).all() as any[]
  }

  getSearchDir(id: string): any {
    return this.db.prepare('SELECT * FROM kms_search_dirs WHERE id = ?').get(id)
  }

  async addSearchDir(dirPath: string, displayName?: string, recursive: boolean = true, fileExtensions?: string[]): Promise<any> {
    if (!fs.existsSync(dirPath)) {
      throw new Error(`目录不存在: ${dirPath}`)
    }

    // 兼容 Windows 大小写不敏感：先按原路径查，再用归一化路径查
    const existing = this.db.prepare(
      'SELECT * FROM kms_search_dirs WHERE dir_path = ? OR LOWER(dir_path) = LOWER(?)'
    ).get(dirPath, dirPath) as any

    if (existing) {
      // 已存在相同目录，更新可修改字段并重新扫描
      await this.updateSearchDir(existing.id, { displayName, recursive, fileExtensions })
      return this.getSearchDir(existing.id)
    }

    const id = generateId()
    this.db.prepare(`
      INSERT INTO kms_search_dirs (id, dir_path, display_name, recursive, file_extensions)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, dirPath, displayName || dirPath.split(/[\\/]/).pop() || dirPath, recursive ? 1 : 0, fileExtensions?.join(',') || '')

    // 添加后立即扫描注册文件并启动监听，保证文件搜索立即可用
    await this.refreshSearchDir(id)
    return this.getSearchDir(id)
  }

  async updateSearchDir(id: string, updates: { displayName?: string; enabled?: boolean; recursive?: boolean; fileExtensions?: string[] }): Promise<any> {
    const sets: string[] = []
    const params: any[] = []

    if (updates.displayName !== undefined) {
      sets.push('display_name = ?')
      params.push(updates.displayName)
    }
    if (updates.enabled !== undefined) {
      sets.push('enabled = ?')
      params.push(updates.enabled ? 1 : 0)
    }
    if (updates.recursive !== undefined) {
      sets.push('recursive = ?')
      params.push(updates.recursive ? 1 : 0)
    }
    if (updates.fileExtensions !== undefined) {
      sets.push('file_extensions = ?')
      params.push(updates.fileExtensions.join(','))
    }

    if (sets.length > 0) {
      sets.push('updated_at = unixepoch()')
      params.push(id)
      this.db.prepare(`UPDATE kms_search_dirs SET ${sets.join(', ')} WHERE id = ?`).run(...params)
    }

    // 递归/扩展名/启用状态变化时重新扫描并重建监听，保持文件记录与实际磁盘一致
    if (updates.recursive !== undefined || updates.fileExtensions !== undefined || updates.enabled !== undefined) {
      await this.refreshSearchDir(id)
    }
    return this.getSearchDir(id)
  }

  deleteSearchDir(id: string): void {
    KMSSearchDirWatcherService.getInstance().unwatchDir(id)
    this.db.prepare('DELETE FROM kms_search_dir_files WHERE dir_id = ?').run(id)
    this.db.prepare('DELETE FROM kms_search_dirs WHERE id = ?').run(id)
  }

  /**
   * 重新扫描文件搜索目录，异步增量同步磁盘文件记录（不阻塞主进程事件循环）。
   * 禁用时清空记录并停止监听；启用时扫描完成后（重）启动实时监听。
   */
  async refreshSearchDir(id: string): Promise<{ added: number; updated: number; removed: number }> {
    const dir = this.db.prepare('SELECT * FROM kms_search_dirs WHERE id = ?').get(id) as any
    if (!dir) throw new Error('文件搜索目录不存在')

    if (!dir.enabled) {
      KMSSearchDirWatcherService.getInstance().unwatchDir(id)
      const result = this.db.prepare('DELETE FROM kms_search_dir_files WHERE dir_id = ?').run(id)
      return { added: 0, updated: 0, removed: result.changes }
    }

    if (!fs.existsSync(dir.dir_path)) {
      KMSSearchDirWatcherService.getInstance().unwatchDir(id)
      throw new Error(`目录不存在: ${dir.dir_path}`)
    }

    // 同目录并发扫描去重：监听会保持后续增量，后到的请求直接返回
    if (this.searchDirScanning.has(id)) return { added: 0, updated: 0, removed: 0 }
    this.searchDirScanning.add(id)
    try {
      const recursive = dir.recursive === 1
      const extensions = dir.file_extensions
        ? dir.file_extensions.split(',').map((e: string) => e.trim().toLowerCase()).filter(Boolean)
        : []
      const files = await this.scanSearchDirFiles(dir.dir_path, recursive, extensions)
      const result = this.syncSearchDirFiles(id, files)
      // 扫描完成后（重）启动监听，覆盖递归/扩展名变更及监听异常恢复场景
      KMSSearchDirWatcherService.getInstance().watchDir(dir)
      logger.info(`文件搜索目录重扫完成 (${dir.dir_path}): +${result.added} ~${result.updated} -${result.removed}`)
      return result
    } finally {
      this.searchDirScanning.delete(id)
    }
  }

  /**
   * 异步扫描文件搜索目录（仅收集文件元数据，不做内容解析）。
   * 文件类型无默认限制（可匹配任意扩展名），仅跳过临时文件与常见开发/缓存目录。
   * stat 并发分批执行，避免大目录下逐文件串行等待。
   */
  private async scanSearchDirFiles(
    dirPath: string,
    recursive: boolean,
    extensions: string[],
  ): Promise<Array<{ filePath: string; fileName: string; fileSize: number; modifiedTime: number }>> {
    if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
      throw new Error(`目录不存在: ${dirPath}`)
    }

    const extSet = new Set(extensions.map(e => e.toLowerCase().replace(/^\./, '')).filter(Boolean))
    const results: Array<{ filePath: string; fileName: string; fileSize: number; modifiedTime: number }> = []
    const queue: string[] = [dirPath]

    while (queue.length > 0) {
      const current = queue.shift()!
      let entries: fs.Dirent[]
      try {
        entries = await fsp.readdir(current, { withFileTypes: true })
      } catch {
        continue
      }

      const statTasks: Promise<void>[] = []
      for (const entry of entries) {
        const fullPath = path.join(current, entry.name)
        if (entry.isDirectory()) {
          if (recursive && !KMSService.SEARCH_DIR_SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) {
            queue.push(fullPath)
          }
        } else if (entry.isFile()) {
          if (entry.name.startsWith('~$') || entry.name.startsWith('.~')) continue
          const ext = path.extname(entry.name).toLowerCase().slice(1)
          if (extSet.size > 0 && !extSet.has(ext)) continue
          statTasks.push(
            fsp.stat(fullPath).then(stat => {
              results.push({
                filePath: fullPath,
                fileName: entry.name,
                fileSize: stat.size,
                modifiedTime: Math.floor(stat.mtimeMs / 1000),
              })
            }).catch(() => {})
          )
        }
      }
      // 并发 stat 分批等待（每批 64），兼顾吞吐与磁盘压力
      for (let i = 0; i < statTasks.length; i += 64) {
        await Promise.all(statTasks.slice(i, i + 64))
      }
    }

    return results
  }

  /**
   * 将扫描结果增量同步到数据库：仅写入新增/变化的行，删除磁盘上已不存在的记录。
   * 未变化的行（大小与修改时间一致）跳过写入，避免全量 upsert 造成 WAL 膨胀。
   */
  private syncSearchDirFiles(
    dirId: string,
    files: Array<{ filePath: string; fileName: string; fileSize: number; modifiedTime: number }>,
  ): { added: number; updated: number; removed: number } {
    const existing = this.db.prepare(
      'SELECT file_path, file_size, modified_time FROM kms_search_dir_files WHERE dir_id = ?'
    ).all(dirId) as any[]
    const existingMap = new Map(existing.map(r => [r.file_path as string, r]))
    const newPaths = new Set(files.map(f => f.filePath))
    const toRemove = [...existingMap.keys()].filter(p => !newPaths.has(p))

    let added = 0
    let updated = 0
    const upsert = this.db.prepare(`
      INSERT INTO kms_search_dir_files (id, dir_id, file_path, file_name, file_ext, file_size, modified_time)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(file_path) DO UPDATE SET
        file_name = excluded.file_name,
        file_ext = excluded.file_ext,
        file_size = excluded.file_size,
        modified_time = excluded.modified_time,
        updated_at = unixepoch()
    `)

    const tx = this.db.transaction(() => {
      for (const f of files) {
        const ex = existingMap.get(f.filePath)
        if (ex && ex.file_size === f.fileSize && ex.modified_time === f.modifiedTime) continue
        upsert.run(generateId(), dirId, f.filePath, f.fileName, path.extname(f.fileName).toLowerCase().slice(1), f.fileSize, f.modifiedTime)
        if (ex) updated++
        else added++
      }
      // 分批删除，避免 IN 子句参数超限
      for (let i = 0; i < toRemove.length; i += 500) {
        const batch = toRemove.slice(i, i + 500)
        const placeholders = batch.map(() => '?').join(',')
        this.db.prepare(
          `DELETE FROM kms_search_dir_files WHERE dir_id = ? AND file_path IN (${placeholders})`
        ).run(dirId, ...batch)
      }
    })
    tx()

    return { added, updated, removed: toRemove.length }
  }

  createCollection(name: string, description: string = ''): any {
    const id = generateId()
    this.db.prepare(`
      INSERT INTO kms_collections (id, name, description)
      VALUES (?, ?, ?)
    `).run(id, name, description)
    return this.getCollection(id)
  }

  updateCollection(id: string, updates: { name?: string; description?: string }): any {
    const sets: string[] = []
    const params: any[] = []
    if (updates.name !== undefined) {
      sets.push('name = ?')
      params.push(updates.name)
    }
    if (updates.description !== undefined) {
      sets.push('description = ?')
      params.push(updates.description)
    }
    if (sets.length === 0) return this.getCollection(id)
    sets.push('updated_at = unixepoch()')
    params.push(id)
    this.db.prepare(`UPDATE kms_collections SET ${sets.join(', ')} WHERE id = ?`).run(...params)
    return this.getCollection(id)
  }

  deleteCollection(id: string): void {
    // 1. 收集该合集下的所有文件 ID（删除合集后级联会清除 kms_file_collections，需提前收集）
    const collectionFiles = this.db.prepare(
      'SELECT file_id FROM kms_file_collections WHERE collection_id = ?'
    ).all(id) as any[]

    // 2. 删除合集（级联删除 kms_file_collections、kms_collection_summaries）
    this.db.prepare('DELETE FROM kms_collections WHERE id = ?').run(id)

    // 3. 清理游离文件：不再属于任何合集、且位于虚拟手动目录的文件
    this.cleanupOrphanFiles(collectionFiles.map(f => f.file_id))

    KMSSearchEngineService.getInstance().invalidateCache()
  }

  getCollection(id: string): any {
    const collection = this.db.prepare('SELECT * FROM kms_collections WHERE id = ?').get(id) as any
    if (!collection) return null
    const fileCount = (this.db.prepare(
      'SELECT COUNT(*) as count FROM kms_file_collections WHERE collection_id = ?'
    ).get(id) as any)?.count || 0
    return { ...collection, file_count: fileCount }
  }

  listCollections(): any[] {
    const collections = this.db.prepare(`
      SELECT c.*,
             (SELECT COUNT(*) FROM kms_file_collections fc WHERE fc.collection_id = c.id) as file_count
      FROM kms_collections c
      ORDER BY c.updated_at DESC
    `).all() as any[]
    return collections
  }

  async addFileToCollection(collectionId: string, filePath: string): Promise<{ fileId: string; reused: boolean; duplicated: boolean; changed: boolean }> {
    if (!fs.existsSync(filePath)) {
      throw new Error(`文件不存在: ${filePath}`)
    }

    const fileName = path.basename(filePath)

    // 跳过 Office/WPS 临时锁文件（如 ~$test.docx、.~test.docx）
    if (fileName.startsWith('~$') || fileName.startsWith('.~')) {
      throw new Error(`不支持添加 Office/WPS 临时文件: ${fileName}`)
    }

    const ext = path.extname(fileName).toLowerCase().slice(1)
    const stat = fs.statSync(filePath)
    const fileSize = stat.size
    const modifiedTime = Math.floor(stat.mtimeMs / 1000)

    // 1. 按 file_path 查找现有记录
    const existingByPath = this.db.prepare(
      'SELECT id, file_hash, modified_time, index_status FROM kms_files WHERE file_path = ?'
    ).get(filePath) as any

    let fileId: string
    let reused = false
    let duplicated = false
    let changed = false

    if (existingByPath) {
      fileId = existingByPath.id
      reused = true

      // 检测文件是否被修改：mtime 变化时重新计算哈希比对
      if (existingByPath.modified_time !== modifiedTime) {
        const newHash = await calculateFileHash(filePath)
        if (existingByPath.file_hash !== newHash) {
          // 文件内容变化，重置为 pending 触发增量索引
          this.db.prepare(
            'UPDATE kms_files SET file_hash = ?, file_size = ?, modified_time = ?, index_status = ? WHERE id = ?'
          ).run(newHash, fileSize, modifiedTime, 'pending', fileId)
          changed = true
        } else {
          // 仅时间戳变化但内容未变，更新时间戳即可
          this.db.prepare(
            'UPDATE kms_files SET modified_time = ? WHERE id = ?'
          ).run(modifiedTime, fileId)
        }
      }
    } else {
      // 2. 文件未注册，计算哈希
      const hash = await calculateFileHash(filePath)

      // 3. 按 hash 查找是否有相同内容的文件
      const existingByHash = this.db.prepare(
        'SELECT id FROM kms_files WHERE file_hash = ? LIMIT 1'
      ).get(hash) as any

      fileId = generateId()
      changed = true // 新文件需要索引

      if (existingByHash) {
        this.db.prepare(`
          INSERT INTO kms_files (id, dir_id, file_path, file_name, file_ext, file_size, file_hash, modified_time, index_status, data_tier)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'completed', 'cold')
        `).run(fileId, this.manualSourceDirId, filePath, fileName, ext, fileSize, hash, modifiedTime)
        KMSContentVersionService.getInstance().ensureForFile(existingByHash.id)
        KMSContentVersionService.getInstance().ensureForFile(fileId)
        duplicated = true
        changed = false
      } else {
        // 4. 全新文件，注册到虚拟目录，待索引
        this.db.prepare(`
          INSERT INTO kms_files (id, dir_id, file_path, file_name, file_ext, file_size, file_hash, modified_time, index_status, data_tier)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'cold')
        `).run(fileId, this.manualSourceDirId, filePath, fileName, ext, fileSize, hash, modifiedTime)
        KMSContentVersionService.getInstance().ensureForFile(fileId)
      }
    }

    // 5. 关联到合集（INSERT OR IGNORE 避免重复关联）
    this.db.prepare(`
      INSERT OR IGNORE INTO kms_file_collections (file_id, collection_id)
      VALUES (?, ?)
    `).run(fileId, collectionId)

    // 6. 更新合集更新时间
    this.db.prepare('UPDATE kms_collections SET updated_at = unixepoch() WHERE id = ?').run(collectionId)

    KMSSearchEngineService.getInstance().invalidateCache()

    // 7. 若有新增/变更的 pending 文件，异步触发增量索引（fire-and-forget）
    // 通过 Worker 客户端路由，让索引在 Worker 线程执行避免阻塞 UI
    if (changed) {
      this.incrementalIndex().catch((err: any) => {
        logger.error('Auto incrementalIndex after addFileToCollection failed:', err?.message || err)
      })
    }

    return { fileId, reused, duplicated, changed }
  }

  async addFilesToCollection(collectionId: string, filePaths: string[]): Promise<{ added: number; reused: number; duplicated: number; changed: number; failed: { path: string; error: string }[] }> {
    let added = 0
    let reused = 0
    let duplicated = 0
    let changed = 0
    const failed: { path: string; error: string }[] = []

    for (const filePath of filePaths) {
      try {
        const result = await this.addFileToCollection(collectionId, filePath)
        added++
        if (result.reused) reused++
        if (result.duplicated) duplicated++
        if (result.changed) changed++
      } catch (err: any) {
        failed.push({ path: filePath, error: err?.message || String(err) })
      }
    }

    return { added, reused, duplicated, changed, failed }
  }

  /**
   * 从合集中移除文件
   * 若该文件不再属于任何合集且仅存在于虚拟手动目录，则彻底清理
   */
  removeFileFromCollection(collectionId: string, fileId: string): void {
    this.db.prepare(
      'DELETE FROM kms_file_collections WHERE file_id = ? AND collection_id = ?'
    ).run(fileId, collectionId)
    this.db.prepare('UPDATE kms_collections SET updated_at = unixepoch() WHERE id = ?').run(collectionId)

    // 清理游离文件：该文件不再属于任何合集、且位于虚拟手动目录时删除
    this.cleanupOrphanFiles([fileId])

    KMSSearchEngineService.getInstance().invalidateCache()
  }

  /**
   * 获取合集内的文件列表（含文件详细信息）
   */
  listFilesInCollection(collectionId: string): any[] {
    return this.db.prepare(`
      SELECT f.id, f.file_name, f.file_path, f.file_ext, f.file_size, f.data_tier,
             f.index_status, f.modified_time, f.updated_at,
             fc.added_at,
             COALESCE(s.summary, '') as summary,
             COALESCE(s.light_summary, '') as light_summary,
             COALESCE(s.keywords_json, '[]') as keywords_json,
             COALESCE(s.main_topics_json, '[]') as main_topics_json,
             CASE WHEN f.data_tier = 'hot' AND COALESCE(s.summary, '') != '' THEN 1 ELSE 0 END as deep_processed
      FROM kms_file_collections fc
      JOIN kms_files f ON fc.file_id = f.id
      LEFT JOIN kms_file_summaries s ON s.file_id = f.id
      WHERE fc.collection_id = ?
      ORDER BY fc.added_at DESC
    `).all(collectionId) as any[]
  }

  /**
   * 获取合集统计信息
   */
  getCollectionStats(collectionId: string): any {
    const fileCount = (this.db.prepare(
      'SELECT COUNT(*) as count FROM kms_file_collections WHERE collection_id = ?'
    ).get(collectionId) as any)?.count || 0

    const indexedCount = (this.db.prepare(`
      SELECT COUNT(*) as count FROM kms_file_collections fc
      JOIN kms_files f ON fc.file_id = f.id
      WHERE fc.collection_id = ? AND f.index_status = 'completed'
    `).get(collectionId) as any)?.count || 0

    const hotCount = (this.db.prepare(`
      SELECT COUNT(*) as count FROM kms_file_collections fc
      JOIN kms_files f ON fc.file_id = f.id
      WHERE fc.collection_id = ? AND f.data_tier = 'hot'
    `).get(collectionId) as any)?.count || 0

    const pendingCount = (this.db.prepare(`
      SELECT COUNT(*) as count FROM kms_file_collections fc
      JOIN kms_files f ON fc.file_id = f.id
      WHERE fc.collection_id = ? AND f.index_status = 'pending'
    `).get(collectionId) as any)?.count || 0

    // 深度处理完成数：data_tier='hot' 且有 LLM 摘要
    const deepProcessedCount = (this.db.prepare(`
      SELECT COUNT(*) as count FROM kms_file_collections fc
      JOIN kms_files f ON fc.file_id = f.id
      LEFT JOIN kms_file_summaries s ON s.file_id = f.id
      WHERE fc.collection_id = ? AND f.data_tier = 'hot' AND COALESCE(s.summary, '') != ''
    `).get(collectionId) as any)?.count || 0

    const hasSummary = !!this.db.prepare(
      'SELECT 1 FROM kms_collection_summaries WHERE collection_id = ?'
    ).get(collectionId)

    return {
      fileCount,
      indexedCount,
      hotCount,
      pendingCount,
      deepProcessedCount,
      hasSummary,
    }
  }

  getCollectionSummary(collectionId: string): any {
    return this.db.prepare(
      'SELECT * FROM kms_collection_summaries WHERE collection_id = ?'
    ).get(collectionId) as any
  }

  getCollectionSummariesByIds(collectionIds: string[]): Map<string, any> {
    const result = new Map<string, any>()
    if (collectionIds.length === 0) return result
    const placeholders = collectionIds.map(() => '?').join(',')
    const rows = this.db.prepare(
      `SELECT * FROM kms_collection_summaries WHERE collection_id IN (${placeholders})`
    ).all(...collectionIds) as any[]
    for (const row of rows) {
      result.set(row.collection_id, row)
    }
    return result
  }

  /**
   * 按自然语言 query 对合集名、描述、摘要与 key_topics 做应用层关键词打分（无向量索引）
   * 用于 kms_search 工具内部附加搜索合集摘要内容，无需向量索引
   * 返回合集元数据 + 摘要 + 主题
   */
  searchCollectionSummaries(query: string, topK: number = 3): Array<{
    collectionId: string
    collectionName: string
    description: string
    summary: string
    keyTopics: string[]
    fileCount: number
  }> {
    const normalized = query.trim().toLowerCase()
    if (!normalized) return []

    // 关键词拆分（仅按空白切分）
    const words = normalized.split(/\s+/).filter(s => s.length > 0)
    if (words.length === 0) return []

    // 一次性 JOIN 查询：合集摘要 + 合集元数据 + 文件计数
    const rows = this.db.prepare(`
      SELECT cs.collection_id, cs.summary, cs.key_topics_json,
             c.name, c.description,
             (SELECT COUNT(*) FROM kms_file_collections fc WHERE fc.collection_id = c.id) AS file_count
      FROM kms_collection_summaries cs
      JOIN kms_collections c ON cs.collection_id = c.id
    `).all() as any[]

    if (rows.length === 0) return []

    const scored = rows.map(row => {
      const summary = (row.summary || '').toLowerCase()
      const topics = (() => { try { const arr = JSON.parse(row.key_topics_json || '[]'); return Array.isArray(arr) ? arr : [] } catch { return [] } })()
      const topicsText = topics.join(' ').toLowerCase()
      const name = (row.name || '').toLowerCase()
      const desc = (row.description || '').toLowerCase()

      const haystack = `${name} ${desc} ${summary} ${topicsText}`
      let score = 0
      let matchCount = 0
      for (const word of words) {
        if (haystack.includes(word)) {
          score += word.length * 2
          matchCount++
        }
      }
      const matchRatio = matchCount / words.length
      return { row, score: score * (0.5 + matchRatio * 0.5), topics }
    }).filter(s => s.score > 0)

    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, topK).map(s => ({
      collectionId: s.row.collection_id,
      collectionName: s.row.name,
      description: s.row.description || '',
      summary: s.row.summary || '',
      keyTopics: s.topics,
      fileCount: s.row.file_count || 0,
    }))
  }

  setCollectionSummary(collectionId: string, summary: string, keyTopics: string[] = []): void {
    saveCollectionSummary(this.db, collectionId, summary, keyTopics)
  }

  deleteCollectionSummary(collectionId: string): void {
    this.db.prepare('DELETE FROM kms_collection_summaries WHERE collection_id = ?').run(collectionId)
  }

  /**
   * 清理游离文件：不再属于任何合集、且仅存在于虚拟手动目录的文件
   *
   * 背景：合集中的文件若不在任何索引目录下，其 dir_id 指向虚拟目录 __manual_files__。
   * 删除合集或从合集中移除文件时，如果该文件不再属于任何合集，则它已无实际归属，
   * 应从 kms_files、FTS5、embedding 等表中彻底清理，避免"幽灵文件"出现在搜索结果中。
   *
   * @param candidateFileIds 候选文件 ID 列表（通常是刚被解除合集关联的文件）
   */
  private cleanupOrphanFiles(candidateFileIds: string[]): void {
    if (candidateFileIds.length === 0 || !this.manualSourceDirId) return

    const searchEngine = KMSSearchEngineService.getInstance()

    for (const fileId of candidateFileIds) {
      // 检查文件是否仍在虚拟手动目录中（如果 dir_id 指向真实索引目录，则不算游离文件）
      const file = this.db.prepare(
        'SELECT dir_id FROM kms_files WHERE id = ?'
      ).get(fileId) as any
      if (!file || file.dir_id !== this.manualSourceDirId) continue

      // 检查该文件是否仍属于至少一个合集
      const stillInCollection = this.db.prepare(
        'SELECT 1 FROM kms_file_collections WHERE file_id = ? LIMIT 1'
      ).get(fileId)
      if (stillInCollection) continue

      // 游离文件：显式清理 FTS5、向量库，然后删除文件记录
      searchEngine.deleteIndexByFile(fileId)
      this.db.prepare('DELETE FROM kms_files WHERE id = ?').run(fileId)
      logger.info(`已清理游离文件: ${fileId}`)
    }
  }

  async generateCollectionSummary(collectionId: string, signal?: AbortSignal): Promise<{ summary: string; keyTopics: string[] } | { error: string }> {
    const llmConfig = this.getKmsSummaryLLMConfig()
    if (!llmConfig) {
      return { error: 'NO_LLM_PROVIDER' }
    }

    const result = await generateCollectionSummaryViaLLM(this.db, collectionId, llmConfig, signal)
    if ('summary' in result && result.summary) {
      this.setCollectionSummary(collectionId, result.summary, result.keyTopics)
    }
    return result
  }

  getKmsLLMConfigPublic(): KmsLLMConfig | null {
    return this.getKmsLLMConfig()
  }

  getKmsSummaryLLMConfigPublic(): KmsLLMConfig | null {
    return this.getKmsSummaryLLMConfig()
  }

  getKmsEmbeddingConfigPublic(): KmsEmbeddingConfig | null {
    return this.getKmsEmbeddingConfig()
  }

  private getKmsLLMConfig(): KmsLLMConfig | null {
    return resolveKmsLLMConfig()
  }

  getKmsSummaryLLMConfig(): KmsLLMConfig | null {
    return resolveKmsSummaryLLMConfig()
  }

  scanDirFiles(dirPath: string, extensions?: string[]): { files: string[]; skipped: number } {
    return KMSFileReaderService.getInstance().scanDirFiles(dirPath, extensions)
  }

  getFileParagraphs(fileId: string): any[] {
    return KMSFileReaderService.getInstance().getFileParagraphs(fileId)
  }

  getParagraphContent(paragraphId: string): { id: string; title: string; title_path: string; level: number; paragraph_index: number; content: string; summary: string | null; keywords_json: string | null; file_id: string } | null {
    return KMSFileReaderService.getInstance().getParagraphContent(paragraphId)
  }

  getFileToc(fileId: string): any[] {
    return KMSFileReaderService.getInstance().getFileToc(fileId)
  }

  getParagraphsByIds(paragraphIds: string[]): any[] {
    return KMSFileReaderService.getInstance().getParagraphsByIds(paragraphIds)
  }

  /**
   * 按文件名搜索文件（不匹配文件内容）
   * 检索引擎由 KMS 设置 fileSearch.engine 决定；Everything 不可用时自动回退内置搜索。
   */
  async searchFiles(query: string, options?: SearchOptions): Promise<SearchResult[]> {
    const trimmedQuery = query.trim()
    if (!trimmedQuery) return []
    if (this.isEverythingFileSearchEnabled()) {
      try {
        return await this.searchFilesWithEverything(trimmedQuery, options)
      } catch (err: any) {
        logger.warn(`Everything 文件搜索不可用，回退内置搜索: ${err?.message || err}`)
      }
    }
    return this.searchFilesBuiltin(trimmedQuery, options)
  }

  /** 读取文件搜索引擎设置；主库未就绪（如单测环境）时回退内置搜索 */
  private isEverythingFileSearchEnabled(): boolean {
    try {
      return readKmsSettings().fileSearch.engine === 'everything'
    } catch {
      return false
    }
  }

  /**
   * 内置文件搜索
   * 搜索范围 = 索引目录中的文件（kms_files）+ 启用的文件搜索目录中的文件（kms_search_dir_files）。
   * 文件搜索目录的文件不参与索引与全文搜索，仅按文件名/路径匹配。
   * 支持与现有搜索相同的过滤条件（dirIds, collectionIds, fileExtensions, timeRangeStart, timeRangeEnd）
   *
   * 匹配策略（优化）：
   * - 查询按空白/标点切分后逐词匹配（词间 AND），避免整句 LIKE 漏召回
   * - 单个词在任一分支无命中时降级为 OR 匹配（兼顾宽松搜索意图）
   * - LIKE 通配符按字面转义；支持对 file_path 的整句子串匹配（目录场景）
   * - 候选集截断 + JS 打分（整句命中优先于词命中数，新鲜度仅作平手排序）后排序
   */
  private searchFilesBuiltin(query: string, options?: SearchOptions): SearchResult[] {
    const startTime = Date.now()
    const trimmedQuery = query.trim()
    if (!trimmedQuery) return []
    const limit = Math.min(options?.topK ?? 200, 1000)
    // LIKE 通配符转义：用户输入含 %/_ 时按字面匹配（配合 ESCAPE '\'）
    const escapeLike = (s: string) => s.replace(/[\\%_]/g, (m) => '\\' + m)
    // LIKE 子句显式声明 ESCAPE，使 escapeLike 的反斜杠转义生效（SQLite 默认无转义字符）
    const NAME_LIKE_CLAUSE = "f.file_name LIKE ? ESCAPE '\\'"
    const PATH_LIKE_CLAUSE = "f.file_path LIKE ? ESCAPE '\\'"
    const terms = trimmedQuery.split(/[\s,，。；;：:、？?！!/\\()（）【】\[\]{}'"]+/)
      .map(s => s.trim()).filter(Boolean)
    // 分隔符组成的查询（如「，」）切分后无有效词，直接返回，避免拼出非法 `()` 子句
    if (terms.length === 0) return []
    // 与全文检索一致的 AI 排除过滤：level >= 2 的文件/目录不参与文件名搜索
    const indexExclusion = 'COALESCE(f.ai_exclusion_level, 0) < 2 AND COALESCE(d.ai_exclusion_level, 0) < 2'

    const selectColumns = `
      SELECT f.id as file_id, f.file_name, f.file_path, f.modified_time, f.file_ext
    `
    // 每个词一个 LIKE 参数；整句作为 file_path 子串匹配的额外参数
    const nameLikeParams = () => terms.map(t => `%${escapeLike(t)}%`)
    const pathLikeParams = () => [`%${escapeLike(trimmedQuery)}%`]

    const runIndexQuery = (mode: 'and' | 'or'): any[] => {
      const nameClauses = terms.map(() => NAME_LIKE_CLAUSE).join(mode === 'and' ? ' AND ' : ' OR ')
      let sql = `
        ${selectColumns}
        FROM kms_files f
        JOIN kms_index_dirs d ON d.id = f.dir_id
        WHERE (${indexExclusion}) AND ((${nameClauses}) OR ${PATH_LIKE_CLAUSE})
      `
      const params: any[] = [...nameLikeParams(), ...pathLikeParams()]
      if (options?.dirIds && options.dirIds.length > 0) {
        sql += ` AND d.id IN (${options.dirIds.map(() => '?').join(',')})`
        params.push(...options.dirIds)
      }
      if (options?.fileExtensions && options.fileExtensions.length > 0) {
        sql += ` AND f.file_ext IN (${options.fileExtensions.map(() => '?').join(',')})`
        params.push(...options.fileExtensions)
      }
      if (options?.timeRangeStart !== undefined) {
        // 前端传入毫秒，modified_time 存储为 unix 秒
        sql += ' AND f.modified_time >= ?'
        params.push(Math.floor(options.timeRangeStart / 1000))
      }
      if (options?.timeRangeEnd !== undefined) {
        sql += ' AND f.modified_time <= ?'
        params.push(Math.floor(options.timeRangeEnd / 1000))
      }
      if (options?.collectionIds && options.collectionIds.length > 0) {
        sql += ` AND f.id IN (SELECT file_id FROM kms_file_collections WHERE collection_id IN (${options.collectionIds.map(() => '?').join(',')}))`
        params.push(...options.collectionIds)
      }
      sql += ' LIMIT ?'
      params.push(limit * 3)
      return this.db.prepare(sql).all(...params) as any[]
    }

    const runSearchDirQuery = (): any[] => {
      // 文件搜索目录：始终 OR 匹配（目录浏览场景数量小、召回优先）
      const nameClauses = terms.map(() => NAME_LIKE_CLAUSE).join(' OR ')
      let sql = `
        ${selectColumns}
        FROM kms_search_dir_files f
        JOIN kms_search_dirs d ON d.id = f.dir_id
        WHERE d.enabled = 1 AND ((${nameClauses}) OR ${PATH_LIKE_CLAUSE})
      `
      const params: any[] = [...nameLikeParams(), ...pathLikeParams()]
      if (options?.fileExtensions && options.fileExtensions.length > 0) {
        sql += ` AND f.file_ext IN (${options.fileExtensions.map(() => '?').join(',')})`
        params.push(...options.fileExtensions)
      }
      if (options?.timeRangeStart !== undefined) {
        sql += ' AND f.modified_time >= ?'
        params.push(Math.floor(options.timeRangeStart / 1000))
      }
      if (options?.timeRangeEnd !== undefined) {
        sql += ' AND f.modified_time <= ?'
        params.push(Math.floor(options.timeRangeEnd / 1000))
      }
      sql += ' LIMIT ?'
      params.push(limit * 3)
      return this.db.prepare(sql).all(...params) as any[]
    }

    // 索引目录：先尝试逐词 AND 匹配（精度优先），无命中再降级 OR
    let indexRows = runIndexQuery('and')
    if (indexRows.length === 0) indexRows = runIndexQuery('or')
    // 文件搜索目录始终 OR 匹配（不参与 dirIds/collectionIds 筛选）
    const rows = [...indexRows, ...runSearchDirQuery()]

    // JS 打分：整句子串命中 > 逐词命中数；新鲜度仅作平手降序
    const seen = new Set<string>()
    const nowSec = Math.floor(Date.now() / 1000)
    const scored: Array<{ file_id: string; file_name: string; file_path: string; modified_time: number; score: number }> = []
    for (const row of rows) {
      if (seen.has(row.file_id)) continue
      seen.add(row.file_id)
      const name = String(row.file_name || '').toLowerCase()
      const pathLower = String(row.file_path || '').toLowerCase()
      const queryLower = trimmedQuery.toLowerCase()
      let hitCount = 0
      for (const term of terms) {
        const t = term.toLowerCase()
        if (name.includes(t) || pathLower.includes(t)) hitCount++
      }
      const fullPhrase = name.includes(queryLower) || pathLower.includes(queryLower)
      const base = fullPhrase ? terms.length + 1 : hitCount
      if (base === 0) continue
      const modified = Number(row.modified_time) || 0
      const freshness = Math.max(0, 1 - Math.max(0, nowSec - modified) / (365 * 86400))
      scored.push({
        file_id: row.file_id,
        file_name: row.file_name,
        file_path: row.file_path,
        modified_time: modified,
        score: base * 1000 + freshness,
      })
    }
    scored.sort((a, b) => b.score - a.score)

    logger.info(`searchFiles "${query}": ${scored.length} results, ${Date.now() - startTime}ms`)
    return scored.slice(0, limit).map(s => ({
      file_id: s.file_id,
      file_name: s.file_name,
      file_path: s.file_path,
      text: s.file_name,
      match_type: 'file_name' as SourceType,
      modified_time: s.modified_time,
    } as SearchResult))
  }

  /**
   * Everything 文件搜索
   * 范围限定在已配置的索引目录 + 启用的文件搜索目录，过滤规则与内置搜索对齐
   * （递归深度、扩展名、合集、时间范围、AI 排除、跳过目录）。
   */
  private async searchFilesWithEverything(query: string, options?: SearchOptions): Promise<SearchResult[]> {
    const startTime = Date.now()
    const limit = Math.min(options?.topK ?? 200, 1000)
    const filterExtensions = (options?.fileExtensions || [])
      .map(e => e.trim().toLowerCase().replace(/^\./, ''))
      .filter(Boolean)
    const scopes = this.getEverythingSearchScopes(options?.dirIds)
    if (scopes.length === 0) return []

    const items = await KMSEverythingService.getInstance().search(query, {
      count: limit * 3,
      scopes,
      fileExtensions: filterExtensions,
      timeRangeStart: options?.timeRangeStart,
      timeRangeEnd: options?.timeRangeEnd,
    })

    const terms = query
      .split(/[\s,，。；;：:、？?！!/\\()（）【】\[\]{}'"]+/)
      .map(s => s.trim())
      .filter(Boolean)
    if (terms.length === 0) return []

    const queryLower = query.toLowerCase()
    const nowSec = Math.floor(Date.now() / 1000)
    const excludedDirs = this.getAiExcludedDirPaths()
    const excludedFiles = this.getAiExcludedFilePaths()
    const collectionPaths = options?.collectionIds && options.collectionIds.length > 0
      ? this.getCollectionFilePathSet(options.collectionIds)
      : null
    const seen = new Set<string>()
    const scored: Array<{ file_path: string; file_name: string; modified_time: number; score: number }> = []

    for (const item of items) {
      const normalizedPath = normalizePathForCompare(item.file_path)
      if (seen.has(normalizedPath)) continue
      seen.add(normalizedPath)

      const matched = this.matchEverythingScope(scopes, normalizedPath)
      if (!matched) continue
      if (!matched.scope.recursive && matched.relativePath.includes('\\')) continue
      if (!this.isEverythingExtensionAllowed(matched.scope, item.file_ext)) continue
      if (filterExtensions.length > 0 && !filterExtensions.includes(item.file_ext)) continue
      if (options?.timeRangeStart !== undefined && item.modified_time * 1000 < options.timeRangeStart) continue
      if (options?.timeRangeEnd !== undefined && item.modified_time * 1000 > options.timeRangeEnd) continue
      if (collectionPaths && !collectionPaths.has(normalizedPath)) continue
      if (excludedFiles.has(normalizedPath)) continue
      if (excludedDirs.some(dir => normalizedPath.startsWith(dir + '\\'))) continue
      if (this.isSkippedRelativePath(matched.relativePath)) continue

      const nameLower = item.file_name.toLowerCase()
      let hitCount = 0
      for (const term of terms) {
        const t = term.toLowerCase()
        if (nameLower.includes(t) || normalizedPath.includes(t)) hitCount++
      }
      const fullPhrase = nameLower.includes(queryLower) || normalizedPath.includes(queryLower)
      const base = fullPhrase ? terms.length + 1 : hitCount
      if (base === 0) continue
      const freshness = Math.max(0, 1 - Math.max(0, nowSec - item.modified_time) / (365 * 86400))
      scored.push({
        file_path: item.file_path,
        file_name: item.file_name,
        modified_time: item.modified_time,
        score: base * 1000 + freshness,
      })
    }

    scored.sort((a, b) => b.score - a.score)
    logger.info(`searchFiles(everything) "${query}": ${scored.length} results, ${Date.now() - startTime}ms`)
    return scored.slice(0, limit).map(item => ({
      file_id: `${EVERYTHING_FILE_ID_PREFIX}${item.file_path}`,
      file_name: item.file_name,
      file_path: item.file_path,
      text: item.file_name,
      match_type: 'file_name' as SourceType,
      modified_time: item.modified_time,
    } as SearchResult))
  }

  /** 构造 Everything 搜索范围：选中的索引目录（或全部）+ 启用的文件搜索目录 */
  private getEverythingSearchScopes(dirIds?: string[]): EverythingSearchScope[] {
    const scopes: EverythingSearchScope[] = []
    const indexRows = dirIds && dirIds.length > 0
      ? this.db.prepare(
          `SELECT dir_path, recursive, file_extensions FROM kms_index_dirs WHERE id IN (${dirIds.map(() => '?').join(',')})`
        ).all(...dirIds) as any[]
      : this.db.prepare('SELECT dir_path, recursive, file_extensions FROM kms_index_dirs').all() as any[]

    for (const row of indexRows) {
      if (!row.dir_path || row.dir_path === KMSService.MANUAL_SOURCE_PATH) continue
      if (!path.isAbsolute(row.dir_path)) continue
      scopes.push({
        dirPath: row.dir_path,
        recursive: row.recursive !== 0,
        extensions: new Set(parseExtensionList(row.file_extensions)),
        allowedExtensions: SUPPORTED_EXTENSIONS,
      })
    }

    const searchRows = this.db.prepare(
      'SELECT dir_path, recursive, file_extensions FROM kms_search_dirs WHERE enabled = 1'
    ).all() as any[]
    for (const row of searchRows) {
      if (!row.dir_path || !path.isAbsolute(row.dir_path)) continue
      scopes.push({
        dirPath: row.dir_path,
        recursive: row.recursive !== 0,
        extensions: new Set(parseExtensionList(row.file_extensions)),
      })
    }
    return scopes
  }

  /** 匹配结果所属范围目录（取最长前缀），并返回相对路径（已归一化为小写） */
  private matchEverythingScope(
    scopes: EverythingSearchScope[],
    normalizedFilePath: string,
  ): { scope: EverythingSearchScope; relativePath: string } | null {
    let best: { scope: EverythingSearchScope; relativePath: string } | null = null
    for (const scope of scopes) {
      const dir = normalizePathForCompare(scope.dirPath)
      if (!normalizedFilePath.startsWith(dir + '\\')) continue
      const relativePath = normalizedFilePath.slice(dir.length + 1)
      if (!best || relativePath.length < best.relativePath.length) {
        best = { scope, relativePath }
      }
    }
    return best
  }

  private isEverythingExtensionAllowed(scope: EverythingSearchScope, ext: string): boolean {
    if (scope.allowedExtensions && !scope.allowedExtensions.has(ext)) return false
    if (scope.extensions.size > 0 && !scope.extensions.has(ext)) return false
    return true
  }

  /** 与内置扫描一致的跳过目录/临时文件过滤 */
  private isSkippedRelativePath(relativePath: string): boolean {
    const parts = relativePath.split('\\')
    const fileName = parts[parts.length - 1] || ''
    if (fileName.startsWith('~$') || fileName.startsWith('.~')) return true
    for (let i = 0; i < parts.length - 1; i++) {
      const segment = parts[i]
      if (!segment) continue
      if (CRAWLER_SKIP_DIRS.has(segment) || segment.startsWith('.')) return true
    }
    return false
  }

  private getAiExcludedDirPaths(): string[] {
    return (this.db.prepare(
      'SELECT dir_path FROM kms_index_dirs WHERE COALESCE(ai_exclusion_level, 0) >= 2'
    ).all() as any[]).map(row => normalizePathForCompare(row.dir_path))
  }

  private getAiExcludedFilePaths(): Set<string> {
    return new Set((this.db.prepare(
      'SELECT file_path FROM kms_files WHERE COALESCE(ai_exclusion_level, 0) >= 2'
    ).all() as any[]).map(row => normalizePathForCompare(row.file_path)))
  }

  private getCollectionFilePathSet(collectionIds: string[]): Set<string> {
    const rows = this.db.prepare(`
      SELECT f.file_path FROM kms_files f
      JOIN kms_file_collections c ON c.file_id = f.id
      WHERE c.collection_id IN (${collectionIds.map(() => '?').join(',')})
    `).all(...collectionIds) as any[]
    return new Set(rows.map(row => normalizePathForCompare(row.file_path)))
  }

  /** Everything 连接检测（设置页使用） */
  async testEverythingConnection(config?: { host?: string; port?: number }): Promise<EverythingTestResult> {
    return KMSEverythingService.getInstance().testConnection(config)
  }

  private async getQueryEmbeddingCached(query: string, config: KmsEmbeddingConfig): Promise<Float32Array | undefined> {
    const normalized = query.trim().toLowerCase()
    const cacheKey = `${config.providerId}\u0000${config.modelName}\u0000${normalized}`
    const cached = this.queryEmbeddingCache.get(cacheKey)
    if (cached && cached.expiresAt > Date.now()) return cached.embedding
    if (cached) this.queryEmbeddingCache.delete(cacheKey)

    const embedding = await LLMClientService.getInstance().createEmbedding(
      config.providerId,
      query,
      config.modelName
    )
    this.queryEmbeddingCache.delete(cacheKey)
    this.queryEmbeddingCache.set(cacheKey, { embedding, expiresAt: Date.now() + QUERY_EMBEDDING_CACHE_TTL })
    while (this.queryEmbeddingCache.size > QUERY_EMBEDDING_CACHE_MAX) {
      const oldest = this.queryEmbeddingCache.keys().next().value
      if (!oldest) break
      this.queryEmbeddingCache.delete(oldest)
    }
    return embedding
  }

  async search(query: string, options?: SearchOptions & { useSemantic?: boolean }): Promise<SearchResult[]> {
    const startTime = Date.now()
    const searchEngine = KMSSearchEngineService.getInstance()
    let queryEmbedding: Float32Array | undefined
    let activeEmbeddingModel: string | undefined

    if (options?.useSemantic) {
      try {
        const embStart = Date.now()
        const embConfig = this.getKmsEmbeddingConfig()
        if (embConfig) {
          queryEmbedding = await this.getQueryEmbeddingCached(query, embConfig)
          activeEmbeddingModel = embConfig.modelName
        }
        logger.info(`search embedding generated in ${Date.now() - embStart}ms`)
      } catch (err) {
        logger.warn('Failed to generate query embedding, falling back to keyword search:', err)
      }
    }

    const searchStart = Date.now()
    // 前端传入的 timeRangeStart/End 为毫秒，kms_files.modified_time 存储为 unix 秒，
    // 此处统一转换为秒，与 searchFiles 保持一致
    const normalizedOptions = options
      ? {
          ...options,
        embeddingModel: activeEmbeddingModel,
        timeRangeStart: options.timeRangeStart !== undefined ? Math.floor(options.timeRangeStart / 1000) : undefined,
        timeRangeEnd: options.timeRangeEnd !== undefined ? Math.floor(options.timeRangeEnd / 1000) : undefined,
      }
      : options
    const results = searchEngine.search(query, queryEmbedding, normalizedOptions)
    logger.info(`search engine returned ${results.length} results in ${Date.now() - searchStart}ms`)

    // 批量记录搜索命中（仅取排名靠前的有限条，避免 resultLimit 过大时大量低相关结果被计入命中计数）
    const hitFileIds = [...new Set(results.slice(0, 10).map(r => r.file_id).filter(Boolean))]
    if (hitFileIds.length > 0) {
      const crawler = KMSCrawlerService.getInstance()
      crawler.logFileAccessBatch(hitFileIds, 'search_hit')
    }

    // 记录关键词搜索频次（用于热点词检测与知识卡片自动沉淀）
    KMSKeywordStatsService.getInstance().incrementKeywordStat(query, hitFileIds)

    // 搜索后异步触发冷热数据评估（去抖，5分钟内不重复）
    // 高频命中的冷文件会自动晋升为热文件，并触发 file2md 重新解析 + LLM 摘要生成
    // 同时评估知识卡片：热点词达到阈值时自动沉淀卡片，过期卡片自动刷新
    this.evaluateAndPromote(false).catch((err: any) => {
      logger.warn('Post-search evaluateAndPromote failed:', err?.message || err)
    })
    KMSKnowledgeCardService.getInstance().evaluateCards(false).catch((err: any) => {
      logger.warn('Post-search evaluateCards failed:', err?.message || err)
    })

    logger.info(`search "${query}" total: ${results.length} results, ${Date.now() - startTime}ms`)
    return results
  }

  /**
   * 评估冷热数据层级，并对晋升的冷文件自动执行热数据处理
   *
   * 委托至 KMSIndexManagerService.evaluateAndPromote，供搜索流程（普通搜索 & AI 智能检索）
   * 在记录命中后统一触发冷热晋升评估。
   *
   * @param force 是否强制评估（忽略去抖间隔）。索引流程结束后传 true；
   *              搜索触发的评估传 false，受 MIN_EVALUATION_INTERVAL_MS 去抖控制
   */
  async evaluateAndPromote(force: boolean = false): Promise<void> {
    await KMSIndexManagerService.getInstance().evaluateAndPromote(force)
    // 索引流程结束后（force=true）同步评估知识卡片：刷新过期卡片 + 归档旧卡片
    if (force) {
      KMSKnowledgeCardService.getInstance().evaluateCards(true).catch((err: any) => {
        logger.warn('Post-index evaluateCards failed:', err?.message || err)
      })
    }
  }

  private getKmsEmbeddingConfig(): KmsEmbeddingConfig | null {
    return resolveKmsEmbeddingConfig()
  }

  async getFileContent(fileId: string, options?: { paragraphId?: string; startOffset?: number; endOffset?: number; startLine?: number; maxChars?: number }): Promise<string> {
    return KMSFileReaderService.getInstance().getFileContent(fileId, options)
  }

  getFileSummary(fileId: string): any {
    return KMSFileReaderService.getInstance().getFileSummary(fileId)
  }

  async getFileFullContent(fileId: string): Promise<{ content: string; fileName: string; filePath: string; truncated: boolean }> {
    // Everything 搜索结果可能不在索引库中，file_id 携带真实路径
    if (fileId.startsWith(EVERYTHING_FILE_ID_PREFIX)) {
      const filePath = fileId.slice(EVERYTHING_FILE_ID_PREFIX.length)
      const indexed = this.db.prepare('SELECT id FROM kms_files WHERE file_path = ?').get(filePath) as any
      if (indexed) return KMSFileReaderService.getInstance().getFileFullContent(indexed.id)
      return this.readFileContentByPath(filePath)
    }
    try {
      return await KMSFileReaderService.getInstance().getFileFullContent(fileId)
    } catch (err) {
      // 文件搜索目录的文件不在 kms_files 索引管线中，直接从磁盘读取（供预览）
      const row = this.db.prepare('SELECT * FROM kms_search_dir_files WHERE id = ?').get(fileId) as any
      if (!row) throw err
      return this.readFileContentByPath(row.file_path, row.file_name)
    }
  }

  private async readFileContentByPath(filePath: string, fileName?: string): Promise<{ content: string; fileName: string; filePath: string; truncated: boolean }> {
    const MAX_CONTENT_CHARS = 5_000_000
    let content = ''
    try {
      content = await fsp.readFile(filePath, 'utf8')
    } catch {
      content = ''
    }
    const truncated = content.length > MAX_CONTENT_CHARS
    return {
      content: truncated ? content.substring(0, MAX_CONTENT_CHARS) : content,
      fileName: fileName || path.basename(filePath),
      filePath,
      truncated,
    }
  }

  async buildFullIndex(providerId?: string, withEmbedding: boolean = true, resetHotData: boolean = false): Promise<void> {
    if (!providerId) {
      const llmConfig = this.getKmsLLMConfig()
      providerId = llmConfig?.providerId
    }
    const workerClient = KMSIndexWorkerClientService.getInstance()
    await workerClient.runTask(
      'buildFull',
      [providerId, withEmbedding, resetHotData],
      async () => {
        const indexManager = KMSIndexManagerService.getInstance()
        await indexManager.buildFullIndex(providerId, (progress) => {
          this.notifyProgress(progress)
        }, withEmbedding, resetHotData)
      },
    )
  }

  async incrementalIndex(providerId?: string, withEmbedding: boolean = true): Promise<void> {
    if (!providerId) {
      const llmConfig = this.getKmsLLMConfig()
      providerId = llmConfig?.providerId
    }
    const workerClient = KMSIndexWorkerClientService.getInstance()
    await workerClient.runTask(
      'incremental',
      [providerId, withEmbedding],
      async () => {
        const indexManager = KMSIndexManagerService.getInstance()
        await indexManager.incrementalIndex(providerId, (progress) => {
          this.notifyProgress(progress)
        }, withEmbedding)
      },
    )
  }

  async rebuildDirIndex(dirId: string, providerId?: string, withEmbedding: boolean = true, resetHotData: boolean = false, embeddingOnly: boolean = false): Promise<void> {
    if (!providerId) {
      const llmConfig = this.getKmsLLMConfig()
      providerId = llmConfig?.providerId
    }
    const workerClient = KMSIndexWorkerClientService.getInstance()
    await workerClient.runTask(
      'rebuildDir',
      [dirId, providerId, withEmbedding, resetHotData, embeddingOnly],
      async () => {
        const indexManager = KMSIndexManagerService.getInstance()
        await indexManager.rebuildDirIndex(dirId, providerId, (progress) => {
          this.notifyProgress(progress)
        }, withEmbedding, resetHotData, embeddingOnly)
      },
    )
  }

  async processCollectionDeep(collectionId: string, incremental: boolean = true): Promise<{ fileProcessed: number; summaryGenerated: boolean; embeddingGenerated: boolean; error?: string }> {
    const workerClient = KMSIndexWorkerClientService.getInstance()
    return await workerClient.runTask(
      'processCollectionDeep',
      [collectionId, incremental],
      async () => {
        const indexManager = KMSIndexManagerService.getInstance()
        return await indexManager.processCollectionDeep(collectionId, (progress) => {
          this.notifyProgress(progress)
        }, incremental)
      },
    )
  }

  async processSingleFileDeep(fileId: string, collectionId?: string): Promise<{ success: boolean; error?: string }> {
    const workerClient = KMSIndexWorkerClientService.getInstance()
    return await workerClient.runTask(
      'processSingleFileDeep',
      [fileId, collectionId],
      async () => {
        const indexManager = KMSIndexManagerService.getInstance()
        return await indexManager.processSingleFileDeep(fileId, collectionId, (progress) => {
          this.notifyProgress(progress)
        })
      },
    )
  }

  cancelSingleFileDeepProcess(): void {
    KMSIndexWorkerClientService.getInstance().cancelCollectionDeepProcess()
    KMSIndexManagerService.getInstance().cancelCollectionDeepProcess()
  }

  cancelCollectionDeepProcess(): void {
    // 优先取消 Worker 中的任务；同时取消主线程降级路径（如果有）
    KMSIndexWorkerClientService.getInstance().cancelCollectionDeepProcess()
    KMSIndexManagerService.getInstance().cancelCollectionDeepProcess()
  }

  async generateDirSummaryManual(dirId: string): Promise<{ success: boolean; error?: string }> {
    return KMSIndexManagerService.getInstance().generateDirSummaryManual(dirId)
  }

  async generateFileSummaryManual(fileId: string): Promise<{ success: boolean; error?: string }> {
    return KMSIndexManagerService.getInstance().generateFileSummaryManual(fileId)
  }

  async rebuildFileIndex(fileId: string): Promise<{ success: boolean; error?: string }> {
    try {
      const searchEngine = KMSSearchEngineService.getInstance()
      const crawler = KMSCrawlerService.getInstance()
      searchEngine.deleteIndexByFile(fileId)
      crawler.updateFileStatus(fileId, 'pending')
      // 异步触发增量索引（通过 Worker 路由，避免阻塞 UI）
      this.incrementalIndex().catch((err: any) => {
        logger.error('Auto incrementalIndex after file rebuild failed:', err?.message || err)
      })
      return { success: true }
    } catch (err: any) {
      logger.error('rebuildFileIndex failed:', err?.message || err)
      return { success: false, error: err?.message || 'UNKNOWN' }
    }
  }

  cancelIndexing(): void {
    // 优先取消 Worker 中的任务；同时取消主线程降级路径（如果有）
    KMSIndexWorkerClientService.getInstance().cancelIndexing()
    KMSIndexManagerService.getInstance().cancelIndexing()
    // 同步取消自动索引检查（"立即检查" 触发的索引任务有独立的 AbortController）
    KMSAutoIndexService.getInstance().cancelCurrentRun()
  }

  getStats(): any {
    const crawler = KMSCrawlerService.getInstance()
    const searchEngine = KMSSearchEngineService.getInstance()

    const fileStats = crawler.getFileStats()
    const indexStats = searchEngine.getIndexStats()
    const dirCount = (this.db.prepare('SELECT COUNT(*) as count FROM kms_index_dirs WHERE dir_path != ?').get(KMSService.MANUAL_SOURCE_PATH) as any)?.count || 0
    const enabledDirCount = (this.db.prepare('SELECT COUNT(*) as count FROM kms_index_dirs WHERE enabled = 1 AND dir_path != ?').get(KMSService.MANUAL_SOURCE_PATH) as any)?.count || 0
    const collectionCount = (this.db.prepare('SELECT COUNT(*) as count FROM kms_collections').get() as any)?.count || 0

    return {
      dirs: { total: dirCount, enabled: enabledDirCount },
      collections: { total: collectionCount },
      files: fileStats,
      index: indexStats,
    }
  }

  getDatabaseStats(): any {
    return KMSDatabaseService.getInstance().getDatabaseStats()
  }

  getIndexDiagnostics(): any {
    return KMSDatabaseService.getInstance().getIndexDiagnostics()
  }

  backfillContentVersions(limit: number = 1000): { processed: number; versions: number } {
    return KMSContentVersionService.getInstance().backfillBatch(limit)
  }

  getContentVersionStats() {
    return KMSContentVersionService.getInstance().getStats()
  }

  setFileAiExclusion(fileId: string, level: 0 | 1 | 2): void {
    this.db.prepare('UPDATE kms_files SET ai_exclusion_level = ?, updated_at = unixepoch() WHERE id = ?').run(level, fileId)
    if (level >= 2) KMSSearchEngineService.getInstance().deleteEmbeddingsByFilesPublic([fileId])
  }

  setIndexDirAiExclusion(dirId: string, level: 0 | 1 | 2): void {
    this.db.prepare('UPDATE kms_index_dirs SET ai_exclusion_level = ?, updated_at = unixepoch() WHERE id = ?').run(level, dirId)
    if (level >= 2) {
      const ids = (this.db.prepare('SELECT id FROM kms_files WHERE dir_id = ?').all(dirId) as any[]).map(r => r.id)
      KMSSearchEngineService.getInstance().deleteEmbeddingsByFilesPublic(ids)
    }
  }

  /**
   * 列出设置了 AI 排除级别的文件与目录（敏感内容 UI）。
   * 传入 dirId 时仅返回该目录的排除文件与该目录当前级别（含 0 级）。
   */
  listAiExclusions(dirId?: string): {
    files: Array<{ id: string; fileName: string; filePath: string; level: number }>
    dirs: Array<{ id: string; name: string; dirPath: string; level: number }>
  } {
    const files = dirId
      ? this.db.prepare(`
          SELECT id, file_name, file_path, ai_exclusion_level AS level
          FROM kms_files WHERE ai_exclusion_level > 0 AND dir_id = ?
          ORDER BY ai_exclusion_level DESC, updated_at DESC LIMIT 500
        `).all(dirId) as any[]
      : this.db.prepare(`
          SELECT id, file_name, file_path, ai_exclusion_level AS level
          FROM kms_files WHERE ai_exclusion_level > 0
          ORDER BY ai_exclusion_level DESC, updated_at DESC LIMIT 500
        `).all() as any[]
    const dirs = dirId
      ? this.db.prepare(`
          SELECT id, display_name, dir_path, ai_exclusion_level AS level
          FROM kms_index_dirs WHERE id = ?
        `).all(dirId) as any[]
      : this.db.prepare(`
          SELECT id, display_name, dir_path, ai_exclusion_level AS level
          FROM kms_index_dirs WHERE ai_exclusion_level > 0
          ORDER BY ai_exclusion_level DESC LIMIT 100
        `).all() as any[]
    return {
      files: files.map(r => ({ id: r.id, fileName: r.file_name, filePath: r.file_path, level: r.level })),
      dirs: dirs.map(r => ({ id: r.id, name: r.display_name || r.dir_path, dirPath: r.dir_path, level: r.level })),
    }
  }

  /** 物理删除已归档冷向量 */
  purgeArchivedColdVectors(): { purged: number; stillArchived: number } {
    const engine = KMSSearchEngineService.getInstance()
    const purged = engine.purgeArchivedVectors()
    return { purged, stillArchived: engine.getArchivedVectorCount() }
  }

  cleanupDatabase(): any {
    const result = KMSDatabaseService.getInstance().cleanupDatabase()
    // 清理后缓存可能失效，主动刷新
    KMSSearchEngineService.getInstance().invalidateCache()
    return result
  }

  getKmsSettings(): KmsSettings {
    return readKmsSettings()
  }

  setKmsSettings(params: any): void {
    writeKmsSettings(params)
    if (params.autoIndex !== undefined) {
      const config: AutoIndexConfig = {
        enabled: !!params.autoIndex.enabled,
        intervalMinutes: Math.max(1, Math.min(1440, params.autoIndex.intervalMinutes ?? 1)),
        stableThresholdMinutes: Math.max(0, Math.min(1440, params.autoIndex.stableThresholdMinutes ?? 5)),
      }
      KMSIndexManagerService.getInstance().startAutoIndex(config)
    }
  }

  initAutoIndex(): void {
    const settings = this.getKmsSettings()
    const config: AutoIndexConfig = settings.autoIndex || { enabled: false, intervalMinutes: 1, stableThresholdMinutes: 5 }
    KMSIndexManagerService.getInstance().startAutoIndex(config)
  }

  getAutoIndexStatus(): AutoIndexStatus {
    return KMSIndexManagerService.getInstance().getAutoIndexStatus()
  }

  async runAutoIndexCheckNow(): Promise<void> {
    await KMSIndexManagerService.getInstance().runAutoIndexCheck()
  }

  getDirSummaries(): any[] {
    return this.db.prepare(`
      SELECT ds.dir_id, ds.dir_path, ds.summary, ds.file_count, ds.keywords_json, ds.updated_at,
             d.display_name, d.enabled
      FROM kms_dir_summaries ds
      LEFT JOIN kms_index_dirs d ON d.id = ds.dir_id
      ORDER BY ds.updated_at DESC
    `).all() as any[]
  }

  getFileSummaries(params?: { dirId?: string; collectionId?: string; dataTier?: string; indexStatus?: string; keyword?: string; page?: number; pageSize?: number }): { items: any[]; total: number } {
    const page = params?.page || 1
    const pageSize = params?.pageSize || 20
    const offset = (page - 1) * pageSize

    // 不再过滤 __manual_files__ 虚拟目录：手动添加到合集的文件也应在知识视图中可见
    let whereClause = 'WHERE 1=1'
    const sqlParams: any[] = []

    if (params?.dirId) {
      whereClause += ' AND f.dir_id = ?'
      sqlParams.push(params.dirId)
    }
    if (params?.collectionId) {
      whereClause += ' AND f.id IN (SELECT file_id FROM kms_file_collections WHERE collection_id = ?)'
      sqlParams.push(params.collectionId)
    }
    if (params?.dataTier) {
      whereClause += ' AND f.data_tier = ?'
      sqlParams.push(params.dataTier)
    }
    if (params?.indexStatus) {
      whereClause += ' AND f.index_status = ?'
      sqlParams.push(params.indexStatus)
    }
    if (params?.keyword) {
      whereClause += ' AND (f.file_name LIKE ? OR s.light_summary LIKE ? OR s.summary LIKE ?)'
      const kw = `%${params.keyword}%`
      sqlParams.push(kw, kw, kw)
    }

    const total = (this.db.prepare(
      `SELECT COUNT(*) as count FROM kms_files f LEFT JOIN kms_file_summaries s ON s.file_id = f.id ${whereClause}`
    ).get(...sqlParams) as any)?.count || 0

    // kms_embeddings 已迁移到独立的向量库，跨库无法 JOIN/EXISTS。
    // 先从向量库加载所有有 embedding 的 file_id 集合，再在应用层标记 has_embedding。
    // 使用 60 秒 TTL 缓存避免每次翻页都全量扫描向量库。
    const vectorDb = KMSDatabaseService.getInstance().getVectorDb()
    let embeddedFileIds: Set<string>
    if (_embeddedFileIdsCache && Date.now() - _embeddedFileIdsCacheTime < EMBEDDED_FILE_IDS_CACHE_TTL) {
      embeddedFileIds = _embeddedFileIdsCache
    } else {
      embeddedFileIds = new Set()
      try {
        const rows = vectorDb.prepare('SELECT DISTINCT file_id FROM kms_embeddings').all() as any[]
        embeddedFileIds = new Set(rows.map(r => r.file_id))
        _embeddedFileIdsCache = embeddedFileIds
        _embeddedFileIdsCacheTime = Date.now()
      } catch (err: any) {
        logger.warn('加载向量库 file_id 集合失败:', err?.message || err)
      }
    }

    const items = this.db.prepare(`
      SELECT f.id, f.file_name, f.file_path, f.file_ext, f.file_size, f.data_tier,
             f.index_status, f.modified_time, f.updated_at,
             COALESCE(s.summary, '') as summary,
             COALESCE(s.light_summary, '') as light_summary,
             COALESCE(s.preview_text, '') as preview_text,
             COALESCE(s.keywords_json, '[]') as keywords_json,
             COALESCE(s.main_topics_json, '[]') as main_topics_json,
             d.display_name as dir_name,
             d.dir_path as dir_path
      FROM kms_files f
      LEFT JOIN kms_file_summaries s ON s.file_id = f.id
      LEFT JOIN kms_index_dirs d ON d.id = f.dir_id
      ${whereClause}
      ORDER BY f.updated_at DESC
      LIMIT ? OFFSET ?
    `).all(...sqlParams, pageSize, offset) as any[]

    for (const item of items) {
      item.has_embedding = embeddedFileIds.has(item.id) ? 1 : 0
    }

    return { items, total }
  }

  /**
   * 记录搜索历史（相同 query 去重：更新已有记录而非重复插入）
   */
  recordSearchHistory(params: {
    query: string
    searchMode: string
    resultCount: number
    filters?: any
  }): void {
    KMSSearchHistoryService.getInstance().recordSearchHistory(params)
  }

  /**
   * 获取搜索历史列表
   */
  getSearchHistory(params?: { limit?: number; searchMode?: string }): any[] {
    return KMSSearchHistoryService.getInstance().getSearchHistory(params)
  }

  /**
   * 清空搜索历史
   */
  clearSearchHistory(searchMode?: string): void {
    KMSSearchHistoryService.getInstance().clearSearchHistory(searchMode)
  }

  /**
   * 删除单条搜索历史
   */
  deleteSearchHistory(id: string): void {
    KMSSearchHistoryService.getInstance().deleteSearchHistory(id)
  }

  // ==================== 知识卡片 ====================

  getKeywordStats(params?: { limit?: number; minCount?: number; recentDays?: number }): any[] {
    return KMSKeywordStatsService.getInstance().getKeywordStats(params)
  }

  getKnowledgeCards(params?: {
    status?: 'active' | 'stale' | 'archived' | 'disabled'
    keyword?: string
    pinnedOnly?: boolean
    limit?: number
    offset?: number
  }): { cards: any[]; total: number } {
    return KMSKnowledgeCardService.getInstance().listCards(params)
  }

  getKnowledgeCard(id: string): any | null {
    return KMSKnowledgeCardService.getInstance().getCard(id)
  }

  async generateKnowledgeCard(keyword: string, displayKeyword?: string, options?: { onProgress?: (step: any) => void; requirement?: string }): Promise<{ success: boolean; card?: any; error?: string }> {
    return KMSKnowledgeCardService.getInstance().generateCard(keyword, displayKeyword, options)
  }

  async refreshKnowledgeCard(id: string, signal?: AbortSignal, options?: { onProgress?: (step: any) => void }): Promise<{ success: boolean; card?: any; error?: string }> {
    return KMSKnowledgeCardService.getInstance().refreshCard(id, signal, options)
  }

  updateKnowledgeCard(params: { id: string; summary?: string; keyPoints?: any[]; requirement?: string; pinned?: boolean }): { success: boolean; error?: string } {
    return KMSKnowledgeCardService.getInstance().updateCard(params)
  }

  deleteKnowledgeCard(id: string): void {
    KMSKnowledgeCardService.getInstance().deleteCard(id)
  }

  disableKnowledgeCard(id: string): void {
    KMSKnowledgeCardService.getInstance().disableCard(id)
  }

  enableKnowledgeCard(id: string): void {
    KMSKnowledgeCardService.getInstance().enableCard(id)
  }

  pinKnowledgeCard(id: string, pinned: boolean): void {
    KMSKnowledgeCardService.getInstance().pinCard(id, pinned)
  }

  async searchKnowledgeCards(query: string, topK?: number): Promise<any[]> {
    return KMSKnowledgeCardService.getInstance().searchCards(query, topK || 3)
  }

  // ==================== 停用词管理 ====================

  getStopWords(params?: { source?: 'manual' | 'auto_idf'; limit?: number; offset?: number }): { words: any[]; total: number } {
    return KMSStopWordsService.getInstance().listStopWords(params)
  }

  addStopWord(word: string): { success: boolean; error?: string } {
    return KMSStopWordsService.getInstance().addStopWord(word, 'manual')
  }

  deleteStopWord(id: string): void {
    KMSStopWordsService.getInstance().deleteStopWord(id)
  }

  clearAutoStopWords(): number {
    return KMSStopWordsService.getInstance().clearAutoStopWords()
  }

  onProgress(listener: (progress: IndexProgress) => void): () => void {
    this.progressListeners.add(listener)
    return () => this.progressListeners.delete(listener)
  }

  /**
   * 推送一条错误进度到前端。
   * 用于 fire-and-forget IPC（ipcMain.on）在操作失败时通知 UI，
   * 避免 release 下错误被静默吞掉导致界面永久卡在"索引中"。
   */
  notifyIndexError(message: string, extras?: Partial<IndexProgress>): void {
    this.notifyProgress({
      phase: 'error',
      current: 0,
      total: 0,
      message,
      ...extras,
    })
  }

  private notifyProgress(progress: IndexProgress): void {
    const isTerminal = progress.phase === 'done' || progress.phase === 'error'

    if (isTerminal) {
      // 终止阶段：取消待刷定时器，立即下发，保证 UI 及时感知完成/取消/错误
      if (this.progressFlushTimer) {
        clearTimeout(this.progressFlushTimer)
        this.progressFlushTimer = null
      }
      this.pendingProgress = null
      this.lastProgressNotifyAt = Date.now()
      this.dispatchProgress(progress)
      return
    }

    const now = Date.now()
    if (now - this.lastProgressNotifyAt >= KMSService.PROGRESS_THROTTLE_MS) {
      // 已过节流窗口：立即下发
      if (this.progressFlushTimer) {
        clearTimeout(this.progressFlushTimer)
        this.progressFlushTimer = null
      }
      this.pendingProgress = null
      this.lastProgressNotifyAt = now
      this.dispatchProgress(progress)
    } else {
      // 节流窗口内：缓存最新进度，安排定时刷新（只保留一个 timer）
      this.pendingProgress = progress
      if (!this.progressFlushTimer) {
        const delay = KMSService.PROGRESS_THROTTLE_MS - (now - this.lastProgressNotifyAt)
        this.progressFlushTimer = setTimeout(() => {
          this.progressFlushTimer = null
          if (this.pendingProgress) {
            const pending = this.pendingProgress
            this.pendingProgress = null
            this.lastProgressNotifyAt = Date.now()
            this.dispatchProgress(pending)
          }
        }, Math.max(50, delay))
      }
    }
  }

  private dispatchProgress(progress: IndexProgress): void {
    for (const listener of this.progressListeners) {
      try {
        listener(progress)
      } catch (error) {
        logger.warn('KMS progress listener threw an error', error)
      }
    }
  }
}

export default KMSService
