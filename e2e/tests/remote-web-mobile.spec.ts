import { chromium, type Page } from 'playwright'
import { expect, test } from '../fixtures/app.fixture'
import { AppShellPage } from '../pages/app-shell.page'
import { SettingsPage } from '../pages/settings.page'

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

test.describe('远程访问 · 移动端浏览器', () => {
  test('手机视口：底部导航、任务侧栏抽屉、全屏工作区面板与流式对话', async ({ app }) => {
    await app.seed({ employee: { name: 'E2E-Mobile-Employee', rules: '负责移动端远程测试。' }, locale: 'zh-CN' })
    const { pairCode, port } = await enableWebRemote(app.window)

    const browser = await launchBrowser()
    try {
      const context = await browser.newContext({
        ignoreHTTPSErrors: true,
        locale: 'zh-CN',
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
        deviceScaleFactor: 2,
      })
      const page = await context.newPage()
      const pageErrors: string[] = []
      page.on('pageerror', (err) => { pageErrors.push(err.message) })

      await page.goto(`https://127.0.0.1:${port}/WorkAvatar`, { waitUntil: 'domcontentloaded' })

      // 登录页：支持 viewport-fit=cover 与移动端输入尺寸
      const viewportMeta = await page.locator('meta[name="viewport"]').getAttribute('content')
      expect(viewportMeta).toContain('viewport-fit=cover')
      const codeInput = page.getByTestId('web-login-code')
      await expect(codeInput).toBeVisible({ timeout: 15_000 })
      const loginFontSize = await codeInput.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))
      expect(loginFontSize).toBeGreaterThanOrEqual(16)

      await codeInput.fill(pairCode)
      await page.getByTestId('web-login-submit').click()
      await expect(page.locator('[data-nav-key="employees"]')).toBeVisible({ timeout: 30_000 })

      // 底部导航：宽度撑满视口、贴近屏幕底部，并显示文字标签
      const siderBox = await page.locator('.app-sider').boundingBox()
      expect(siderBox).not.toBeNull()
      expect(siderBox!.width).toBeGreaterThan(380)
      expect(siderBox!.y + siderBox!.height).toBeGreaterThan(838)
      await expect(page.locator('.app-sider .ant-menu-title-content').first()).toBeVisible()

      // 进入任务页：窄屏默认收起侧栏，输入区直接可用
      await page.locator('[data-nav-key="tasks"]').click()
      await expect(page.getByTestId('chat-input-editor')).toBeVisible({ timeout: 20_000 })
      await expect(page.getByTestId('task-sidebar')).toHaveCount(0)
      await expect(page.getByTestId('task-sidebar-open')).toBeVisible()

      // 页面无横向溢出
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
      expect(overflow).toBeLessThanOrEqual(1)

      // 任务侧栏以抽屉浮层展开，点击遮罩关闭
      await page.getByTestId('task-sidebar-open').click()
      const drawer = page.getByTestId('task-sidebar')
      await expect(drawer).toBeVisible()
      const drawerBox = await drawer.boundingBox()
      expect(drawerBox).not.toBeNull()
      expect(drawerBox!.width).toBeLessThanOrEqual(341)
      await expect(page.getByTestId('task-sidebar-backdrop')).toBeVisible()
      const backdropBox = await page.getByTestId('task-sidebar-backdrop').boundingBox()
      expect(backdropBox).not.toBeNull()
      await page.getByTestId('task-sidebar-backdrop').click({
        position: { x: backdropBox!.width - 12, y: Math.min(240, backdropBox!.height - 12) },
      })
      await expect(page.getByTestId('task-sidebar')).toHaveCount(0)

      // 触屏输入：编辑器字号不小于 16px（避免 iOS 聚焦自动放大）
      const editorFontSize = await page.getByTestId('chat-input-editor').evaluate((el) => parseFloat(getComputedStyle(el).fontSize))
      expect(editorFontSize).toBeGreaterThanOrEqual(16)

      // 发送消息并收到 A 端流式回复
      const editor = page.getByTestId('chat-input-editor')
      await editor.click()
      await editor.fill('移动端测试消息')
      await expect(editor).toHaveText('移动端测试消息')
      await page.getByTestId('chat-send').click()
      await expect(page.locator('[data-testid="message-bubble"][data-role="assistant"]').last())
        .toContainText('E2E 回复', { timeout: 45_000 })

      // 工作区面板在小屏下铺满内容区
      await page.getByTestId('workspace-panel-toggle').click()
      const panel = page.getByTestId('workspace-panel')
      await expect(panel).toBeVisible()
      const panelBox = await panel.boundingBox()
      expect(panelBox).not.toBeNull()
      expect(panelBox!.width).toBeGreaterThan(370)
      expect(panelBox!.height).toBeGreaterThan(600)

      // 设置页：左侧页签切换为顶部横向页签
      await page.locator('[data-nav-key="settings"]').click()
      await expect(page.locator('.settings-tabs')).toBeVisible({ timeout: 20_000 })
      const navBox = await page.locator('.settings-tabs .ant-tabs-nav').boundingBox()
      const contentBox = await page.locator('.settings-tabs .ant-tabs-body-holder').boundingBox()
      expect(navBox).not.toBeNull()
      expect(contentBox).not.toBeNull()
      expect(navBox!.width).toBeGreaterThan(340)
      expect(navBox!.y).toBeLessThan(contentBox!.y)

      expect(pageErrors).toEqual([])
      await context.close()
    } finally {
      await browser.close()
    }
  })
})
