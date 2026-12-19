import crypto from 'crypto'
import fs from 'fs'
import https from 'https'
import type { IncomingMessage, ServerResponse } from 'http'
import os from 'os'
import path from 'path'
import { app } from 'electron'
import { WebSocketServer, WebSocket } from 'ws'
import RemoteAuthService from './remote-auth.service'
import { renderWebLoginPage } from './web-login-page'
import { RemoteSessionSink, addRemoteSink, removeRemoteSink } from './remote-sink'
import { invokeRemoteChannel, fireRemoteChannel } from '../../ipc/registry'
import { getChannelPolicy, type ChannelPolicy } from '../../../shared/remote/channel-policy'
import { IPC_CHANNELS } from '../../../shared/ipc-channels'
import {
  REMOTE_ERR,
  REMOTE_MAX_CONTROL_FRAME_BYTES,
  type RemoteFrame,
} from '../../../shared/remote/protocol'
import { createLogger } from '../logger'
import PathService from '../path.service'
import PluginHostService from '../plugin/plugin-host.service'
import type { RemoteSessionSummary, RemoteStatus } from '../../../shared/channels/remote'

const logger = createLogger('RemoteGateway')

const MAX_SESSIONS = 16
const ATTACHMENT_NAME_RE = /^[a-f0-9]{64}\.(png|jpg|jpeg|gif|bmp|webp|tiff|svg)$/i
const WEB_COOKIE_NAME = 'wa_web'
const WEB_WS_PATH = '/api/ws'
/** 浏览器会话 Cookie 有效期（秒），Cookie 携带的设备令牌可在 A 端吊销 */
const WEB_SESSION_TTL_S = 30 * 24 * 3600
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024

const BLOB_MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp',
  webp: 'image/webp', svg: 'image/svg+xml', tiff: 'image/tiff', tif: 'image/tiff', ico: 'image/x-icon',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', json: 'application/json', map: 'application/json',
  html: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', csv: 'text/csv',
  xml: 'text/xml', yaml: 'text/yaml', yml: 'text/yaml', wasm: 'application/wasm', webmanifest: 'application/manifest+json',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', eot: 'application/vnd.ms-fontobject',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  mp3: 'audio/mpeg', wav: 'audio/wav', webm: 'audio/webm', mp4: 'video/mp4', ogg: 'audio/ogg',
}

interface GatewaySession {
  sink: RemoteSessionSink
  ws: WebSocket
  deviceId: string
  deviceName: string
  address: string
  appVersion?: string
  connectedAt: number
}

type AuthVerdict =
  | { ok: true; args: unknown[]; policy: ChannelPolicy }
  | { ok: false; error: string }

function summarizeArgs(args: unknown[]): string {
  try {
    const s = JSON.stringify(args)
    return s.length > 160 ? s.slice(0, 157) + '...' : s
  } catch {
    return ''
  }
}

function mimeOf(filePath: string): string {
  const ext = path.extname(filePath).slice(1).toLowerCase()
  return BLOB_MIME[ext] || 'application/octet-stream'
}

function parseCookies(header: string): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim()
    const value = part.slice(idx + 1).trim()
    if (key) out[key] = value
  }
  return out
}

function clientAddress(req: IncomingMessage): string {
  return String(req.socket.remoteAddress || '').replace(/^::ffff:/, '')
}

function sanitizeFileName(input: string): string {
  const base = path.basename(String(input || '').replace(/\\/g, '/'))
  const cleaned = base.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, 120)
  return cleaned || 'upload.bin'
}

/**
 * A 端远程访问网关：HTTPS + WebSocket（TLS）服务器（浏览器直连模式），
 * 负责配对登录/设备鉴权、通道策略校验、复用本地 IPC handler 分发、事件回推与资源代理。
 */
export class RemoteGatewayService {
  private static instance: RemoteGatewayService
  private server: https.Server | null = null
  private browserWss: WebSocketServer | null = null
  private sessions = new Set<GatewaySession>()
  private lastError = ''
  private starting: Promise<void> | null = null

