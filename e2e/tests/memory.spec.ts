import { expect, test, type WorkAvatarApp } from '../fixtures/app.fixture'
import { AppShellPage } from '../pages/app-shell.page'
import { SettingsPage } from '../pages/settings.page'

/**
 * 记忆中心 UI 实测：
 * - 跨任务记忆置顶展示与折叠
 * - 画像编辑与持久化（含长文本不撑破容器）
 * - 项目卡新增 / 编辑 / 删除
 * - 记忆条目新增 / 类型筛选 / 编辑类型 / 删除
 * - 会话卡回填与工作日志区域可用
 */
test.describe('记忆中心', () => {
  test.beforeEach(async ({ app }) => {
    await app.seed({ locale: 'zh-CN', theme: 'light' })
    const { window } = app
    await window.evaluate(async () => {
      const api = (window as any).electronAPI
      await api.employee.createMemory({
        scope: 'global',
        content: '外部邮件必须抄送经理',
        topic: '用户偏好',
        importance: 'critical',
        memory_type: 'constraint',
      })
      await api.employee.createMemory({
        scope: 'global',
        content: '周报结论先行，数据放后面',
        topic: '用户偏好',
        memory_type: 'preference',
      })
      await api.employee.updateMemoryProfile({
        sections: {
          identity: '产品经理',
          role: '增长负责人',
          organization: '示例公司',
          domains: ['数据平台'],
          goals: ['提升留存'],
          preferences: ['回复简洁'],
          constraints: ['对外邮件抄送经理'],
          artifact_expectations: ['周报结论先行'],
          interests: [],
          people: [],
          tools: [],
        },
      })
      await api.employee.createMemoryEntity({
        type: 'project',
        name: '星云项目',
        aliases: ['星云'],
        summary: '内部数据平台项目',
        status: 'active',
      })
    })
  })

  async function openMemoryTab(app: WorkAvatarApp) {
    const { window } = app
    const shell = new AppShellPage(window)
    await shell.openSettings()
    const settings = new SettingsPage(window)
    await settings.openTab('globalMemory', /记忆|Memory/)
    await expect(window.getByTestId('memory-overview')).toBeVisible()
    return { window, settings }
  }

  test('跨任务记忆置顶展示并可折叠', async ({ app }) => {
    const { window } = await openMemoryTab(app)
    const manager = window.getByTestId('memory-manager')
    const overview = window.getByTestId('memory-overview')
    await expect(manager.getByTestId('memory-item')).toHaveCount(2)

    // 跨任务记忆位于记忆概览上方
    const managerBox = await manager.boundingBox()
    const overviewBox = await overview.boundingBox()
    expect(managerBox!.y).toBeLessThan(overviewBox!.y)

    await window.getByTestId('memory-manager-toggle').click()
    await expect(manager.getByTestId('memory-item')).toHaveCount(0)
    await window.getByTestId('memory-manager-toggle').click()
    await expect(manager.getByTestId('memory-item')).toHaveCount(2)
  })

  test('画像展示、编辑并持久化', async ({ app }) => {
    const { window } = await openMemoryTab(app)
    const profileCard = window.getByTestId('memory-profile-card')
    await expect(profileCard).toContainText('产品经理')
    await expect(profileCard).toContainText('示例公司')

    await window.getByTestId('memory-edit-profile').click()
    const dialog = window.getByRole('dialog', { name: '编辑画像' })
    await expect(dialog).toBeVisible()
    await dialog.locator('#identity').fill('产品总监')
    await dialog.locator('#preferences').fill('回复简洁\n先给结论')
    await dialog.getByRole('button', { name: /保\s*存/ }).click()

    await expect(profileCard).toContainText('产品总监')
    const saved = await window.evaluate(async () => {
      const api = (window as any).electronAPI
      return api.employee.getMemoryProfile()
    })
    expect(saved.sections.identity).toBe('产品总监')
    expect(saved.sections.preferences).toContain('先给结论')
  })

  test('画像长文本条目不撑破容器', async ({ app }) => {
    const { window } = app
    const longText = '处理 Word 文档不得开启修订模式，应以普通可编辑状态打开；汇报材料数据须可溯源，不得编造或自行推算，无出处数据删除并标注口径'
    await window.evaluate(async (text: string) => {
      const api = (window as any).electronAPI
      const current = await api.employee.getMemoryProfile()
      await api.employee.updateMemoryProfile({
        sections: {
          ...(current?.sections || {}),
          identity: '产品经理',
          constraints: [text, '对外邮件抄送经理'],
        },
      })
    }, longText)

    await openMemoryTab(app)
    const profileCard = window.getByTestId('memory-profile-card')
    await expect(profileCard).toContainText('处理 Word 文档')

    const sizes = await profileCard.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }))
    expect(sizes.scrollWidth).toBeLessThanOrEqual(sizes.clientWidth + 1)
  })

  test('项目卡新增、编辑与删除', async ({ app }) => {
    const { window } = await openMemoryTab(app)
    const projects = window.getByTestId('memory-projects-card')
    await expect(projects.getByTestId('memory-project-card').filter({ hasText: '星云项目' })).toBeVisible()

    await window.getByTestId('memory-add-project').click()
    const addDialog = window.getByRole('dialog', { name: '新增项目' })
    await expect(addDialog).toBeVisible()
    await addDialog.locator('#name').fill('极光项目')
    await addDialog.locator('#aliases').fill('极光\nAurora')
    await addDialog.locator('#summary').fill('面向海外市场的新项目')
    await addDialog.locator('#status').fill('active')
    await addDialog.getByRole('button', { name: /保\s*存/ }).click()

    const aurora = projects.getByTestId('memory-project-card').filter({ hasText: '极光项目' })
    await expect(aurora).toBeVisible()

    await aurora.getByTestId('memory-project-menu').click()
    await window.getByRole('menuitem', { name: /编\s*辑/ }).click()
    const editDialog = window.getByRole('dialog', { name: '编辑项目' })
    await editDialog.locator('#status').fill('paused')
    await editDialog.locator('#summary').fill('暂停中，等待海外预算确认')
    await editDialog.getByRole('button', { name: /保\s*存/ }).click()
    await expect(aurora).toContainText('paused')
    await expect(aurora).toContainText('等待海外预算确认')

    await aurora.getByTestId('memory-project-menu').click()
    await window.getByRole('menuitem', { name: /删\s*除/ }).click()
    await window.locator('.ant-modal-confirm').getByRole('button', { name: /删\s*除/ }).click()
    await expect(projects.getByTestId('memory-project-card').filter({ hasText: '极光项目' })).toHaveCount(0)
  })

  test('记忆条目新增、类型筛选、编辑类型与删除', async ({ app }) => {
    const { window } = await openMemoryTab(app)
    const manager = window.getByTestId('memory-manager')
    await expect(manager.getByTestId('memory-item')).toHaveCount(2)

    // 类型筛选：只看约束（键盘选择，避免 Antd 虚拟列表的可访问性差异）
    await window.getByTestId('memory-type-filter').click()
    await window.keyboard.press('ArrowDown')
    await window.keyboard.press('ArrowDown')
    await window.keyboard.press('ArrowDown')
    await window.keyboard.press('Enter')
    await expect(manager.getByTestId('memory-item')).toHaveCount(1)
    await expect(manager.getByTestId('memory-item')).toContainText('外部邮件必须抄送经理')

    await window.getByTestId('memory-type-filter').click()
    await window.keyboard.press('ArrowUp')
    await window.keyboard.press('ArrowUp')
    await window.keyboard.press('ArrowUp')
    await window.keyboard.press('Enter')
    await expect(manager.getByTestId('memory-item')).toHaveCount(2)

    // 新增一条约束
    await window.getByTestId('memory-add').click()
    const addDialog = window.getByRole('dialog', { name: '添加记忆' })
    await expect(addDialog).toBeVisible()
    await addDialog.locator('#content').fill('内部汇报必须使用中文')
    await addDialog.locator('#memory_type').click()
    await window.keyboard.press('ArrowDown')
    await window.keyboard.press('Enter')
    await addDialog.getByRole('button', { name: /添\s*加/ }).click()
    await expect(addDialog).toHaveCount(0)

    const newItem = manager.getByTestId('memory-item').filter({ hasText: '内部汇报必须使用中文' })
    await expect(newItem).toBeVisible()
    await expect(newItem).toHaveAttribute('data-memory-type', 'constraint')

    // 改为偏好
    await newItem.getByTestId('memory-item-edit').click()
    const editDialog = window.getByRole('dialog', { name: '编辑记忆' })
    await editDialog.locator('#memory_type').click()
    await window.keyboard.press('ArrowUp')
    await window.keyboard.press('Enter')
    await editDialog.getByRole('button', { name: /保\s*存/ }).click()
    await expect(editDialog).toHaveCount(0)
    await expect(newItem).toHaveAttribute('data-memory-type', 'preference')

    // 删除
    await newItem.getByTestId('memory-item-delete').click()
    await window.locator('.ant-modal-confirm').getByRole('button', { name: /删\s*除/ }).click()
    await expect(manager.getByTestId('memory-item').filter({ hasText: '内部汇报必须使用中文' })).toHaveCount(0)
  })

  test('会话卡回填与工作日志区域可用', async ({ app }) => {
    const { window } = await openMemoryTab(app)
    await expect(window.getByTestId('memory-recent-cards')).toBeVisible()
    await expect(window.getByTestId('memory-worklog')).toBeVisible()

    await window.getByTestId('memory-backfill-cards').click()
    await expect(window.locator('.ant-message').last()).toContainText(/回填|Backfill/, { timeout: 20_000 })

    await window.getByTestId('memory-generate-summary').click()
    await expect(window.getByTestId('memory-worklog')).toContainText(/没有记录|No work recorded/, { timeout: 30_000 })
  })
})
