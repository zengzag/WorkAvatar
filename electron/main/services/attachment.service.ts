import * as fs from 'fs'
import * as path from 'path'
import * as crypto from 'crypto'
import PathService from './path.service'
import DatabaseService from './database.service'
import { createLogger } from './logger'

const logger = createLogger('AttachmentService')

/**
 * 对话图片附件存储：base64 data URL 落盘为文件（hash 去重），
 * 消息里只存 `wa-attachment://local/<sha256>.<ext>` 引用。
 * 文件实际位于 <dataDir>/attachments/<hash 前 2 位>/<sha256>.<ext>。
 *
 * ============================================================================
 * 【WA-COMPAT:legacy-base64-migration】旧版本兼容标记（整组逻辑可整体移除）
 * ----------------------------------------------------------------------------
 * 本服务包含一段向下兼容逻辑：迁移历史版本直接内嵌到 messages_json 的
 * base64 图片（data:image/...）为附件文件引用。涉及：
 *   1. LEGACY_MIGRATION_FLAG（settings KV 一次性完成标记）
 *   2. migrateExistingDataUrls()（逐行迁移）
 *   3. collectAttachmentRefs/replaceDataUrlsWithRefs 中对 "wa-attachment://" /
 *      "data:image/" 前缀的识别（collectAllRefs/migrate 的 LIKE 扫描）
 *   4. DATA_URL_PATTERN 兜底解析 data URL（渲染端新图已全部是引用）
 * 后续版本确认无存量 base64 数据残留（LEGACY_MIGRATION_FLAG 已全量下发）
 * 后，搜索标记 "WA-COMPAT:legacy-base64-migration" 即可定位并整体删除上述
 * 代码与该 settings 键。parseImageDataUrl 对 data URL 的常规支持不属于本
 * 兼容范围，勿一并删除。
 * ============================================================================
 */
export const ATTACHMENT_REF_PATTERN = /^wa-attachment:\/\/local\/([a-f0-9]{64})\.(png|jpg|jpeg|gif|bmp|webp|tiff|svg)$/

const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/webp': 'webp',
  'image/tiff': 'tiff',
  'image/svg+xml': 'svg',
}

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  bmp: 'image/bmp',
  webp: 'image/webp',
  tiff: 'image/tiff',
  svg: 'image/svg+xml',
}

const DATA_URL_PATTERN = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/
const MAX_SAVE_BYTES = 12 * 1024 * 1024
/** 单文件最大 data URL 字符长度（迁移上限，超出跳过保留原文） */
const MAX_DATA_URL_CHARS = 18 * 1024 * 1024
const LRU_MAX_BYTES = 32 * 1024 * 1024
/** GC 保护：24 小时内新落盘的附件不清理（防止误删未发送的草稿附件、跨会话竞争） */
const PRUNE_MIN_AGE_MS = 24 * 60 * 60 * 1000

/** LLM 变体：长边上限（对齐 Claude 视觉上限，避免 provider 再次降采样） */
const LLM_IMAGE_MAX_EDGE = 1568
/** LLM 变体：总像素上限（约 1.15MP，覆盖主流视觉模型的有效分辨率） */
const LLM_IMAGE_MAX_PIXELS = 1_150_000
/** LLM 变体 WebP 质量：界面截图 q80 仍可辨认小字，体积通常为原 PNG 的 1/5~1/10 */
const LLM_IMAGE_WEBP_QUALITY = 80
/** 小于该体积不重编码，避免小图/已压缩图白忙或变大 */
const LLM_IMAGE_SKIP_BYTES = 64 * 1024
/** 变体并发上限：避免一次发送大量历史图时压缩任务打满 CPU */
const LLM_IMAGE_MAX_CONCURRENCY = 2
const LLM_VARIANT_EXT = 'webp'
const LLM_VARIANT_PATTERN = /^([a-f0-9]{64})\.llm\.(webp|jpg|jpeg|png)$/

export interface ResolvedAttachment {
  mimeType: string
  base64: string
}

