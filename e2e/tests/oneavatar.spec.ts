import type { Page } from 'playwright'
import { expect, test } from '../fixtures/app.fixture'
import { TasksPage } from '../pages/tasks.page'

/**
 * OneAvatar 管家（独立线程）端到端：
 * - 并行发送：不等待上一条回复即可继续发送
 * - 任务派发、任务看板与手动停止
 * - 右键引用任务后通过对话停止并取回中间结果
 * - 界面操作后退出管家模式
 */
test.describe('oneavatar 管家', () => {
  async function enterButler(app: { window: Page }): Promise<Page> {
    const page = app.window
    await new TasksPage(page).expectReady()
    await page.getByTestId('workspace-mode-toggle').click()
    await page.mouse.move(8, 240)
    await expect(page.getByTestId('oneavatar-page')).toBeVisible()
    return page
  }

  test('并行发送多条消息，互不阻塞', async ({ app }) => {
    await app.seed()
    const page = await enterButler(app)
    await expect(page.getByTestId('butler-intro')).toBeVisible()

    const input = page.getByTestId('butler-composer-input')
    const send = page.getByTestId('butler-composer-send')

    await input.fill('第一条消息：先看看待办')
    await send.click()
    // 上一条回复尚未结束时继续发送
    await input.fill('第二条消息：再整理一下周报')
    await send.click()

    await expect(page.getByTestId('butler-user-message')).toHaveCount(2, { timeout: 20_000 })
    await expect(page.getByTestId('butler-assistant-message')).toHaveCount(2, { timeout: 45_000 })
    await expect(page.getByTestId('butler-message-list')).toContainText('E2E 回复', { timeout: 45_000 })

    // 输入框始终可用
    await expect(input).toBeEditable()

    await page.getByTestId('workspace-mode-toggle').click()
    await page.mouse.move(8, 240)
    await expect(page.locator('.app-sider')).toBeVisible()
  })

  test('派发任务后可在任务看板手动停止', async ({ app }) => {
    await app.seed({ employee: { name: 'E2E 执行者', rules: '负责执行管家派发的任务。' } })
    const page = await enterButler(app)

    const input = page.getByTestId('butler-composer-input')
    await input.fill('[[tool:butler_create]] 帮我整理周报')
    await page.getByTestId('butler-composer-send').click()

    const jobCard = page.getByTestId('butler-job-card')
    await expect(jobCard).toBeVisible({ timeout: 45_000 })
    await expect(jobCard).toContainText('E2E 管家任务')
    await expect(jobCard).toContainText('执行中', { timeout: 20_000 })

    // 任务执行中输入框仍可用
    await expect(input).toBeEditable()

    // 任务看板：保留手动停止按钮
    await page.getByTestId('butler-jobs-btn').click()
    const drawer = page.getByTestId('butler-job-drawer')
    await expect(drawer).toBeVisible()
    await expect(drawer).toContainText('E2E 管家任务')
    const stopButton = drawer.locator('button[data-testid^="butler-job-row-stop-"]').first()
    await expect(stopButton).toBeVisible()
    await stopButton.click()

    await expect(drawer).toContainText('已停止', { timeout: 20_000 })
  })

  test('右键引用任务卡后通过对话停止并取回中间结果', async ({ app }) => {
    await app.seed({ employee: { name: 'E2E 执行者', rules: '负责执行管家派发的任务。' } })
    const page = await enterButler(app)

    const input = page.getByTestId('butler-composer-input')
    await input.fill('[[tool:butler_create]] 帮我整理周报')
    await page.getByTestId('butler-composer-send').click()

    const jobCard = page.getByTestId('butler-job-card')
    await expect(jobCard).toBeVisible({ timeout: 45_000 })

    // 右键引用任务卡
    await jobCard.click({ button: 'right' })
    await page.getByTestId('butler-msg-quote').click()
    await expect(page.getByTestId('butler-quote-bar')).toBeVisible()

    // 引用后直接说停止
    await input.fill('[[tool:butler_cancel]] 停掉它，把现在的结况给我')
    await page.getByTestId('butler-composer-send').click()

    await expect(page.getByTestId('butler-quote-bar')).toHaveCount(0)
    await expect(page.getByTestId('butler-message-list')).toContainText('已停止', { timeout: 45_000 })
    await expect(jobCard).toContainText('已停止', { timeout: 20_000 })
  })

  test('管家界面操作会切到目标页面并退出管家模式', async ({ app }) => {
    await app.seed()
    const page = await enterButler(app)

    const input = page.getByTestId('butler-composer-input')
    await input.fill('[[tool:butler_ui]] 打开资料库')
    await page.getByTestId('butler-composer-send').click()

    await expect(page.getByTestId('workspace-mode-toggle')).toHaveAttribute('aria-pressed', 'false', { timeout: 45_000 })
    await expect(page.locator('.app-sider')).toBeVisible()
    await expect(page.getByTestId('kms-view-switch')).toBeVisible()
  })

  test('天气查询会派发给具备对应能力的执行者', async ({ app }) => {
    await app.seed({
      employee: {
        name: '天气助手',
        description: '负责查询天气、气温、新闻等实时信息，优先使用网络搜索。',
        rules: '你是天气助手，使用网络搜索查询实时天气，并注明数据来源时间。',
      },
    })
    const page = await enterButler(app)

    const input = page.getByTestId('butler-composer-input')
    await input.fill('[[tool:butler_weather]] 明天北京天气怎么样')
    await page.getByTestId('butler-composer-send').click()

    const jobCard = page.getByTestId('butler-job-card')
    await expect(jobCard).toBeVisible({ timeout: 45_000 })
    await expect(jobCard).toContainText('E2E 天气查询')
    await expect(jobCard).toContainText('天气助手', { timeout: 20_000 })
    await expect(page.getByTestId('butler-message-list')).toContainText('天气助手', { timeout: 45_000 })
  })

  test('询问历史任务会检索数字员工的历史记录', async ({ app }) => {
    const now = Math.floor(Date.now() / 1000)
    await app.seed({
      employee: { name: 'E2E 执行者', rules: '负责执行 E2E 任务。' },
      conversations: [{
        title: 'E2E 历史周报任务',
        messages: [
          { role: 'user', content: '帮我整理上周的周报' },
          { role: 'assistant', content: '已整理完成，周报包含三部分内容。' },
        ],
        lastMessageAt: now - 3600,
      }],
    })
    const page = await enterButler(app)

    const input = page.getByTestId('butler-composer-input')
    await input.fill('[[tool:butler_history]] 我之前让你做的周报呢')
    await page.getByTestId('butler-composer-send').click()

    const list = page.getByTestId('butler-message-list')
    await expect(list).toContainText('E2E 历史周报任务', { timeout: 45_000 })
    await expect(list).not.toContainText('没有找到')
  })

  test('管家记忆可写入并在之后检索复用', async ({ app }) => {
    await app.seed()
    const page = await enterButler(app)
    const input = page.getByTestId('butler-composer-input')

    await input.fill('[[tool:butler_memory_write]] 记住：以后周报都交给 E2E 执行者')
    await page.getByTestId('butler-composer-send').click()
    await expect(page.getByTestId('butler-message-list')).toContainText('已记住', { timeout: 45_000 })

    await input.fill('[[tool:butler_memory_search]] 周报交给谁')
    await page.getByTestId('butler-composer-send').click()
    await expect(page.getByTestId('butler-message-list')).toContainText('以后周报交给 E2E 执行者', { timeout: 45_000 })
  })

  test('消息支持删除：用户消息删除整轮，助手消息只删单条', async ({ app }) => {
    await app.seed()
    const page = await enterButler(app)
    const input = page.getByTestId('butler-composer-input')
    const userMessage = page.getByTestId('butler-user-message')
    const assistantMessage = page.getByTestId('butler-assistant-message')

    await input.fill('第一条待删除消息')
    await page.getByTestId('butler-composer-send').click()
    await expect(assistantMessage).toHaveCount(1, { timeout: 45_000 })
    await expect(page.locator('.butler-caret')).toHaveCount(0, { timeout: 45_000 })

    await userMessage.first().click({ button: 'right' })
    await page.getByTestId('butler-msg-delete').click()
    await page.locator('.ant-modal-confirm-btns .ant-btn-dangerous').click()
    await expect(userMessage).toHaveCount(0, { timeout: 20_000 })
    await expect(assistantMessage).toHaveCount(0, { timeout: 20_000 })

    await input.fill('第二条消息')
    await page.getByTestId('butler-composer-send').click()
    await expect(assistantMessage).toHaveCount(1, { timeout: 45_000 })
    await expect(page.locator('.butler-caret')).toHaveCount(0, { timeout: 45_000 })

    await assistantMessage.first().click({ button: 'right' })
    await page.getByTestId('butler-msg-delete').click()
    await page.locator('.ant-modal-confirm-btns .ant-btn-dangerous').click()
    await expect(assistantMessage).toHaveCount(0, { timeout: 20_000 })
    await expect(userMessage).toHaveCount(1)
  })
})
