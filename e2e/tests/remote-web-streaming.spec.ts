import { chromium, type Page } from 'playwright'
import { expect, test } from '../fixtures/app.fixture'
import { AppShellPage } from '../pages/app-shell.page'
import { TasksPage } from '../pages/tasks.page'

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

/** A 端开启远程访问并签发配对码 */
async function enableRemote(window: Page): Promise<{ port: number; code: string }> {
  return window.evaluate(async () => {
    const api = (window as any).electronAPI
    const res = await api.remote.setEnabled({ enabled: true })
    const pairing = await api.remote.generatePairing()
    return { port: res?.status?.port as number, code: pairing?.code as string }
  })
}

async function loginWeb(page: Page, port: number, code: string): Promise<void> {
  await page.goto(`https://127.0.0.1:${port}/WorkAvatar`, { waitUntil: 'domcontentloaded' })
  await page.getByTestId('web-login-code').fill(code)
  await page.getByTestId('web-login-submit').click()
  await expect(page.locator('[data-nav-key="employees"]')).toBeVisible({ timeout: 30_000 })
}

async function lastAssistantSegmentTypes(window: Page): Promise<string[]> {
  return window.evaluate(async () => {
    const api = (window as any).electronAPI
    const convs = await api.conversation.listAll({ limit: 1 })
    const res = await api.conversation.getMessages(convs[0].id)
    const last = [...(res?.messages || [])].reverse().find((m: any) => m.role === 'assistant')
    return (last?.segments || []).map((s: any) => s.type)
  })
}