/** 深度遍历消息结构，收集全部 wa-attachment:// 引用 */
export function collectAttachmentRefs(value: any, out: Set<string> = new Set()): Set<string> {
  const walk = (v: any): void => {
    if (typeof v === 'string') {
      if (v.startsWith('wa-attachment://')) out.add(v)
    } else if (Array.isArray(v)) {
      for (const item of v) walk(item)
    } else if (v && typeof v === 'object') {
      for (const key of Object.keys(v)) walk(v[key])
    }
  }
  walk(value)
  return out
}

/** 深度遍历并把 data:image base64 字符串替换为附件引用；返回是否发生替换 */
export function replaceDataUrlsWithRefs(value: any): { value: any; changed: boolean } {
  if (typeof value === 'string') {
    if (value.startsWith('data:image/') && value.length <= MAX_DATA_URL_CHARS && DATA_URL_PATTERN.test(value)) {
      const ref = AttachmentService.getInstance().saveDataUrl(value)
      if (ref) return { value: ref, changed: true }
    }
    return { value, changed: false }
  }
  if (Array.isArray(value)) {
    let changed = false
    const next = value.map(item => {
      const r = replaceDataUrlsWithRefs(item)
      changed = changed || r.changed
      return r.value
    })
    return changed ? { value: next, changed } : { value, changed: false }
  }
  if (value && typeof value === 'object') {
    let changed = false
    const next: Record<string, any> = {}
    for (const key of Object.keys(value)) {
      const r = replaceDataUrlsWithRefs(value[key])
      next[key] = r.value
      changed = changed || r.changed
    }
    return changed ? { value: next, changed } : { value, changed: false }
  }
  return { value, changed: false }
}

/** 日志用图片描述：不写入 base64 内容，只保留附件文件路径 / HTTP URL / data URL 的 MIME 与大小 */
export function describeImageForLog(source?: string | null): string {
  if (!source) return '[image]'
  if (source.startsWith('wa-attachment://')) {
    try {
      const filePath = AttachmentService.getInstance().getFilePathFromRef(source)
      if (filePath) return `[image: ${filePath}]`
    } catch { /* 日志场景不因路径解析失败中断 */ }
    return `[image: ${source}]`
  }
  const match = /^data:(image\/[a-zA-Z+.-]+);base64,/.exec(source)
  if (match) {
    const base64 = source.slice(source.indexOf(',') + 1)
    const kb = Math.max(1, Math.round(Buffer.byteLength(base64, 'base64') / 1024))
    return `[image: ${match[1]}, ${kb}KB]`
  }
  return `[image: ${source}]`
}

class AttachmentService {
  private static instance: AttachmentService
  /** 【WA-COMPAT:legacy-base64-migration】旧版本存量 base64 迁移完成标记（settings KV，迁移成功后置位，后续版本稳定后连同本段兼容逻辑一并移除） */
  private static readonly LEGACY_MIGRATION_FLAG = 'attachment_legacy_base64_migrated'
  /** 本次会话内新落盘的引用：GC 不得删除（可能尚在输入框/草稿中未持久化） */
  private sessionSaved = new Set<string>()
  /** 引用 → 文件内容 LRU 缓存（LLM 每轮请求都要读历史图片） */
  private cache = new Map<string, Buffer>()
  private cacheBytes = 0
  /** 变体生成中的任务：同一 hash 只跑一次 */
  private variantTasks = new Map<string, Promise<void>>()
  private variantRunning = 0
  private variantWaiters: Array<() => void> = []
  private orphanPruneTimer: NodeJS.Timeout | null = null
  /** 删除会话后待清理的附件引用（合并后延迟执行，避免拖慢删除 IPC） */
  private pendingPruneRefs = new Set<string>()
  private pruneRefsTimer: NodeJS.Timeout | null = null
  private prunning = false

  static getInstance(): AttachmentService {
    if (!AttachmentService.instance) {
      AttachmentService.instance = new AttachmentService()
    }
    return AttachmentService.instance
  }

  private getDir(): string {
    return PathService.getInstance().getAttachmentsDir()
  }

  private filePathFor(hash: string, ext: string): string {
    // ext 入参可能是 '.png' 或 'png' 两种形态，统一去掉前导点
    const normalized = ext.replace(/^\./, '')
    return path.join(this.getDir(), hash.slice(0, 2), `${hash}.${normalized}`)
  }

