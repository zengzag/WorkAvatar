import fs from 'node:fs'
import https from 'node:https'
import path from 'node:path'
import AdmZip from 'adm-zip'
import crypto from 'node:crypto'
import sharp from 'sharp'
import { Document, Packer, Paragraph, TextRun } from 'docx'
import PptxGenJS from 'pptxgenjs'
import * as XLSX from 'xlsx'
import { chromium, type Page } from 'playwright'
import { expect, test } from '../fixtures/app.fixture'
import { AppShellPage } from '../pages/app-shell.page'
import { EmployeesPage } from '../pages/employees.page'
import { SettingsPage } from '../pages/settings.page'
import { TasksPage } from '../pages/tasks.page'
import { PORT_SCAN_SUSPICIOUS_THRESHOLD } from '../../electron/shared/remote/abuse-guard'

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='

/** 优先使用本机 Chrome/Edge，缺失时回退到 Playwright 自带 Chromium */
async function launchBrowser() {
  try {
    return await chromium.launch({ headless: true, channel: 'chrome' })
  } catch {
    try {
      return await chromium.launch({ headless: true, channel: 'msedge' })
    } catch {
      return await chromium.launch({ headless: true })
    }
  }
}

/** A 端开启远程访问并读取配对码与端口 */
async function enableWebRemote(window: Page): Promise<{ pairCode: string; port: number }> {
  await new AppShellPage(window).openSettings()
  const settings = new SettingsPage(window)
  await settings.openTab('remoteAccess', /远程访问/)
  await window.getByTestId('remote-access-enable').click()
  await expect(window.getByText('运行中')).toBeVisible({ timeout: 20_000 })
  const codeEl = window.getByTestId('remote-access-pair-code')
  await expect(codeEl).toBeVisible({ timeout: 10_000 })
  const pairCode = (await codeEl.innerText()).trim()
  const port = Number((await window.getByTestId('remote-access-port').inputValue()).trim())
  return { pairCode, port }
}

/** 浏览器打开配对登录页并登录进入应用 */
async function openWebSession(page: Page, port: number, pairCode: string): Promise<void> {
  await page.goto(`https://127.0.0.1:${port}/WorkAvatar`, { waitUntil: 'domcontentloaded' })
  await page.getByTestId('web-login-code').fill(pairCode)
  await page.getByTestId('web-login-submit').click()
  await expect(page.locator('[data-nav-key="employees"]')).toBeVisible({ timeout: 30_000 })
}

async function latestWorkspacePath(window: Page): Promise<string> {
  const conversations = await window.evaluate(async () => {
    const api = (window as any).electronAPI
    return api.conversation.listAll({ limit: 1 })
  })
  return conversations[0].workspace_path as string
}

/** 以原始 HTTPS 请求探测网关状态码（可伪造 Host/Origin 头验证信任围栏） */
function rawHttpsStatus(port: number, requestPath: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port,
        path: requestPath,
        method: 'GET',
        headers,
        rejectUnauthorized: false,
        agent: false,
      },
      (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode || 0))
      },
    )
    req.on('error', reject)
    req.setTimeout(8000, () => req.destroy(new Error('TIMEOUT')))
    req.end()
  })
}