  static getInstance(): RemoteGatewayService {
    if (!RemoteGatewayService.instance) RemoteGatewayService.instance = new RemoteGatewayService()
    return RemoteGatewayService.instance
  }

  private get auth() {
    return RemoteAuthService.getInstance()
  }

  /** 应用启动时调用：配置为开启则自动拉起网关 */
  async init(): Promise<void> {
    if (!this.auth.isEnabled()) return
    try {
      await this.start()
      this.auth.ensurePairingCode()
    } catch (err: any) {
      logger.error('远程访问网关启动失败:', err?.message || err)
    }
  }

  async start(): Promise<void> {
    if (this.server) return
    if (this.starting) return this.starting
    this.starting = this.doStart().finally(() => { this.starting = null })
    return this.starting
  }

  private async doStart(): Promise<void> {
    const port = this.auth.getPort()
    const cert = await this.auth.ensureCertificate()
    await new Promise<void>((resolve, reject) => {
      const server = https.createServer({ key: cert.key, cert: cert.cert }, (req, res) => {
        this.handleHttp(req, res).catch(() => {
          try { res.writeHead(500); res.end() } catch { /* ignore */ }
        })
      })
      const browserWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 })
      server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head))
      server.once('error', (err: any) => {
        this.lastError = String(err?.message || err)
        reject(err)
      })
      server.listen(port, '0.0.0.0', () => {
        server.removeAllListeners('error')
        server.on('error', (err: any) => {
          this.lastError = String(err?.message || err)
          logger.error('远程访问网关错误:', err?.message || err)
        })
        this.server = server
        this.browserWss = browserWss
        this.lastError = ''
        logger.info(`远程访问网关已启动，监听 0.0.0.0:${port}`)
        resolve()
      })
    })
  }

  async stop(): Promise<void> {
    this.disconnectAll()
    const browserWss = this.browserWss
    this.browserWss = null
    const server = this.server
    this.server = null
    if (browserWss) {
      try { browserWss.close() } catch { /* ignore */ }
    }
    if (server) {
      await new Promise<void>((resolve) => {
        let done = false
        const finish = () => { if (!done) { done = true; resolve() } }
        try {
          server.close(() => finish())
          ;(server as any).closeAllConnections?.()
        } catch { finish() }
        setTimeout(finish, 800)
      })
    }
  }

  async setEnabled(enabled: boolean, port?: number): Promise<void> {
    if (typeof port === 'number') this.auth.setPort(port)
    if (enabled) {
      this.auth.setEnabled(true)
      try {
        await this.start()
        this.auth.ensurePairingCode()
      } catch (err) {
        // 启动失败回滚为关闭状态，避免设置页显示开启但实际未监听
        this.auth.setEnabled(false)
        throw err
      }
    } else {
      this.auth.setEnabled(false)
      this.lastError = ''
      await this.stop()
    }
  }

  disconnectAll(): void {
    for (const s of Array.from(this.sessions)) {
      try { s.ws.close(4001, 'disconnect-all') } catch { /* ignore */ }
      try { s.ws.terminate() } catch { /* ignore */ }
    }
  }

  disconnectDevice(deviceId: string): void {
    for (const s of Array.from(this.sessions)) {
      if (s.deviceId !== deviceId) continue
      try { s.ws.close(4003, 'device-revoked') } catch { /* ignore */ }
      try { s.ws.terminate() } catch { /* ignore */ }
    }
  }

  getStatus(): RemoteStatus {
    const enabled = this.auth.isEnabled()
    const addresses: string[] = []
    try {
      for (const list of Object.values(os.networkInterfaces())) {
        for (const info of list || []) {
          if (info.family === 'IPv4' && !info.internal) addresses.push(info.address)
        }
      }
    } catch { /* ignore */ }
    const sessions: RemoteSessionSummary[] = Array.from(this.sessions).map((s) => ({
      sessionId: s.sink.sessionId,
      deviceId: s.deviceId,
      deviceName: s.deviceName,
      address: s.address,
      connectedAt: s.connectedAt,
      appVersion: s.appVersion,
    }))
    return {
      enabled,
      running: !!this.server,
      port: this.auth.getPort(),
      addresses,
      fingerprint: this.auth.getFingerprint(),
      pairing: enabled ? this.auth.getPairingInfo() : null,
      sessions,
      policy: this.auth.getPolicy(),
      error: this.lastError || undefined,
    }
  }

  private cleanupSession(s: GatewaySession): void {
    if (!this.sessions.delete(s)) return
    removeRemoteSink(s.sink)
    s.sink.markDestroyed()
    this.auth.addAudit({
      deviceId: s.deviceId,
      sessionId: s.sink.sessionId,
      kind: 'disconnect',
      channel: '',
      summary: `断开连接 (${s.deviceName})`,
    })
  }

  private makeSend(ws: WebSocket): (frame: RemoteFrame) => void {
    return (frame: RemoteFrame) => {
      if (ws.readyState !== WebSocket.OPEN) return
      try {
        ws.send(JSON.stringify(frame))
      } catch { /* ignore */ }
    }
  }

  private handleUpgrade(req: IncomingMessage, socket: any, head: Buffer): void {
    let pathname = ''
    try {
      pathname = new URL(req.url || '/', 'https://localhost').pathname
    } catch {
      try { socket.destroy() } catch { /* ignore */ }
      return
    }
    if (pathname === WEB_WS_PATH) {
      if (!this.browserWss) {
        try { socket.destroy() } catch { /* ignore */ }
        return
      }
      if (!this.isTrustedBrowserRequest(req)) {
        try { socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); socket.destroy() } catch { /* ignore */ }
        return
      }
      const auth = this.authenticateBrowserRequest(req)
      if (!auth) {
        try { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); socket.destroy() } catch { /* ignore */ }
        return
      }
      this.browserWss.handleUpgrade(req, socket, head, (ws) => this.handleBrowserConnection(ws, req, auth))
      return
    }
    try {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      socket.destroy()
    } catch { /* ignore */ }
  }

  /** 浏览器直连：WS 升级时已通过会话 Cookie 完成认证 */
  private handleBrowserConnection(
    ws: WebSocket,
    req: IncomingMessage,
    auth: { deviceId: string; deviceName: string },
  ): void {
    if (!this.auth.isEnabled() || this.sessions.size >= MAX_SESSIONS) {
      try { ws.close(4002, 'unavailable') } catch { /* ignore */ }
      return
    }
    const remoteAddr = clientAddress(req)
    const send = this.makeSend(ws)
    const sink = new RemoteSessionSink({
      sessionId: crypto.randomUUID(),
      deviceId: auth.deviceId,
      deviceName: auth.deviceName,
      address: remoteAddr,
      appVersion: 'web',
      sendFrame: (f) => send(f as RemoteFrame),
    })
    const session: GatewaySession = {
      sink,
      ws,
      deviceId: auth.deviceId,
      deviceName: auth.deviceName,
      address: remoteAddr,
      appVersion: 'web',
      connectedAt: Date.now(),
    }
    this.sessions.add(session)
    addRemoteSink(sink)
    this.auth.addAudit({
      deviceId: auth.deviceId,
      sessionId: sink.sessionId,
      kind: 'connect',
      channel: '',
      summary: `网页访问 (${auth.deviceName}) 来自 ${remoteAddr}`,
    })
    send({
      t: 'auth-ack',
      ok: true,
      hostName: this.auth.getHostName(),
      hostVersion: app.getVersion(),
    })
    ws.on('close', () => { this.cleanupSession(session) })
    ws.on('error', () => { /* close 事件会触发清理 */ })
    ws.on('message', (raw) => {
      this.handleFrame(raw as any, { ws, send, session })
    })
  }

  private async handleFrame(
    raw: any,
    ctx: {
      ws: WebSocket
      send: (frame: RemoteFrame) => void
      session: GatewaySession
    },
  ): Promise<void> {
    let frame: RemoteFrame
    try {
      const buf = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw)
      if (buf.length > REMOTE_MAX_CONTROL_FRAME_BYTES) {
        ctx.ws.close(1009)
        return
      }
      frame = JSON.parse(buf.toString('utf8'))
    } catch {
      try { ctx.ws.close(1003) } catch { /* ignore */ }
      return
    }

    try {
      const session = ctx.session

      if (frame.t === 'ping') {
        ctx.send({ t: 'pong' })
        return
      }

      if (frame.t === 'req') {
        const args = Array.isArray(frame.args) ? frame.args : []
        const verdict = this.authorizeChannel(frame.ch, args, session)
        if (!verdict.ok) {
          if (verdict.error === REMOTE_ERR.POLICY_DENIED || verdict.error === REMOTE_ERR.FORBIDDEN) {
            this.auth.addAudit({
              deviceId: session.deviceId,
              sessionId: session.sink.sessionId,
              kind: 'denied',
              channel: frame.ch,
              summary: summarizeArgs(args),
            })
          }
          ctx.send({ t: 'res', id: frame.id, ok: false, error: verdict.error })
          return
        }
        if (verdict.policy === 'write' || verdict.policy === 'elevated') {
          this.auth.addAudit({
            deviceId: session.deviceId,
            sessionId: session.sink.sessionId,
            kind: 'invoke',
            channel: frame.ch,
            summary: summarizeArgs(verdict.args),
          })
        }
        const result = await invokeRemoteChannel(frame.ch, verdict.args, session.sink)
        ctx.send({ t: 'res', id: frame.id, ok: result.ok, data: result.data, error: result.error })
        return
      }

      if (frame.t === 'fire') {
        const args = Array.isArray(frame.args) ? frame.args : []
        const verdict = this.authorizeChannel(frame.ch, args, session)
        if (!verdict.ok) return
        if (verdict.policy === 'write' || verdict.policy === 'elevated') {
          this.auth.addAudit({
            deviceId: session.deviceId,
            sessionId: session.sink.sessionId,
            kind: 'invoke',
            channel: frame.ch,
            summary: summarizeArgs(verdict.args),
          })
        }
        fireRemoteChannel(frame.ch, verdict.args, session.sink)
      }
    } catch (err: any) {
      logger.warn('处理远程帧失败:', err?.message || err)
      if (frame.t === 'req') {
        ctx.send({ t: 'res', id: frame.id, ok: false, error: String(err?.message || err) })
      }
    }
  }

  private isForbiddenSettingKey(key: string): boolean {
    return /api[_-]?key|(^|[_-])secret([_-]|$)|password|^remote[_-]/i.test(key)
  }

  /** 远程通道调用前的统一策略校验与参数降权 */
  private authorizeChannel(channel: string, args: unknown[], _session: GatewaySession): AuthVerdict {
    const policy = getChannelPolicy(channel)
    if (policy === 'local' || policy === 'deny') {
      return { ok: false, error: REMOTE_ERR.FORBIDDEN }
    }
    const hostPolicy = this.auth.getPolicy()
    const elevatedAllowed = !hostPolicy.strict || hostPolicy.allowElevated.includes(channel)
    if (policy === 'elevated' && !elevatedAllowed) {
      return { ok: false, error: REMOTE_ERR.POLICY_DENIED }
    }
    let effectiveArgs = args
    if (channel === IPC_CHANNELS.SETTINGS_GET || channel === IPC_CHANNELS.SETTINGS_SET) {
      const key = String((args[0] as any)?.key || '')
      if (this.isForbiddenSettingKey(key)) return { ok: false, error: REMOTE_ERR.FORBIDDEN_KEY }
    }
    if (channel === IPC_CHANNELS.INTERACTION_RESPONSE && hostPolicy.strict) {
      const resp = args[0] && typeof args[0] === 'object' ? { ...(args[0] as any) } : {}
      if (resp.allowAlways) resp.allowAlways = false
      if (resp.allowAlwaysDir) resp.allowAlwaysDir = false
      if (resp.taskHighPermission) resp.taskHighPermission = false
      effectiveArgs = [resp]
    }
    if (channel === IPC_CHANNELS.INTERACTION_SET_TASK_PERMISSION && hostPolicy.strict) {
      const p = args[0] as any
      if (p?.enabled === true) return { ok: false, error: REMOTE_ERR.POLICY_DENIED }
    }
    return { ok: true, args: effectiveArgs, policy }
  }

  // ====== HTTP：浏览器页面 / 登录 / 资源代理 ======

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      await this.routeHttp(req, res)
    } catch (err: any) {
      logger.warn('处理 HTTP 请求失败:', err?.message || err)
      if (!res.headersSent) {
        try { res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }) } catch { /* ignore */ }
      }
      try { res.end('Internal Error') } catch { /* ignore */ }
    }
  }

  private async routeHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.isTrustedBrowserRequest(req)) {
      this.sendText(res, 403, 'Forbidden')
      return
    }
    const url = new URL(req.url || '/', 'https://localhost')
    const method = String(req.method || 'GET').toUpperCase()

    // 1) 浏览器配对登录 / 退出
    if (url.pathname === '/api/login' && method === 'POST') {
      await this.handleWebLogin(req, res)
      return
    }
    if (url.pathname === '/api/logout' && method === 'POST') {
      this.handleWebLogout(req, res)
      return
    }

    // 2) 浏览器首页：未登录返回配对登录页，已登录返回应用页面
    if (method === 'GET' || method === 'HEAD') {
      if (url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/login') {
        const webAuth = this.authenticateBrowserRequest(req)
        if (!webAuth) {
          this.sendHtml(res, 200, renderWebLoginPage({ hostName: this.auth.getHostName() }))
          return
        }
        this.serveWebIndex(res)
        return
      }
    }

    // 3) 浏览器 API（Cookie 会话）
    if (url.pathname.startsWith('/api/')) {
      const webAuth = this.authenticateBrowserRequest(req)
      if (!webAuth) {
        this.sendJson(res, 401, { success: false, error: REMOTE_ERR.NEED_AUTH })
        return
      }
      if (url.pathname === '/api/blob/upload' && method === 'POST') {
        await this.handleWebUpload(req, res, webAuth)
        return
      }
      if (url.pathname.startsWith('/api/blob/')) {
        this.handleBlobRoute(req, res, url)
        return
      }
      if (url.pathname.startsWith('/api/plugin/') && (method === 'GET' || method === 'HEAD')) {
        this.handlePluginRoute(res, url)
        return
      }
      this.sendJson(res, 404, { success: false, error: 'NOT_FOUND' })
      return
    }

    // 4) 前端静态资源（JS/CSS/字体/图片等，不含 index.html）
    if ((method === 'GET' || method === 'HEAD') && this.tryServeStaticAsset(req, res, url.pathname)) {
      return
    }
    this.sendText(res, 404, 'Not found')
  }

  // ====== 浏览器会话和请求信任 ======

  private getAllowedWebHosts(): Set<string> {
    const hosts = new Set<string>(['localhost', '127.0.0.1', '[::1]', '::1'])
    try {
      const hn = os.hostname().toLowerCase()
      if (hn) {
        hosts.add(hn)
        hosts.add(`${hn}.local`)
      }
    } catch { /* ignore */ }
    try {
      for (const list of Object.values(os.networkInterfaces())) {
        for (const info of list || []) {
          if (info.family === 'IPv4' && !info.internal) hosts.add(info.address.toLowerCase())
        }
      }
    } catch { /* ignore */ }
    return hosts
  }

  /**
   * 浏览器请求信任围栏：Host 必须是本机回环/本机网卡 IP/主机名；
   * 拒绝跨站请求（Sec-Fetch-Site: cross-site）与不匹配的 Origin，防 DNS rebinding / CSRF。
   */
  private isTrustedBrowserRequest(req: IncomingMessage): boolean {
    const hostHeader = String(req.headers.host || '').trim().toLowerCase()
    if (!hostHeader) return false
    let hostname = hostHeader
    if (hostname.startsWith('[')) {
      const end = hostname.indexOf(']')
      if (end < 0) return false
      hostname = hostname.slice(0, end + 1)
    } else {
      const idx = hostname.lastIndexOf(':')
      if (idx > -1 && hostname.indexOf(':') === idx) hostname = hostname.slice(0, idx)
    }
    if (!this.getAllowedWebHosts().has(hostname)) return false
    const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase()
    if (secFetchSite === 'cross-site') return false
    const origin = req.headers.origin
    if (origin && origin !== 'null') {
      try {
        const o = new URL(String(origin))
        if (o.protocol !== 'https:' || o.host.toLowerCase() !== hostHeader) return false
      } catch {
        return false
      }
    }
    return true
  }

  private authenticateBrowserRequest(req: IncomingMessage): { deviceId: string; deviceName: string } | null {
    const cookies = parseCookies(String(req.headers.cookie || ''))
    const raw = cookies[WEB_COOKIE_NAME] || ''
    const dot = raw.indexOf('.')
    if (dot <= 0) return null
    const deviceId = raw.slice(0, dot)
    const token = raw.slice(dot + 1)
    if (!deviceId || !token) return null
    const verified = this.auth.verifyDevice(deviceId, token, clientAddress(req))
    if (!verified.ok) return null
    return { deviceId, deviceName: verified.deviceName }
  }

  private async handleWebLogin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let code = ''
    try {
      const raw = await this.readBody(req, 4096)
      const parsed = JSON.parse(raw.toString('utf8'))
      code = String(parsed?.code || '').trim()
    } catch {
      code = ''
    }
    const check = this.auth.verifyPairCode(code)
    if (!check.ok) {
      this.sendJson(res, 200, { success: false, error: check.error })
      return
    }
    const ip = clientAddress(req)
    const issued = this.auth.issueDevice('网页浏览器', ip)
    res.setHeader(
      'Set-Cookie',
      `${WEB_COOKIE_NAME}=${issued.id}.${issued.token}; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=${WEB_SESSION_TTL_S}`,
    )
    this.auth.addAudit({
      deviceId: issued.id,
      sessionId: 'web',
      kind: 'connect',
      channel: '',
      summary: `网页配对登录 (${issued.name}) 来自 ${ip}`,
    })
    this.sendJson(res, 200, { success: true })
  }

  private handleWebLogout(req: IncomingMessage, res: ServerResponse): void {
    const webAuth = this.authenticateBrowserRequest(req)
    if (webAuth) {
      this.auth.revokeDevice(webAuth.deviceId)
      this.disconnectDevice(webAuth.deviceId)
    }
    res.setHeader('Set-Cookie', `${WEB_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=0`)
    this.sendJson(res, 200, { success: true })
  }

  // ====== 静态托管与资源代理 ======

  private getWebDistDir(): string {
    if (app.isPackaged) return path.join(__dirname, '..', '..', 'dist')
    return path.join(process.cwd(), 'dist')
  }

  private serveWebIndex(res: ServerResponse): void {
    const indexPath = path.join(this.getWebDistDir(), 'index.html')
    try {
      const html = fs.readFileSync(indexPath)
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': String(html.length),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
      })
      res.end(html)
    } catch {
      this.sendHtml(
        res,
        503,
        '<!doctype html><meta charset="utf-8"><title>WorkAvatar</title><body style="font-family:system-ui;padding:40px;color:#333"><h3>Web 前端产物未找到</h3><p>请先执行 <code>vite build</code>（或 <code>npm run build:e2e</code>）生成 dist 后再通过浏览器访问。</p></body>',
      )
    }
  }

  private tryServeStaticAsset(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
    let rel = ''
    try {
      rel = decodeURIComponent(pathname)
    } catch {
      return false
    }
    if (!rel || rel === '/' || rel === '/index.html' || rel === '/login') return false
    const distDir = path.resolve(this.getWebDistDir())
    const target = path.resolve(distDir, `.${rel}`)
    if (target !== distDir && !target.startsWith(distDir + path.sep)) return false
    if (path.basename(target).toLowerCase() === 'index.html') return false
    let stat: fs.Stats
    try {
      stat = fs.statSync(target)
    } catch {
      return false
    }
    if (!stat.isFile()) return false
    const isHashedAsset = rel.startsWith('/assets/')
    res.writeHead(200, {
      'Content-Type': mimeOf(target),
      'Content-Length': String(stat.size),
      'Cache-Control': isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    })
    if (String(req.method || 'GET').toUpperCase() === 'HEAD') {
      res.end()
      return true
    }
    fs.createReadStream(target).pipe(res)
    return true
  }

  private handleBlobRoute(req: IncomingMessage, res: ServerResponse, url: URL): void {
    if (url.pathname.startsWith('/api/blob/attachment/')) {
      const name = decodeURIComponent(url.pathname.slice('/api/blob/attachment/'.length))
      if (!ATTACHMENT_NAME_RE.test(name)) {
        this.sendText(res, 400, 'Bad request')
        return
      }
      // 附件按 sha256 前 2 位分桶存放：<attachmentsDir>/<hash前2位>/<name>
      this.serveFile(req, res, path.join(PathService.getInstance().getAttachmentsDir(), name.slice(0, 2), name))
      return
    }
    if (url.pathname === '/api/blob/file') {
      const rawPath = url.searchParams.get('path') || ''
      if (!rawPath || rawPath.includes('\0')) {
        this.sendText(res, 400, 'Bad request')
        return
      }
      let realPath = ''
      try {
        realPath = fs.realpathSync.native(rawPath)
        if (!fs.statSync(realPath).isFile()) {
          this.sendText(res, 404, 'Not found')
          return
        }
      } catch {
        this.sendText(res, 404, 'Not found')
        return
      }
      this.serveFile(req, res, realPath)
      return
    }
    this.sendText(res, 404, 'Not found')
  }

  /** 浏览器插件资源：/api/plugin/<id>/<rel> → plugin://<id>/<rel> */
  private handlePluginRoute(res: ServerResponse, url: URL): void {
    const rest = url.pathname.slice('/api/plugin/'.length)
    const slash = rest.indexOf('/')
    if (slash <= 0) {
      this.sendText(res, 400, 'Bad request')
      return
    }
    const id = decodeURIComponent(rest.slice(0, slash))
    const rel = rest.slice(slash + 1)
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id)) {
      this.sendText(res, 400, 'Bad request')
      return
    }
    const pluginUrl = `plugin://${id}/${rel}${url.search || ''}`
    this.sendPluginResponse(res, pluginUrl).catch(() => {
      if (!res.headersSent) this.sendText(res, 500, 'Error')
    })
  }

  private async sendPluginResponse(res: ServerResponse, pluginUrl: string): Promise<void> {
    const response = PluginHostService.getInstance().servePluginFile(pluginUrl)
    const headers: Record<string, string> = {}
    response.headers.forEach((v, k) => { headers[k] = v })
    const body = Buffer.from(await response.arrayBuffer())
    res.writeHead(response.status, headers)
    res.end(body)
  }

  /**
   * 浏览器上传文件：原始二进制流 + X-File-Name 头，
   * 按登录设备（用户）分组写入 dataDir/web-uploads/<8位设备短码>/<name>，同名文件自动追加 -1/-2 后缀。
   */
  private async handleWebUpload(
    req: IncomingMessage,
    res: ServerResponse,
    auth: { deviceId: string },
  ): Promise<void> {
    let nameRaw = 'upload.bin'
    try {
      nameRaw = decodeURIComponent(String(req.headers['x-file-name'] || 'upload.bin'))
    } catch { /* ignore */ }
    const safeName = sanitizeFileName(nameRaw)
    const userCode = crypto.createHash('sha256').update(auth.deviceId).digest('hex').slice(0, 8)
    const dir = path.join(PathService.getInstance().getDataDir(), 'web-uploads', userCode)
    let filePath = ''
    try {
      fs.mkdirSync(dir, { recursive: true })
      const ext = path.extname(safeName)
      const stem = ext ? safeName.slice(0, -ext.length) : safeName
      for (let i = 0; i < 20; i += 1) {
        const candidate = path.join(dir, i === 0 ? safeName : `${stem}-${i}${ext}`)
        try {
          fs.closeSync(fs.openSync(candidate, 'wx'))
          filePath = candidate
          break
        } catch (err: any) {
          if (err?.code !== 'EEXIST') throw err
        }
      }
      if (!filePath) throw new Error('UPLOAD_NAME_CONFLICT')
      const size = await new Promise<number>((resolve, reject) => {
        const out = fs.createWriteStream(filePath)
        let total = 0
        let failed = false
        const fail = (err: Error) => {
          if (failed) return
          failed = true
          try { out.destroy() } catch { /* ignore */ }
          try { req.destroy() } catch { /* ignore */ }
          reject(err)
        }
        req.on('data', (chunk: Buffer) => {
          if (failed) return
          total += chunk.length
          if (total > MAX_UPLOAD_BYTES) {
            fail(new Error('FILE_TOO_LARGE'))
            return
          }
          out.write(chunk)
        })
        req.on('end', () => {
          if (failed) return
          out.end(() => resolve(total))
        })
        req.on('error', (err) => fail(err))
        out.on('error', (err) => fail(err))
      })
      this.auth.addAudit({
        deviceId: auth.deviceId,
        sessionId: 'web',
        kind: 'upload',
        channel: 'blob:upload',
        summary: `${safeName} (${size} bytes)`,
      })
      this.sendJson(res, 200, { success: true, path: filePath, name: safeName })
    } catch (err: any) {
      if (filePath) {
        try { fs.rmSync(filePath, { force: true }) } catch { /* ignore */ }
      }
      this.sendJson(res, 400, { success: false, error: String(err?.message || err) })
    }
  }

  private serveFile(req: IncomingMessage, res: ServerResponse, filePath: string): void {
    try {
      const stat = fs.statSync(filePath)
      if (!stat.isFile()) {
        this.sendText(res, 404, 'Not found')
        return
      }
      const contentType = mimeOf(filePath)
      const rangeMatch = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''))
      if (rangeMatch && stat.size > 0) {
        const start = rangeMatch[1] ? parseInt(rangeMatch[1], 10) : 0
        const end = rangeMatch[2] ? Math.min(parseInt(rangeMatch[2], 10), stat.size - 1) : stat.size - 1
        if (Number.isFinite(start) && start >= 0 && start <= end) {
          res.writeHead(206, {
            'Content-Type': contentType,
            'Content-Length': String(end - start + 1),
            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-store',
          })
          fs.createReadStream(filePath, { start, end }).pipe(res)
          return
        }
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` })
        res.end()
        return
      }
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': String(stat.size),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      })
      fs.createReadStream(filePath).pipe(res)
    } catch {
      this.sendText(res, 404, 'Not found')
    }
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body)
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    })
    res.end(payload)
  }

  private sendText(res: ServerResponse, status: number, body: string): void {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(body)
  }

  private sendHtml(res: ServerResponse, status: number, html: string): void {
    const buf = Buffer.from(html, 'utf8')
    res.writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': String(buf.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
    })
    res.end(buf)
  }

  private readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      let total = 0
      req.on('data', (chunk: Buffer) => {
        total += chunk.length
        if (total > maxBytes) {
          reject(new Error('BODY_TOO_LARGE'))
          try { req.destroy() } catch { /* ignore */ }
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => resolve(Buffer.concat(chunks)))
      req.on('error', reject)
    })
  }
}

export default RemoteGatewayService