  /** 解析引用对应的磁盘文件路径；非法引用返回 null */
  getFilePathFromRef(ref: string): string | null {
    const match = ATTACHMENT_REF_PATTERN.exec(ref)
    if (!match) return null
    return this.filePathFor(match[1], match[2])
  }

  /** 引用对应的 LLM 压缩变体路径；非法引用 / SVG 返回 null */
  getLlmVariantPathFromRef(ref: string): string | null {
    const match = ATTACHMENT_REF_PATTERN.exec(ref)
    if (!match || match[2] === 'svg') return null
    return this.variantPathFor(match[1])
  }

  private variantPathFor(hash: string): string {
    return path.join(this.getDir(), hash.slice(0, 2), `${hash}.llm.${LLM_VARIANT_EXT}`)
  }

  /** 按 key 读取并维护 LRU；文件不存在返回 null */
  private getCachedBuffer(key: string, filePath: string): Buffer | null {
    let buffer = this.cache.get(key)
    if (buffer) {
      // LRU 触碰
      this.cache.delete(key)
      this.cache.set(key, buffer)
      return buffer
    }
    if (!fs.existsSync(filePath)) return null
    buffer = fs.readFileSync(filePath)
    this.cache.set(key, buffer)
    this.cacheBytes += buffer.length
    while (this.cacheBytes > LRU_MAX_BYTES && this.cache.size > 1) {
      const oldest = this.cache.keys().next().value as string
      const oldestBuf = this.cache.get(oldest)
      this.cache.delete(oldest)
      this.cacheBytes -= oldestBuf?.length || 0
    }
    return buffer
  }

  /** 生成 LLM 专用变体：长边/像素受限 + WebP 重编码；原图保留给界面/复制/导出。
   *  失败、格式不支持或压缩后反而更大时静默回退原图。 */
  private async compressLlmVariant(ref: string): Promise<void> {
    const match = ATTACHMENT_REF_PATTERN.exec(ref)
    if (!match) return
    const [, hash, ext] = match
    if (ext === 'svg') return
    const variantPath = this.variantPathFor(hash)
    if (fs.existsSync(variantPath)) return
    const originalPath = this.filePathFor(hash, ext)
    if (!fs.existsSync(originalPath)) return

    const original = await fs.promises.readFile(originalPath)
    if (original.length <= LLM_IMAGE_SKIP_BYTES) return

    const sharpMod = await import('sharp')
    const sharp = (sharpMod as unknown as { default: (input: Buffer, options?: any) => any }).default
    const meta = await sharp(original, { animated: false, failOn: 'none' }).metadata()
    const rawWidth = Number(meta?.width) || 0
    const rawHeight = Number(meta?.height) || 0
    if (rawWidth <= 0 || rawHeight <= 0) return
    // EXIF 方向 5-8 表示旋转 90°，旋转后宽高互换
    const rotated = Number(meta?.orientation) >= 5
    const width = rotated ? rawHeight : rawWidth
    const height = rotated ? rawWidth : rawHeight
    const scale = Math.min(
      1,
      LLM_IMAGE_MAX_EDGE / Math.max(width, height),
      Math.sqrt(LLM_IMAGE_MAX_PIXELS / (width * height)),
    )

    let pipeline = sharp(original, { animated: false, failOn: 'none' }).rotate()
    if (scale < 1) {
      pipeline = pipeline.resize({
        width: Math.max(1, Math.floor(width * scale)),
        height: Math.max(1, Math.floor(height * scale)),
        fit: 'inside',
        withoutEnlargement: true,
      })
    }
    const compressed = await pipeline.webp({ quality: LLM_IMAGE_WEBP_QUALITY, effort: 4 }).toBuffer()
    if (!compressed || compressed.length === 0 || compressed.length >= original.length * 0.95) return

    const dir = path.dirname(variantPath)
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    const tmpPath = `${variantPath}.${process.pid}.${Date.now()}.tmp`
    await fs.promises.writeFile(tmpPath, compressed)
    await fs.promises.rename(tmpPath, variantPath)
  }