test.describe('远程访问 · 浏览器直连', () => {
  test('完整流程：安全围栏 → 配对登录 → 数据/插件/图片附件/对话 → 刷新恢复 → 断线重连 → 退出重登', async ({ app }, testInfo) => {
    await app.seed({ employee: { name: 'E2E-Web-Employee', rules: '负责网页远程测试。' }, locale: 'zh-CN' })
    const { window, mock } = app
    await new AppShellPage(window).openSettings()
    const settings = new SettingsPage(window)
    await settings.openTab('remoteAccess', /远程访问/)

    // 安全提示默认收起，仅显示图标；悬停后展示提示文案
    await expect(window.getByText('开启后，已配对的设备可在局域网内打开本机的任务').first()).toHaveCount(0)
    const securityTip = window.getByTestId('remote-access-security-tip')
    await expect(securityTip).toBeVisible()
    await securityTip.hover()
    await expect(window.getByText('请仅在可信网络中使用，并按需吊销不再使用的设备。').first()).toBeVisible({ timeout: 10_000 })

    // A 端开启远程访问
    await window.getByTestId('remote-access-enable').click()
    await expect(window.getByText('运行中')).toBeVisible({ timeout: 20_000 })

    // 读取配对码与端口
    const codeEl = window.getByTestId('remote-access-pair-code')
    await expect(codeEl).toBeVisible({ timeout: 10_000 })
    const pairCode = (await codeEl.innerText()).trim()
    expect(pairCode).toMatch(/^\d{6}$/)
    const port = Number((await window.getByTestId('remote-access-port').inputValue()).trim())
    expect(port).toBeGreaterThanOrEqual(1024)

    // A 端设置页展示浏览器访问地址
    await expect(window.getByTestId('remote-access-web-url').first()).toContainText('https://')

    // 安全围栏：未登录访问 API/下载/静态资源返回 401；伪造 Host / 跨站 Origin 返回 403；根路径不返回页面
    expect(await rawHttpsStatus(port, '/api/blob/file?path=/etc/passwd', { Host: `127.0.0.1:${port}` })).toBe(401)
    expect(await rawHttpsStatus(port, '/api/blob/download-zip', { Host: `127.0.0.1:${port}` })).toBe(401)
    expect(await rawHttpsStatus(port, '/assets/index.js', { Host: `127.0.0.1:${port}` })).toBe(401)
    expect(await rawHttpsStatus(port, '/WorkAvatar', { Host: 'evil.example' })).toBe(403)
    expect(await rawHttpsStatus(port, '/WorkAvatar', { Host: `127.0.0.1:${port}`, Origin: 'https://evil.example' })).toBe(403)
    expect(await rawHttpsStatus(port, '/WorkAvatar', { Host: `127.0.0.1:${port}`, 'Sec-Fetch-Site': 'cross-site' })).toBe(403)
    expect(await rawHttpsStatus(port, '/', { Host: `127.0.0.1:${port}` })).toBe(404)
    expect(await rawHttpsStatus(port, '/WorkAvatar', { Host: `127.0.0.1:${port}` })).toBe(200)

    const browser = await launchBrowser()
    try {
      const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: 'zh-CN' })
      const page = await context.newPage()
      const pageErrors: string[] = []
      page.on('pageerror', (err) => { pageErrors.push(err.message) })

      await page.goto(`https://127.0.0.1:${port}/WorkAvatar`, { waitUntil: 'domcontentloaded' })

      // 未登录返回配对登录页
      const codeInput = page.getByTestId('web-login-code')
      await expect(codeInput).toBeVisible({ timeout: 15_000 })
      // 配对码输入默认密文显示，可手动切换明文
      await expect(codeInput).toHaveAttribute('type', 'password')
      await page.getByTestId('web-login-toggle').click()
      await expect(codeInput).toHaveAttribute('type', 'text')
      await page.getByTestId('web-login-toggle').click()
      await expect(codeInput).toHaveAttribute('type', 'password')

      // 错误配对码给出提示
      const wrongCode = pairCode === '000000' ? '111111' : '000000'
      await codeInput.fill(wrongCode)
      await page.getByTestId('web-login-submit').click()
      await expect(page.getByTestId('web-login-error')).not.toHaveText('', { timeout: 10_000 })

      // 正确配对码登录，登录后加载应用（页面自动刷新）
      await codeInput.fill(pairCode)
      await page.getByTestId('web-login-submit').click()

      const webShell = new AppShellPage(page)
      await expect(page.locator('[data-nav-key="employees"]')).toBeVisible({ timeout: 30_000 })
      const badge = page.getByTestId('remote-window-badge')
      await expect(badge).toContainText('网页', { timeout: 20_000 })
      await expect(badge).toContainText('已连接', { timeout: 20_000 })

      // 配对码一次性：另一个未登录浏览器用旧配对码登录失败
      const context2 = await browser.newContext({ ignoreHTTPSErrors: true, locale: 'zh-CN' })
      const page2 = await context2.newPage()
      await page2.goto(`https://127.0.0.1:${port}/WorkAvatar`, { waitUntil: 'domcontentloaded' })
      await page2.getByTestId('web-login-code').fill(pairCode)
      await page2.getByTestId('web-login-submit').click()
      await expect(page2.getByTestId('web-login-error')).not.toHaveText('', { timeout: 10_000 })
      await expect(page2.locator('[data-nav-key="employees"]')).toHaveCount(0)
      await context2.close()

      // 浏览器中能看到 A 端数据（员工列表来自 A）
      await webShell.openEmployees()
      const webEmployees = new EmployeesPage(page)
      await expect(webEmployees.cardByName('E2E-Web-Employee')).toBeVisible({ timeout: 20_000 })

      // 插件渲染端经 /api/plugin 加载并调用 A 端插件能力（notes 页面可见）
      await webShell.openPluginRoute('notes')
      await expect(page.getByTestId('notes-create-inline')).toBeVisible({ timeout: 30_000 })

      // KMS 页面可用
      await webShell.openKms()
      await expect(page.getByTestId('kms-search-input')).toBeVisible({ timeout: 20_000 })

      // 浏览器中不显示“远程访问”设置页签（避免在网页端改 A 的远程配置）
      await webShell.openSettings()
      await expect(page.locator('.settings-tabs')).toBeVisible({ timeout: 15_000 })
      await expect(page.locator('.settings-tabs .ant-tabs-tab[data-node-key="remoteAccess"]')).toHaveCount(0)

      // 在浏览器中发起任务：真实执行在 A，流式回复经 WS 回传
      await webShell.openTasks()
      const webTasks = new TasksPage(page)
      await webTasks.expectReady()
      await webTasks.typeMessage('请回复：网页 E2E 消息')

      // 浏览器选择本地文件（普通文件 + 图片）：普通文件上传到 A 的 web-uploads；图片走附件落盘
      const uploadSource = testInfo.outputPath('web-upload.txt')
      fs.writeFileSync(uploadSource, 'hello from browser', 'utf8')
      await page.locator('.wa-composer input[type="file"]').setInputFiles([
        { name: 'web-upload.txt', mimeType: 'text/plain', buffer: Buffer.from('hello from browser', 'utf8') },
        { name: 'web-upload.txt', mimeType: 'text/plain', buffer: Buffer.from('hello from browser', 'utf8') },
        { name: 'web-e2e.png', mimeType: 'image/png', buffer: Buffer.from(PNG_BASE64, 'base64') },
      ])
      await expect(webTasks.editor).toContainText('web-upload.txt', { timeout: 15_000 })
      await expect(page.locator('.wa-image-thumb img[alt="web-e2e.png"]')).toBeVisible({ timeout: 15_000 })
      // 同一浏览器设备的上传归入同一个 8 位短码目录，同名文件自动追加后缀避免覆盖
      const uploadRoot = path.join(app.dataDir, 'web-uploads')
      await expect.poll(() => fs.existsSync(uploadRoot), { timeout: 10_000 }).toBe(true)
      await expect.poll(() => {
        try { return fs.readdirSync(uploadRoot) } catch { return [] }
      }, { timeout: 10_000 }).toHaveLength(1)
      const uploadDirs = fs.readdirSync(uploadRoot)
      expect(uploadDirs[0]).toMatch(/^[a-f0-9]{8}$/)
      const deviceDir = path.join(uploadRoot, uploadDirs[0])
      await expect.poll(() => fs.readdirSync(deviceDir).sort(), { timeout: 10_000 })
        .toEqual(['web-upload-1.txt', 'web-upload.txt'])

      await webTasks.sendButton.click()
      await webTasks.waitForReplyContains('E2E 回复')
      await webTasks.waitForIdle()
      await expect(webTasks.userMessages.last()).toContainText('网页 E2E 消息')

      // 图片附件经 /api/blob/attachment 代理加载成功（wa-attachment:// 已被浏览器桥重写）
      const userMsgImg = webTasks.userMessages.last().locator('img').first()
      await expect(userMsgImg).toBeVisible({ timeout: 15_000 })
      const imgSrc = await userMsgImg.getAttribute('src')
      expect(imgSrc || '').toMatch(/^\/api\/blob\/attachment\/[a-f0-9]{64}\.png(\?variant=llm)?$/)
      await expect.poll(
        () => userMsgImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0),
        { timeout: 15_000 },
      ).toBe(true)

      // 图片以多模态消息送达 A 的模型请求
      const streamRequest = [...mock.requests]
        .reverse()
        .find((request) => JSON.stringify(request.body?.messages ?? []).includes('image_url'))
      expect(streamRequest).toBeTruthy()
      const lastUser = [...(streamRequest?.body?.messages ?? [])].reverse().find((message: any) => message.role === 'user')
      expect(JSON.stringify(lastUser?.content)).toContain('data:image/png')

      // 产物预览：A 端工作区写入 Word 文档，浏览器端经 /api/blob/file 下载并渲染
      const conversations = await window.evaluate(async () => {
        const api = (window as any).electronAPI
        return api.conversation.listAll({ limit: 1 })
      })
      const workspacePath = conversations[0].workspace_path as string
      const report = new Document({
        sections: [{ children: [new Paragraph({ children: [new TextRun('E2E-DOCX-CONTENT')] })] }],
      })
      fs.mkdirSync(workspacePath, { recursive: true })
      fs.writeFileSync(path.join(workspacePath, 'e2e-report.docx'), await Packer.toBuffer(report))
      const workbook = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['E2E-XLSX-CONTENT', 'Value']]), 'Sheet1')
      XLSX.writeFile(workbook, path.join(workspacePath, 'e2e-report.xlsx'))
      const deck = new PptxGenJS()
      deck.addSlide().addText('E2E-PPTX-CONTENT', { x: 1, y: 1, w: 5, h: 1 })
      fs.writeFileSync(path.join(workspacePath, 'e2e-report.pptx'), await deck.write({ outputType: 'nodebuffer' }) as Buffer)
      await webTasks.openWorkspacePanel()
      await webTasks.openWorkspaceFiles()
      const filesTab = page.locator('.wa-panel-tab').filter({ hasText: '工作区文件' })
      const openWorkspaceFile = async (name: string) => {
        await filesTab.click()
        const file = page.locator('[data-testid="workspace-file"]').filter({ hasText: name }).first()
        await expect(file).toBeVisible({ timeout: 20_000 })
        await file.click()
      }
      await openWorkspaceFile('e2e-report.docx')
      await expect(page.getByText('E2E-DOCX-CONTENT').first()).toBeVisible({ timeout: 30_000 })
      await openWorkspaceFile('e2e-report.xlsx')
      await expect(page.getByRole('button', { name: 'Sheet1' })).toBeVisible({ timeout: 30_000 })
      await openWorkspaceFile('e2e-report.pptx')
      await expect(page.getByText('E2E-PPTX-CONTENT').first()).toBeVisible({ timeout: 30_000 })

      // 刷新后 Cookie 会话仍有效：直接进入应用而不是登录页；历史消息恢复
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(page.locator('[data-nav-key="employees"]')).toBeVisible({ timeout: 30_000 })
      await expect(page.getByTestId('web-login-code')).toHaveCount(0)
      const restoredTasks = new TasksPage(page)
      await expect(restoredTasks.taskItems).toHaveCount(1, { timeout: 20_000 })
      await restoredTasks.taskItems.first().click()
      await expect(restoredTasks.userMessages.last()).toContainText('网页 E2E 消息', { timeout: 20_000 })
      await expect(restoredTasks.assistantMessages.last()).toContainText('E2E 回复')

      // A 端任务列表可见浏览器发起的会话
      await new AppShellPage(window).openTasks()
      await expect(window.getByTestId('task-item')).toHaveCount(1, { timeout: 20_000 })

      // A 端「全部断开」后浏览器自动重连并原地恢复（不整页刷新、不重新下载资源）
      await page.evaluate(() => { (window as any).__waReconnectMarker = 'alive' })
      await new AppShellPage(window).openSettings()
      await settings.openTab('remoteAccess', /远程访问/)
      await expect(window.getByText('当前远程连接（1）')).toBeVisible({ timeout: 20_000 })
      await window.getByTestId('remote-access-disconnect-all').click()
      await expect(badge).toContainText('已连接', { timeout: 30_000 })
      await expect(page.locator('[data-nav-key="employees"]')).toBeVisible({ timeout: 30_000 })
      // 页面未刷新：内存标记仍在
      expect(await page.evaluate(() => (window as any).__waReconnectMarker)).toBe('alive')

      // 退出登录：回到配对登录页；配对码已消耗，重新生成后可再次登录
      await page.getByTestId('remote-web-logout').click()
      await expect(page.getByTestId('web-login-code')).toBeVisible({ timeout: 20_000 })
      await window.getByTestId('remote-access-generate-pairing').click()
      const newCodeEl = window.getByTestId('remote-access-pair-code')
      await expect(newCodeEl).toBeVisible({ timeout: 10_000 })
      const newCode = (await newCodeEl.innerText()).trim()
      expect(newCode).toMatch(/^\d{6}$/)
      await page.getByTestId('web-login-code').fill(newCode)
      await page.getByTestId('web-login-submit').click()
      await expect(page.locator('[data-nav-key="employees"]')).toBeVisible({ timeout: 30_000 })
      await expect(page.getByTestId('remote-window-badge')).toContainText('已连接', { timeout: 20_000 })

      // A 端已配对设备列表中出现网页浏览器
      await expect(window.getByText('网页浏览器').first()).toBeVisible({ timeout: 20_000 })

      expect(pageErrors).toEqual([])
    } finally {
      await browser.close()
    }
  })

  test('手机大图附件：浏览器端压缩后经 HTTP 上传，消息缩略图使用压缩变体', async ({ app }) => {
    await app.seed({ employee: { name: 'E2E-Web-LargeImage' }, locale: 'zh-CN' })
    const { pairCode, port } = await enableWebRemote(app.window)
    // 构造 >1MB 的高分辨率 JPEG（随机像素避免被高压缩比）
    const width = 2400
    const height = 1800
    const raw = crypto.randomBytes(width * height * 3)
    const largeJpeg = await sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality: 100 }).toBuffer()
    expect(largeJpeg.length).toBeGreaterThan(1_000_000)

    const browser = await launchBrowser()
    try {
      const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: 'zh-CN' })
      const page = await context.newPage()
      const pageErrors: string[] = []
      page.on('pageerror', (err) => { pageErrors.push(err.message) })
      await openWebSession(page, port, pairCode)
      await new AppShellPage(page).openTasks()
      const webTasks = new TasksPage(page)
      await webTasks.expectReady()

      await page.locator('.wa-composer input[type="file"]').setInputFiles([
        { name: 'big-photo.jpg', mimeType: 'image/jpeg', buffer: largeJpeg },
      ])
      await expect(page.locator('.wa-image-thumb img[alt="big-photo.jpg"]')).toBeVisible({ timeout: 20_000 })
      await webTasks.typeMessage('大图附件测试')
      await webTasks.sendButton.click()
      await webTasks.waitForReplyContains('E2E 回复')
      await webTasks.waitForIdle()

      // 大图已压缩为 JPEG 落盘附件，缩略图指向宿主机 LLM 压缩变体（webp），不再直接下发原图
      const msgImg = webTasks.userMessages.last().locator('img').first()
      await expect(msgImg).toBeVisible({ timeout: 15_000 })
      const src = await msgImg.getAttribute('src')
      expect(src || '').toMatch(/^\/api\/blob\/attachment\/[a-f0-9]{64}\.jpe?g\?variant=llm$/)
      await expect.poll(
        () => msgImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0),
        { timeout: 15_000 },
      ).toBe(true)
      // 原图被缩放到不超过 2048 边长
      const savedSizes = await page.evaluate(async (url) => {
        const res = await fetch(url)
        const blob = await res.blob()
        const bitmap = await createImageBitmap(blob)
        const out = { width: bitmap.width, height: bitmap.height }
        bitmap.close()
        return out
      }, (src || '').replace(/\?variant=llm$/, ''))
      expect(Math.max(savedSizes.width, savedSizes.height)).toBeLessThanOrEqual(2048)
      expect(pageErrors).toEqual([])
    } finally {
      await browser.close()
    }
  })

  test('连续输错配对码触发锁定，正确配对码也被拒绝', async ({ app }) => {
    await app.seed({ employee: { name: 'E2E-Web-Lock' }, locale: 'zh-CN' })
    const { window } = app
    await new AppShellPage(window).openSettings()
    const settings = new SettingsPage(window)
    await settings.openTab('remoteAccess', /远程访问/)

    await window.getByTestId('remote-access-enable').click()
    await expect(window.getByText('运行中')).toBeVisible({ timeout: 20_000 })
    const codeEl = window.getByTestId('remote-access-pair-code')
    await expect(codeEl).toBeVisible({ timeout: 10_000 })
    const pairCode = (await codeEl.innerText()).trim()
    const port = Number((await window.getByTestId('remote-access-port').inputValue()).trim())
    const wrongCode = pairCode === '000000' ? '111111' : '000000'

    const browser = await launchBrowser()
    try {
      const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: 'zh-CN' })
      const page = await context.newPage()
      await page.goto(`https://127.0.0.1:${port}/WorkAvatar`, { waitUntil: 'domcontentloaded' })
      const codeInput = page.getByTestId('web-login-code')
      const errorEl = page.getByTestId('web-login-error')
      await expect(codeInput).toBeVisible({ timeout: 15_000 })

      for (let i = 0; i < 5; i += 1) {
        await codeInput.fill(wrongCode)
        await page.getByTestId('web-login-submit').click()
        await expect(errorEl).not.toHaveText('', { timeout: 10_000 })
      }
      await expect(errorEl).toContainText('锁定', { timeout: 10_000 })

      // 锁定期间即使输入正确配对码也拒绝登录
      await codeInput.fill(pairCode)
      await page.getByTestId('web-login-submit').click()
      await expect(errorEl).toContainText('锁定', { timeout: 10_000 })
      await expect(page.locator('[data-nav-key="employees"]')).toHaveCount(0)
    } finally {
      await browser.close()
    }
  })

  test('固定配对码：强度校验、免主机配对码登录并与一次性配对码并存', async ({ app }) => {
    await app.seed({ employee: { name: 'E2E-Web-FixedCode' }, locale: 'zh-CN' })
    const { window } = app
    const { pairCode, port } = await enableWebRemote(window)

    // 弱固定配对码被拒绝
    await window.getByTestId('remote-access-fixed-code').fill('weakpass1')
    await window.getByTestId('remote-access-save-fixed-code').click()
    await expect(window.getByText('固定配对码需为 9-15 位，且同时包含大写字母、小写字母、数字和特殊符号（不能含空格）').first()).toBeVisible({ timeout: 10_000 })
    await expect(window.getByTestId('remote-access-fixed-code-enabled')).toHaveCount(0)

    // 合法固定配对码：保存后与一次性配对码同时可用
    const fixedCode = 'Admin@2026!'
    await window.getByTestId('remote-access-fixed-code').fill(fixedCode)
    await window.getByTestId('remote-access-save-fixed-code').click()
    await expect(window.getByTestId('remote-access-fixed-code-enabled')).toBeVisible({ timeout: 10_000 })
    await expect(window.getByTestId('remote-access-pair-code')).toBeVisible({ timeout: 10_000 })

    const browser = await launchBrowser()
    try {
      const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: 'zh-CN' })
      const page = await context.newPage()
      await page.goto(`https://127.0.0.1:${port}/WorkAvatar`, { waitUntil: 'domcontentloaded' })
      await page.getByTestId('web-login-code').fill(fixedCode)
      await page.getByTestId('web-login-submit').click()
      await expect(page.locator('[data-nav-key="employees"]')).toBeVisible({ timeout: 30_000 })

      // 退出登录后固定配对码仍可再次使用（非一次性）
      await page.getByTestId('remote-web-logout').click()
      await expect(page.getByTestId('web-login-code')).toBeVisible({ timeout: 20_000 })
      await page.getByTestId('web-login-code').fill(fixedCode)
      await page.getByTestId('web-login-submit').click()
      await expect(page.locator('[data-nav-key="employees"]')).toBeVisible({ timeout: 30_000 })

      // 同时仍可使用一次性配对码登录（两种方式并存）
      const context2 = await browser.newContext({ ignoreHTTPSErrors: true, locale: 'zh-CN' })
      const page2 = await context2.newPage()
      await page2.goto(`https://127.0.0.1:${port}/WorkAvatar`, { waitUntil: 'domcontentloaded' })
      await page2.getByTestId('web-login-code').fill(pairCode)
      await page2.getByTestId('web-login-submit').click()
      await expect(page2.locator('[data-nav-key="employees"]')).toBeVisible({ timeout: 30_000 })
      await context2.close()

      // 清除固定配对码后一次性配对码仍然可用
      await window.getByTestId('remote-access-clear-fixed-code').click()
      await window.getByRole('button', { name: /确\s*定/ }).last().click()
      await expect(window.getByTestId('remote-access-fixed-code-enabled')).toHaveCount(0, { timeout: 10_000 })
      await expect(window.getByTestId('remote-access-pair-code')).toBeVisible({ timeout: 10_000 })
    } finally {
      await browser.close()
    }
  })

  test('首页路径门禁与吊销全部设备凭证', async ({ app }) => {
    await app.seed({ employee: { name: 'E2E-Web-Credential' }, locale: 'zh-CN' })
    const { window } = app
    const { pairCode, port } = await enableWebRemote(window)

    // A 端展示的访问地址必须带 /WorkAvatar
    await expect(window.getByTestId('remote-access-web-url').first()).toContainText('/WorkAvatar')
    // 地址说明默认不展示，hover 信息图标才显示
    await expect(window.getByText('请使用带 /WorkAvatar 的完整地址访问').first()).toHaveCount(0)
    await window.getByTestId('remote-access-web-hint-tip').hover()
    await expect(window.getByText('请使用带 /WorkAvatar 的完整地址访问').first()).toBeVisible({ timeout: 10_000 })
    await window.getByTestId('remote-access-web-url').first().hover()

    // 直接访问 IP:端口 / 旧路径不返回页面；仅 /WorkAvatar 返回登录页
    expect(await rawHttpsStatus(port, '/', { Host: `127.0.0.1:${port}` })).toBe(404)
    expect(await rawHttpsStatus(port, '/index.html', { Host: `127.0.0.1:${port}` })).toBe(404)
    expect(await rawHttpsStatus(port, '/login', { Host: `127.0.0.1:${port}` })).toBe(404)
    expect(await rawHttpsStatus(port, '/WorkAvatar', { Host: `127.0.0.1:${port}` })).toBe(200)
    // 未登录不能访问 API 与静态资源
    expect(await rawHttpsStatus(port, '/api/auth/status', { Host: `127.0.0.1:${port}` })).toBe(401)
    expect(await rawHttpsStatus(port, '/assets/not-exist.js', { Host: `127.0.0.1:${port}` })).toBe(401)
    // PWA 清单与图标可被浏览器无 Cookie 拉取（添加到主屏幕）
    expect(await rawHttpsStatus(port, '/manifest.webmanifest', { Host: `127.0.0.1:${port}` })).toBe(200)
    expect(await rawHttpsStatus(port, '/icon-192.png', { Host: `127.0.0.1:${port}` })).toBe(200)

    const browser = await launchBrowser()
    try {
      const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: 'zh-CN' })
      const page = await context.newPage()
      await openWebSession(page, port, pairCode)

      // A 端设备列表展示已登录设备与凭证有效期
      await expect(window.getByText('网页浏览器').first()).toBeVisible({ timeout: 20_000 })
      await expect(window.getByText('凭证有效期至').first()).toBeVisible({ timeout: 20_000 })
      await expect(window.getByText('在线').first()).toBeVisible({ timeout: 20_000 })

      // 已登录设备支持折叠/展开
      await expect(window.getByTestId('remote-access-device-list')).toBeVisible({ timeout: 10_000 })
      await window.getByTestId('remote-access-toggle-devices').click()
      await expect(window.getByTestId('remote-access-device-list')).toHaveCount(0, { timeout: 10_000 })
      await window.getByTestId('remote-access-toggle-devices').click()
      await expect(window.getByTestId('remote-access-device-list')).toBeVisible({ timeout: 10_000 })

      // 审计日志默认折叠，点击后可展开
      await expect(window.getByTestId('remote-access-toggle-audit')).toBeVisible({ timeout: 10_000 })
      await window.getByTestId('remote-access-toggle-audit').click()
      await expect(window.getByText('网页配对登录').first()).toBeVisible({ timeout: 10_000 })

      // 吊销全部设备凭证：浏览器立即断开并回到配对登录页
      await window.getByTestId('remote-access-revoke-all').click()
      await window.getByRole('button', { name: /确\s*定/ }).last().click()
      await expect(page.getByTestId('web-login-code')).toBeVisible({ timeout: 20_000 })
      await expect(page.locator('[data-nav-key="employees"]')).toHaveCount(0)

      // 删除已吊销的设备记录：列表清空
      await expect(window.locator('[data-testid^="remote-access-delete-"]').first()).toBeVisible({ timeout: 10_000 })
      await window.locator('[data-testid^="remote-access-delete-"]').first().click()
      await window.getByRole('button', { name: /确\s*定/ }).last().click()
      await expect(window.getByText('暂无已登录设备')).toBeVisible({ timeout: 10_000 })
    } finally {
      await browser.close()
    }
  })

  test('连续非法探测触发端口扫描临时封禁', async ({ app }) => {
    await app.seed({ employee: { name: 'E2E-Web-ScanBan' }, locale: 'zh-CN' })
    const { window } = app
    const { port } = await enableWebRemote(window)

    for (let i = 0; i < PORT_SCAN_SUSPICIOUS_THRESHOLD; i += 1) {
      expect(await rawHttpsStatus(port, '/', { Host: `127.0.0.1:${port}` })).toBe(404)
    }
    let blocked = false
    try {
      await rawHttpsStatus(port, '/WorkAvatar', { Host: `127.0.0.1:${port}` })
    } catch {
      blocked = true
    }
    expect(blocked).toBe(true)
  })

  test('宿主机文件：浏览、预览、添加到对话并选择宿主机工作区目录', async ({ app }, testInfo) => {
    await app.seed({ employee: { name: 'E2E-Host-Employee', rules: '负责宿主机文件测试。' }, locale: 'zh-CN' })
    const { window, mock } = app
    const rawHostDir = testInfo.outputPath('host-files')
    fs.mkdirSync(rawHostDir, { recursive: true })
    const hostDir = fs.realpathSync.native(rawHostDir)
    const hostFile = path.join(hostDir, 'host-note.txt')
    const secretFile = path.join(hostDir, '.env')
    fs.writeFileSync(hostFile, 'HOST-NOTE-CONTENT', 'utf8')
    fs.writeFileSync(secretFile, 'HOST-SECRET=1', 'utf8')

    await new AppShellPage(window).openSettings()
    const settings = new SettingsPage(window)
    await settings.openTab('remoteAccess', /远程访问/)
    await window.getByTestId('remote-access-enable').click()
    await expect(window.getByText('运行中')).toBeVisible({ timeout: 20_000 })
    const codeEl = window.getByTestId('remote-access-pair-code')
    await expect(codeEl).toBeVisible({ timeout: 10_000 })
    const pairCode = (await codeEl.innerText()).trim()
    const port = Number((await window.getByTestId('remote-access-port').inputValue()).trim())

    const browser = await launchBrowser()
    try {
      const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: 'zh-CN', acceptDownloads: true })
      const page = await context.newPage()
      const pageErrors: string[] = []
      page.on('pageerror', (err) => { pageErrors.push(err.message) })
      await page.goto(`https://127.0.0.1:${port}/WorkAvatar`, { waitUntil: 'domcontentloaded' })
      await page.getByTestId('web-login-code').fill(pairCode)
      await page.getByTestId('web-login-submit').click()
      await expect(page.locator('[data-nav-key="employees"]')).toBeVisible({ timeout: 30_000 })

      const webShell = new AppShellPage(page)
      await webShell.openTasks()
      const webTasks = new TasksPage(page)
      await webTasks.expectReady()

      // 打开宿主机文件选择器并导航到宿主机目录
      await page.getByTestId('chat-host-files').click()
      const picker = page.getByTestId('host-file-picker')
      await expect(picker).toBeVisible({ timeout: 15_000 })
      await page.getByTestId('host-fs-path').fill(hostDir)
      await page.getByTestId('host-fs-path').press('Enter')
      const fileRow = picker.locator('[data-testid="host-fs-file"][data-name="host-note.txt"]')
      await expect(fileRow).toBeVisible({ timeout: 15_000 })
      // 敏感文件不出现在列表中，直接请求也被拒绝；文件响应带沙箱 CSP
      await expect(picker.locator('[data-testid="host-fs-file"][data-name=".env"]')).toHaveCount(0)
      const securityProbe = await page.evaluate(async ({ secret, hostFile: file, dbKey }) => {
        const status = async (p: string) => (await fetch(`/api/blob/file?path=${encodeURIComponent(p)}`)).status
        const headers = await fetch(`/api/blob/file?path=${encodeURIComponent(file)}`)
        return {
          secretStatus: await status(secret),
          dbKeyStatus: await status(dbKey),
          csp: headers.headers.get('content-security-policy') || '',
          nosniff: headers.headers.get('x-content-type-options') || '',
        }
      }, {
        secret: secretFile,
        hostFile,
        dbKey: path.join(app.dataDir, 'remote', 'tls', 'server.key'),
      })
      expect(securityProbe.secretStatus).toBe(403)
      expect(securityProbe.dbKeyStatus).toBe(403)
      expect(securityProbe.csp).toContain('sandbox')
      expect(securityProbe.nosniff).toBe('nosniff')

      // 预览宿主机文件（路径位于 dataDir 之外）
      await fileRow.getByTestId('host-fs-preview').click()
      const previewWrap = page.getByTestId('host-file-preview')
      await expect(previewWrap).toBeVisible({ timeout: 20_000 })
      await expect(page.getByText('HOST-NOTE-CONTENT').first()).toBeVisible({ timeout: 20_000 })
      await expect(page.getByTestId('host-fs-preview-download')).toBeVisible()
      await page.locator('.ant-modal').filter({ has: previewWrap }).locator('.ant-modal-close').click()
      await expect(previewWrap).toHaveCount(0, { timeout: 10_000 })

      // 单文件下载
      const [fileDownload] = await Promise.all([
        page.waitForEvent('download'),
        fileRow.getByTestId('host-fs-download').click(),
      ])
      expect(fileDownload.suggestedFilename()).toBe('host-note.txt')
      expect(fs.readFileSync(await fileDownload.path(), 'utf8')).toBe('HOST-NOTE-CONTENT')

      // 下载当前文件夹（zip，跳过敏感文件）
      const [dirDownload] = await Promise.all([
        page.waitForEvent('download'),
        page.getByTestId('host-fs-download-dir').click(),
      ])
      expect(dirDownload.suggestedFilename()).toBe('host-files.zip')
      const zipEntries = new AdmZip(fs.readFileSync(await dirDownload.path())).getEntries().map((entry) => entry.entryName)
      expect(zipEntries).toContain('host-files/host-note.txt')
      expect(zipEntries.some((name) => name.includes('.env'))).toBe(false)

      // 固定文件夹：星标当前目录 → 切走 → 从侧栏固定项返回
      await page.getByTestId('host-fs-pin').click()
      const bookmarkItem = picker.locator('[data-testid="host-fs-bookmark-item"]')
      await expect(bookmarkItem).toHaveCount(1)
      await expect(bookmarkItem).toContainText('host-files')
      await page.getByTestId('host-fs-path').fill(path.dirname(hostDir))
      await page.getByTestId('host-fs-path').press('Enter')
      await expect(picker.locator('[data-testid="host-fs-dir"][data-name="host-files"]')).toBeVisible({ timeout: 15_000 })
      await bookmarkItem.click()
      await expect(fileRow).toBeVisible({ timeout: 15_000 })

      // 新建标签并赋予文件 → 标签视图可查看 → 偏好持久化到 localStorage
      await page.getByTestId('host-fs-tag-add').click()
      await page.getByTestId('host-fs-tag-name-input').fill('重要')
      await page.getByTestId('host-fs-tag-name-input').press('Enter')
      const tagItem = picker.locator('[data-testid="host-fs-tag-item"][data-name="重要"]')
      await expect(tagItem).toBeVisible({ timeout: 10_000 })
      await fileRow.getByTestId('host-fs-row-tag').click()
      await page.locator('[data-testid="host-fs-tag-option"][data-name="重要"]').click()
      await tagItem.click()
      await expect(page.getByTestId('host-fs-tag-view-header')).toContainText('重要')
      await expect(picker.locator('[data-testid="host-fs-tagged-item"][data-name="host-note.txt"]')).toBeVisible({ timeout: 10_000 })
      const storedPrefs = await page.evaluate(() => localStorage.getItem('wa.hostFs.prefs.v1') || '')
      expect(storedPrefs).toContain('host-files')
      expect(storedPrefs).toContain('重要')
      await bookmarkItem.click()
      await expect(fileRow).toBeVisible({ timeout: 15_000 })

      // 选中并添加到对话：令牌直接引用宿主机原路径，不复制到 web-uploads
      await fileRow.click()
      await page.getByTestId('host-fs-add').click()
      await expect(picker).toHaveCount(0, { timeout: 10_000 })
      const token = page.locator('.chat-input-file-token[data-name="host-note.txt"]')
      await expect(token).toBeVisible({ timeout: 10_000 })
      await expect(token).toHaveAttribute('data-path', hostFile)

      await webTasks.sendButton.click()
      await webTasks.waitForReplyContains('E2E 回复')
      await webTasks.waitForIdle()
      const hostRequest = [...mock.requests].reverse().find((request) => JSON.stringify(request.body?.messages ?? []).includes('host-note.txt'))
      expect(hostRequest).toBeTruthy()
      expect(fs.existsSync(path.join(app.dataDir, 'web-uploads'))).toBe(false)

      // 新任务工作区：浏览器中直接选择宿主机目录作为任务工作区
      await webTasks.startNewTask()
      await page.getByTestId('chat-workspace-trigger').click()
      await page.getByText('选择工作区目录').click()
      const dirPicker = page.getByTestId('host-file-picker')
      await expect(dirPicker).toBeVisible({ timeout: 15_000 })
      await page.getByTestId('host-fs-path').fill(hostDir)
      await page.getByTestId('host-fs-path').press('Enter')
      await expect(dirPicker.locator('[data-testid="host-fs-file"][data-name="host-note.txt"]')).toBeVisible({ timeout: 15_000 })
      await page.getByTestId('host-fs-select-dir').click()
      await expect(page.getByTestId('host-fs-select-dir')).toHaveCount(0, { timeout: 10_000 })
      await expect(page.getByTestId('chat-workspace-trigger')).toContainText('host-files', { timeout: 10_000 })

      await webTasks.typeMessage('请使用宿主机目录')
      await webTasks.sendButton.click()
      await webTasks.waitForReplyContains('E2E 回复')
      await webTasks.waitForIdle()
      const conversations = await window.evaluate(async () => {
        const api = (window as any).electronAPI
        return api.conversation.listAll({ limit: 1 })
      })
      expect(conversations[0].workspace_path).toBe(hostDir)

      expect(pageErrors).toEqual([])
    } finally {
      await browser.close()
    }
  })

  test('浏览器权限确认：允许后宿主机落盘，拒绝后不落盘', async ({ app }) => {
    await app.seed({ employee: { name: 'E2E-Web-Permission', rules: '负责权限确认测试。' }, locale: 'zh-CN' })
    const { window } = app
    const { pairCode, port } = await enableWebRemote(window)
    const browser = await launchBrowser()
    try {
      const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: 'zh-CN' })
      const page = await context.newPage()
      const pageErrors: string[] = []
      page.on('pageerror', (err) => { pageErrors.push(err.message) })
      await openWebSession(page, port, pairCode)
      await new AppShellPage(page).openTasks()
      const webTasks = new TasksPage(page)
      await webTasks.expectReady()

      // 工作区外写入：浏览器收到内联确认卡，允许一次后宿主机真实落盘
      await webTasks.send('[[tool:file_write]] 写入工作区外文件')
      await expect(webTasks.interactionCard).toBeVisible({ timeout: 30_000 })
      await expect(webTasks.interactionCard).toContainText('e2e-permission.txt')
      await webTasks.approveOnce()
      await webTasks.waitForReplyContains('E2E 回复')
      await webTasks.waitForIdle()
      const target = path.resolve(await latestWorkspacePath(window), '../e2e-permission.txt')
      await expect.poll(() => fs.existsSync(target), { timeout: 20_000 }).toBe(true)
      expect(fs.readFileSync(target, 'utf-8')).toBe('E2E-PERMISSION-CONTENT')
      fs.rmSync(target, { force: true })

      // 拒绝授权：工具返回错误，宿主机不落盘
      await webTasks.startNewTask()
      await webTasks.send('[[tool:file_write]] 请求被拒绝的写入')
      await expect(webTasks.interactionCard).toBeVisible({ timeout: 30_000 })
      await webTasks.rejectInteraction()
      await webTasks.waitForIdle()
      await expect(webTasks.toolCallSegments('file_write')).toHaveCount(1)
      await expect(webTasks.toolCallSegments('file_write')).toHaveAttribute('data-status', 'error')
      expect(fs.existsSync(target)).toBe(false)
      expect(pageErrors).toEqual([])
    } finally {
      await browser.close()
    }
  })

  test('浏览器任务工作区：文件预览与终端命令', async ({ app }) => {
    await app.seed({ employee: { name: 'E2E-Web-Workspace', rules: '负责工作区测试。' }, locale: 'zh-CN' })
    const { window } = app
    const { pairCode, port } = await enableWebRemote(window)
    const browser = await launchBrowser()
    try {
      const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: 'zh-CN' })
      const page = await context.newPage()
      const pageErrors: string[] = []
      page.on('pageerror', (err) => { pageErrors.push(err.message) })
      await openWebSession(page, port, pairCode)
      await new AppShellPage(page).openTasks()
      const webTasks = new TasksPage(page)
      await webTasks.expectReady()

      await webTasks.send('[[tool:file_write_local]] 写入工作区产物')
      await webTasks.waitForReplyContains('E2E 回复')
      await webTasks.waitForIdle()
      await webTasks.send('[[tool:report_generated_files]] 声明工作区产物')
      await webTasks.waitForReplyContains('E2E 回复')
      await webTasks.waitForIdle()

      // 对话产物下载：浏览器端直接下载到本地
      const chatDownloadPromise = page.waitForEvent('download')
      await page.locator('[data-testid="generated-file-download"]').first().click()
      const chatDownload = await chatDownloadPromise
      expect(chatDownload.suggestedFilename()).toBe('e2e-artifact.txt')
      expect(fs.readFileSync((await chatDownload.path())!, 'utf-8')).toBe('E2E-ARTIFACT-CONTENT')

      // 工作区文件树读取 A 端工作区并预览文本产物
      await webTasks.openWorkspacePanel()
      await webTasks.openWorkspaceFiles()
      const file = page.locator('[data-testid="workspace-file"]').filter({ hasText: 'e2e-artifact.txt' }).first()
      await expect(file).toBeVisible({ timeout: 20_000 })

      // 侧边栏文件下载按钮
      const treeDownloadPromise = page.waitForEvent('download')
      await file.locator('[data-testid="workspace-file-download"]').click()
      const treeDownload = await treeDownloadPromise
      expect(treeDownload.suggestedFilename()).toBe('e2e-artifact.txt')
      expect(fs.readFileSync((await treeDownload.path())!, 'utf-8')).toBe('E2E-ARTIFACT-CONTENT')

      await file.click()
      await expect(page.getByText('E2E-ARTIFACT-CONTENT').first()).toBeVisible({ timeout: 20_000 })

      // 预览面板内下载
      const previewDownloadPromise = page.waitForEvent('download')
      await page.getByTestId('file-preview-download').click()
      const previewDownload = await previewDownloadPromise
      expect(previewDownload.suggestedFilename()).toBe('e2e-artifact.txt')

      // 工作区面板产物列表下载
      await page.getByTestId('workspace-panel-home').click()
      const artifactDownloadPromise = page.waitForEvent('download')
      await page.getByTestId('workspace-artifact-download').first().click()
      const artifactDownload = await artifactDownloadPromise
      expect(artifactDownload.suggestedFilename()).toBe('e2e-artifact.txt')
      expect(fs.readFileSync((await artifactDownload.path())!, 'utf-8')).toBe('E2E-ARTIFACT-CONTENT')

      // 工作区终端在 A 端执行命令并回传输出
      await page.getByTestId('workspace-start-terminal').click()
      await expect(page.getByTestId('task-terminal')).toBeVisible({ timeout: 15_000 })
      await webTasks.runTerminalCommand('echo E2E-WEB-TERMINAL')
      await expect(page.locator('.xterm-rows')).toContainText('E2E-WEB-TERMINAL', { timeout: 20_000 })
      expect(pageErrors).toEqual([])
    } finally {
      await browser.close()
    }
  })
})