test.describe('远程访问 · 网页发起任务的输出过程同步', () => {
  test('网页在同一任务发起流式回复，宿主机任务页可见思考与工具调用过程', async ({ app }) => {
    await app.seed({ employee: { name: 'E2E-Stream-Employee', rules: '负责远程流式同步测试。' }, locale: 'zh-CN' })
    const { window } = app

    await new AppShellPage(window).openTasks()
    const hostTasks = new TasksPage(window)
    await hostTasks.expectReady()
    await hostTasks.send('宿主机先创建一个任务')
    await hostTasks.waitForReplyContains('E2E 回复')
    await hostTasks.waitForIdle()

    const remote = await enableRemote(window)
    const browser = await launchBrowser()
    try {
      const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: 'zh-CN' })
      const page = await context.newPage()
      await loginWeb(page, remote.port, remote.code)

      await new AppShellPage(page).openTasks()
      const webTasks = new TasksPage(page)
      await webTasks.expectReady()
      await expect(webTasks.taskItems).toHaveCount(1, { timeout: 20_000 })
      await webTasks.taskItems.first().click()
      await expect(webTasks.assistantMessages.last()).toContainText('E2E 回复', { timeout: 20_000 })

      // 网页在宿主机正打开的任务里发起带思考 + 工具调用 + 慢速流式的回复
      await webTasks.send('[[thinking]] [[tool:file_list]] [[slow-stream]] 网页发起流式')

      // 宿主机任务页实时展示执行过程分组与流式正文（含发起早期到达的工具调用与思考）
      const hostProcess = window.locator('.wa-seg-row').filter({ hasText: '执行过程' }).last()
      await expect(hostProcess).toBeVisible({ timeout: 20_000 })
      await expect(hostTasks.assistantMessages.last()).toContainText('E2E 回复', { timeout: 20_000 })
      await webTasks.waitForIdle()
      await expect(hostTasks.assistantMessages.last()).toContainText('网页发起流式', { timeout: 20_000 })

      // 完成后过程组折叠，展开仍可见思考与工具调用段
      await hostProcess.click()
      await expect(window.getByTestId('thinking-segment')).toHaveCount(1)
      await expect(window.locator('[data-testid="tool-call-segment"][data-tool-name="file_list"]')).toHaveCount(1)

      // 落库消息保留思考与工具调用段（宿主机与网页收尾写入不丢过程）
      const types = await lastAssistantSegmentTypes(window)
      expect(types).toContain('thinking')
      expect(types).toContain('tool_call')
    } finally {
      await browser.close()
    }
  })

  test('网页新建任务运行中，宿主机中途打开任务可回放已产生的思考与正文过程', async ({ app }) => {
    await app.seed({ employee: { name: 'E2E-Stream-Employee', rules: '负责远程流式同步测试。' }, locale: 'zh-CN' })
    const { window } = app

    await new AppShellPage(window).openTasks()
    const hostTasks = new TasksPage(window)
    await hostTasks.expectReady()
    await hostTasks.send('宿主机先创建一个任务')
    await hostTasks.waitForReplyContains('E2E 回复')
    await hostTasks.waitForIdle()

    const remote = await enableRemote(window)
    const browser = await launchBrowser()
    try {
      const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: 'zh-CN' })
      const page = await context.newPage()
      await loginWeb(page, remote.port, remote.code)

      await new AppShellPage(page).openTasks()
      const webTasks = new TasksPage(page)
      await webTasks.expectReady()

      // 网页新建任务并开始慢速流式输出
      await webTasks.send('[[thinking]] [[slow-stream]] 网页新任务')
      await expect(page.getByTestId('thinking-segment')).toHaveCount(1, { timeout: 20_000 })
      // 等部分正文已经产出（宿主机此时尚未打开该任务）
      await expect(webTasks.assistantMessages.last()).toContainText('E2E 回复', { timeout: 20_000 })

      // 宿主机中途打开该运行中任务：回放已产生的思考与正文
      await expect(hostTasks.taskItems).toHaveCount(2, { timeout: 20_000 })
      await hostTasks.taskItems.first().click()
      await expect(window.getByTestId('thinking-segment')).toHaveCount(1, { timeout: 10_000 })
      await expect(hostTasks.assistantMessages.last()).toContainText('E2E 回复', { timeout: 10_000 })

      await webTasks.waitForIdle()
      await hostTasks.waitForIdle()
      await expect(hostTasks.assistantMessages.last()).toContainText('网页新任务', { timeout: 10_000 })

      // 完成后仍保留思考段，且落库消息保留思考段
      await expect(window.getByTestId('thinking-segment')).toHaveCount(1, { timeout: 10_000 })
      const types = await lastAssistantSegmentTypes(window)
      expect(types).toContain('thinking')
    } finally {
      await browser.close()
    }
  })

  test('网页流式输出中途断网恢复：不刷新页面并补齐断线期间内容', async ({ app }) => {
    await app.seed({ employee: { name: 'E2E-Stream-Reconnect', rules: '负责远程断线重连测试。' }, locale: 'zh-CN' })
    const { window } = app
    const remote = await enableRemote(window)
    const browser = await launchBrowser()
    try {
      const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: 'zh-CN' })
      const page = await context.newPage()
      await loginWeb(page, remote.port, remote.code)
      await new AppShellPage(page).openTasks()
      const webTasks = new TasksPage(page)
      await webTasks.expectReady()

      await webTasks.send('[[slow-stream]] 断线恢复测试')
      // 等流式输出已经开始
      await expect(webTasks.assistantMessages.last()).toContainText('E2E 回复', { timeout: 20_000 })
      await page.evaluate(() => { (window as any).__waReconnectMarker = 'alive' })

      // 模拟移动网络切换/断网：服务端继续产出，期间客户端收不到事件
      await context.setOffline(true)
      await page.waitForTimeout(1200)
      await context.setOffline(false)

      // 自动重连后原地补齐错过的流式内容并正常收尾，且页面未刷新
      await expect(page.getByTestId('remote-window-badge')).toContainText('已连接', { timeout: 30_000 })
      expect(await page.evaluate(() => (window as any).__waReconnectMarker)).toBe('alive')
      await webTasks.waitForIdle()
      await expect(webTasks.assistantMessages.last()).toContainText('断线恢复测试', { timeout: 20_000 })
      await expect(webTasks.assistantMessages).toHaveCount(1)
    } finally {
      await browser.close()
    }
  })
})