  private async withVariantSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.variantRunning >= LLM_IMAGE_MAX_CONCURRENCY) {
      await new Promise<void>(resolve => this.variantWaiters.push(resolve))
    }
    this.variantRunning++
    try {
      return await fn()
    } finally {
      this.variantRunning--
      this.variantWaiters.shift()?.()
    }
  }

  /** 确保引用已有 LLM 变体（失败静默，原图仍是兜底） */
  async ensureLlmVariant(ref: string): Promise<void> {
    const variantPath = this.getLlmVariantPathFromRef(ref)
    if (!variantPath || fs.existsSync(variantPath)) return
    const match = ATTACHMENT_REF_PATTERN.exec(ref)
    if (!match) return
    // 按 hash 去重：同一份字节即使以不同扩展名引用，也只生成一次
    const taskKey = match[1]
    const existing = this.variantTasks.get(taskKey)
    if (existing) return existing
    const task = this.withVariantSlot(() => this.compressLlmVariant(ref)).catch((err: any) => {
      logger.warn('compress image variant failed:', ref, err?.message || err)
    })
    this.variantTasks.set(taskKey, task)
    try {
      await task
    } finally {
      this.variantTasks.delete(taskKey)
    }
  }

  /** 请求链路懒压缩：历史图片首次发送时后台生成变体，本次仍回退原图 */
  private scheduleLlmVariant(ref: string): void {
    void this.ensureLlmVariant(ref)
  }

  /** 收集引用集合中的 hash（同 hash 可能以不同扩展名引用） */
  private collectRefHashes(refs: Iterable<string>): Set<string> {
    const hashes = new Set<string>()
    for (const ref of refs) {
      const match = ATTACHMENT_REF_PATTERN.exec(ref)
      if (match) hashes.add(match[1])
    }
    return hashes
  }

  /** base64 data URL 落盘，返回引用；非法数据/写盘失败返回 null（调用方回退原 data URL） */
  saveDataUrl(dataUrl: string): string | null {
    try {
      if (typeof dataUrl !== 'string') return null
      const match = DATA_URL_PATTERN.exec(dataUrl)
      if (!match) return null
      const buffer = Buffer.from(match[2], 'base64')
      if (buffer.length === 0 || buffer.length > MAX_SAVE_BYTES) return null
      const ext = EXT_BY_MIME[match[1].toLowerCase()]
      if (!ext) return null
      const hash = crypto.createHash('sha256').update(buffer).digest('hex')
      const filePath = this.filePathFor(hash, ext)
      if (!fs.existsSync(filePath)) {
        const dir = path.dirname(filePath)
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(filePath, buffer)
      }
      const ref = `wa-attachment://local/${hash}.${ext}`
      this.sessionSaved.add(ref)
      return ref
    } catch (err: any) {
      logger.warn('saveDataUrl failed:', err?.message || err)
      return null
    }
  }

  /** 保存原图并生成 LLM 压缩变体；变体失败不影响原图可用 */
  async saveDataUrlWithLlmVariant(dataUrl: string): Promise<string | null> {
    const ref = this.saveDataUrl(dataUrl)
    if (!ref) return null
    await this.ensureLlmVariant(ref)
    return ref
  }

  /** 读取引用对应的图片（优先 LLM 压缩变体）；文件丢失/读失败返回 null（不抛异常） */
  resolve(ref: string): ResolvedAttachment | null {
    try {
      const match = ATTACHMENT_REF_PATTERN.exec(ref)
      if (!match) return null
      const hash = match[1]
      const ext = match[2]

      const variant = this.getCachedBuffer(`llm:${ref}`, this.variantPathFor(hash))
      if (variant) {
        return { mimeType: 'image/webp', base64: variant.toString('base64') }
      }

      const buffer = this.getCachedBuffer(`orig:${ref}`, this.filePathFor(hash, ext))
      if (!buffer) return null
      // 历史图片首次进入请求时后台压缩，下一轮请求起改用变体
      if (ext !== 'svg') this.scheduleLlmVariant(ref)
      return { mimeType: MIME_BY_EXT[ext] || 'application/octet-stream', base64: buffer.toString('base64') }
    } catch (err: any) {
      logger.warn('resolve attachment failed:', ref, err?.message || err)
      return null
    }
  }

  /** 查询若干会话消息中引用的附件（必须在会话删除前调用候选收集）
   *  只扫描含引用的消息行，避免为了收集引用解析整段会话或触发旧数据迁移 */
  collectRefsForConversations(convIds: string[]): string[] {
    if (convIds.length === 0) return []
    try {
      const refs = new Set<string>()
      const db = DatabaseService.getInstance().getDb()
      const placeholders = convIds.map(() => '?').join(',')
      const rows = db.prepare(
        `SELECT data_json FROM conversation_messages WHERE conversation_id IN (${placeholders}) AND data_json LIKE '%wa-attachment://%'`
      ).all(...convIds) as Array<{ data_json: string }>
      for (const row of rows) {
        try { collectAttachmentRefs(JSON.parse(row.data_json), refs) } catch { /* skip */ }
      }
      // 尚未迁移到行存储的旧会话
      const legacyRows = db.prepare(
        `SELECT messages_json FROM conversations WHERE id IN (${placeholders}) AND messages_json LIKE '%wa-attachment://%'`
      ).all(...convIds) as Array<{ messages_json: string }>
      for (const row of legacyRows) {
        try { collectAttachmentRefs(JSON.parse(row.messages_json), refs) } catch { /* skip */ }
      }
      return [...refs]
    } catch (err: any) {
      logger.warn('collectRefsForConversations failed:', err?.message || err)
      return []
    }
  }

  /** 会话删除后延迟清理无引用附件：全表扫描较重，放到删除 IPC 返回之后合并执行 */
  schedulePruneRefs(candidates: string[]): void {
    if (candidates.length === 0) return
    for (const ref of candidates) this.pendingPruneRefs.add(ref)
    if (this.pruneRefsTimer) return
    this.pruneRefsTimer = setTimeout(() => {
      this.pruneRefsTimer = null
      const refs = [...this.pendingPruneRefs]
      this.pendingPruneRefs.clear()
      void this.pruneRefs(refs)
    }, 1500)
    if (this.pruneRefsTimer.unref) this.pruneRefsTimer.unref()
  }

  /** 删除候选引用中已无任何对话引用的附件文件（保留本会话新落盘，防止误删草稿） */
  async pruneRefs(candidates: string[]): Promise<void> {
    if (candidates.length === 0) return
    try {
      const referenced = await this.collectAllRefsAsync()
      const referencedHashes = this.collectRefHashes(referenced)
      let removed = 0
      for (const ref of candidates) {
        if (referenced.has(ref) || this.sessionSaved.has(ref)) continue
        const match = ATTACHMENT_REF_PATTERN.exec(ref)
        // 同 hash 的其他扩展名仍被引用：保留共享的原图/变体
        if (match && referencedHashes.has(match[1])) continue
        const filePath = this.getFilePathFromRef(ref)
        if (filePath && fs.existsSync(filePath)) {
          try { fs.unlinkSync(filePath); removed++ } catch { /* ignore */ }
        }
        this.cache.delete(`orig:${ref}`)
        this.cache.delete(`llm:${ref}`)
        if (match) {
          const variantPath = this.variantPathFor(match[1])
          if (fs.existsSync(variantPath)) {
            try { fs.unlinkSync(variantPath) } catch { /* ignore */ }
          }
        }
      }
      if (removed > 0) logger.info(`对话删除后清理附件 ${removed} 个`)
    } catch (err: any) {
      logger.warn('pruneRefs failed:', err?.message || err)
    }
  }

  /** 收集数据库中全部对话引用的附件引用集合（行存储 + 尚未迁移的旧 JSON）
   *  按 rowid 分批扫描并在批次间让出事件循环，避免大库同步扫描阻塞主进程（输入事件由主进程派发） */
  private async collectAllRefsAsync(): Promise<Set<string>> {
    const refs = new Set<string>()
    try {
      const db = DatabaseService.getInstance().getDb()
      const PAGE_SIZE = 500
      const pageStmt = db.prepare(
        `SELECT rowid AS rid, data_json FROM conversation_messages WHERE rowid > ? ORDER BY rowid LIMIT ${PAGE_SIZE}`
      )
      let lastRowId = 0
      for (;;) {
        const rows = pageStmt.all(lastRowId) as Array<{ rid: number; data_json: string }>
        if (rows.length === 0) break
        lastRowId = rows[rows.length - 1].rid
        for (const row of rows) {
          if (!row.data_json.includes('wa-attachment://')) continue
          try { collectAttachmentRefs(JSON.parse(row.data_json), refs) } catch { /* skip */ }
        }
        if (rows.length < PAGE_SIZE) break
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
      const legacyRows = db.prepare(
        "SELECT messages_json FROM conversations WHERE messages_json LIKE '%wa-attachment://%'"
      ).all() as Array<{ messages_json: string }>
      for (const row of legacyRows) {
        try { collectAttachmentRefs(JSON.parse(row.messages_json), refs) } catch { /* skip */ }
      }
    } catch (err: any) {
      logger.warn('collectAllRefsAsync failed:', err?.message || err)
    }
    return refs
  }

  /** 启动 GC：删除磁盘上无引用且超过 24h 的孤儿附件（含 LLM 变体） */
  async gcOrphans(): Promise<void> {
    if (this.prunning) return
    this.prunning = true
    try {
      const referenced = await this.collectAllRefsAsync()
      const referencedHashes = this.collectRefHashes(referenced)
      const sessionHashes = this.collectRefHashes(this.sessionSaved)
      const dir = this.getDir()
      const cutoff = Date.now() - PRUNE_MIN_AGE_MS
      let removed = 0
      for (const shard of fs.readdirSync(dir)) {
        const shardPath = path.join(dir, shard)
        let stats
        try { stats = fs.statSync(shardPath) } catch { continue }
        if (!stats.isDirectory()) continue
        for (const name of fs.readdirSync(shardPath)) {
          // LLM 变体：按 hash 判断原图是否仍被引用
          const variantMatch = LLM_VARIANT_PATTERN.exec(name)
          if (variantMatch) {
            if (referencedHashes.has(variantMatch[1]) || sessionHashes.has(variantMatch[1])) continue
            const variantPath = path.join(shardPath, name)
            let variantStat
            try { variantStat = fs.statSync(variantPath) } catch { continue }
            if (!variantStat.isFile() || variantStat.mtimeMs > cutoff) continue
            try { fs.unlinkSync(variantPath); removed++ } catch { /* ignore */ }
            continue
          }
          if (!ATTACHMENT_REF_PATTERN.test(`wa-attachment://local/${name}`)) continue
          const filePath = path.join(shardPath, name)
          let stat
          try { stat = fs.statSync(filePath) } catch { continue }
          if (!stat.isFile()) continue
          if (stat.mtimeMs > cutoff) continue
          const ref = `wa-attachment://local/${name}`
          const hashMatch = ATTACHMENT_REF_PATTERN.exec(ref)
          if (!hashMatch) continue
          // 同 hash（可能不同扩展名）仍被引用时保留原图与变体
          if (referencedHashes.has(hashMatch[1]) || sessionHashes.has(hashMatch[1])) continue
          try { fs.unlinkSync(filePath); removed++ } catch { /* ignore */ }
          // 原图被清理时同步清理对应变体
          const variantPath = this.variantPathFor(hashMatch[1])
          if (fs.existsSync(variantPath)) {
            try { fs.unlinkSync(variantPath); removed++ } catch { /* ignore */ }
          }
        }
      }
      if (removed > 0) logger.info(`附件 GC：清理无引用文件 ${removed} 个`)
    } catch (err: any) {
      logger.warn('gcOrphans failed:', err?.message || err)
    } finally {
      this.prunning = false
    }
  }

  /** 会话批量删除后延迟触发孤儿清理（防抖） */
  scheduleOrphanPrune(): void {
    if (this.orphanPruneTimer) clearTimeout(this.orphanPruneTimer)
    this.orphanPruneTimer = setTimeout(() => {
      this.orphanPruneTimer = null
      void this.gcOrphans()
    }, 5000)
  }

  /** 启动维护：先把存量 base64 数据迁移为附件引用，再执行孤儿 GC（异步不阻塞启动）
   *  【WA-COMPAT:legacy-base64-migration】迁移按 LEGACY_MIGRATION_FLAG 一次性执行，完成标记后跳过 */
  startupMaintenance(): void {
    setTimeout(() => {
      try {
        if (!this.isLegacyMigrationDone()) {
          this.migrateExistingDataUrls()
        }
      } catch (err: any) {
        logger.warn('migrateExistingDataUrls failed:', err?.message || err)
      }
      try {
        void this.gcOrphans()
      } catch (err: any) {
        logger.warn('startup gc failed:', err?.message || err)
      }
    }, 3000)
  }

  /** 【WA-COMPAT:legacy-base64-migration】迁移是否已在既往启动中完成（settings KV 标记） */
  private isLegacyMigrationDone(): boolean {
    try {
      const db = DatabaseService.getInstance().getDb()
      const row = db.prepare('SELECT value FROM settings WHERE key = ?')
        .get(AttachmentService.LEGACY_MIGRATION_FLAG) as { value: string } | undefined
      return row?.value === '1'
    } catch (err: any) {
      logger.warn('isLegacyMigrationDone failed:', err?.message || err)
      return false
    }
  }

  /** 【WA-COMPAT:legacy-base64-migration】置位迁移完成标记（settings KV） */
  private markLegacyMigrationDone(): void {
    try {
      const db = DatabaseService.getInstance().getDb()
      db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, unixepoch()) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
        .run(AttachmentService.LEGACY_MIGRATION_FLAG, '1')
    } catch (err: any) {
      logger.warn('markLegacyMigrationDone failed:', err?.message || err)
    }
  }

  /** 存量迁移：messages_json 内的 data:image base64 抽出落盘并替换为引用（逐行更新，失败跳过）
   *  【WA-COMPAT:legacy-base64-migration】旧版本兼容，稳定后整体移除（含 LEGACY_MIGRATION_FLAG KV 键） */
  migrateExistingDataUrls(): void {
    const db = DatabaseService.getInstance().getDb()
    // 行存储中的历史消息
    const messageRows = db.prepare(
      "SELECT conversation_id, message_id, data_json FROM conversation_messages WHERE data_json LIKE '%data:image/%'"
    ).all() as Array<{ conversation_id: string; message_id: string; data_json: string }>
    // 尚未迁移的旧 JSON
    const rows = db.prepare(
      "SELECT id, messages_json FROM conversations WHERE messages_json LIKE '%data:image/%'"
    ).all() as Array<{ id: string; messages_json: string }>
    if (rows.length === 0 && messageRows.length === 0) {
      // 无存量数据即可置位完成标记，后续启动不再做 LIKE 扫描
      this.markLegacyMigrationDone()
      return
    }
    // 本轮有失败行（解析异常）时不置位，下次启动重试
    let failed = 0

    let migrated = 0
    const updateMessage = db.prepare(
      'UPDATE conversation_messages SET data_json = ?, updated_at = unixepoch() WHERE conversation_id = ? AND message_id = ?'
    )
    for (const row of messageRows) {
      try {
        const message = JSON.parse(row.data_json)
        const replaced = replaceDataUrlsWithRefs([message])
        if (replaced.changed) {
          updateMessage.run(JSON.stringify(replaced.value[0]), row.conversation_id, row.message_id)
          migrated++
        }
      } catch (err: any) {
        failed++
        logger.warn(`迁移消息 ${row.message_id} 失败，跳过:`, err?.message || err)
      }
    }

    const update = db.prepare('UPDATE conversations SET messages_json = ? WHERE id = ?')
    for (const row of rows) {
      try {
        const messages = JSON.parse(row.messages_json)
        const replaced = replaceDataUrlsWithRefs(messages)
        if (replaced.changed) {
          const tx = db.transaction(() => {
            update.run(JSON.stringify(replaced.value), row.id)
          })
          tx()
          migrated++
        }
      } catch (err: any) {
        failed++
        logger.warn(`迁移对话 ${row.id} 失败，跳过:`, err?.message || err)
      }
    }
    if (migrated > 0) logger.info(`存量图片迁移完成：${migrated} 条记录已转为附件引用`)
    if (failed === 0) this.markLegacyMigrationDone()
  }
}

export default AttachmentService
