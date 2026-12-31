import { expect, test, type WorkAvatarApp } from '../fixtures/app.fixture'
import { AppShellPage } from '../pages/app-shell.page'
import { SettingsPage } from '../pages/settings.page'
import { EmployeesPage } from '../pages/employees.page'

/**
 * 记忆中心 UI 实测：
 * - 概览首屏精简展示，详细记忆/画像/项目/会话/工作日志均在抽屉（默认隐藏）
 * - 画像展示、编辑并持久化，长文本不撑破抽屉
 * - 项目列表服务端按类型过滤后可完整展示；新增 / 编辑 / 合并 / 删除
 * - 记忆条目在详情抽屉中筛选 / 编辑 / 删除
 * - 会话卡回填与工作日志生成、历史日志查看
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

  test('首屏只展示精简概览，记忆条目收进详情抽屉', async ({ app }) => {
    const { window } = await openMemoryTab(app)
    const manager = window.getByTestId('memory-manager')
    const overview = window.getByTestId('memory-overview')
    await expect(manager).toContainText(/共 2 条|2 total/)
    await expect(overview).toBeVisible()

    // 详情默认隐藏
    await expect(window.getByTestId('memory-detail')).toHaveCount(0)

    const managerBox = await manager.boundingBox()
    const overviewBox = await overview.boundingBox()
    expect(managerBox!.y).toBeLessThan(overviewBox!.y)

    await window.getByTestId('memory-manager-detail').click()
    const detail = window.getByTestId('memory-detail')
    await expect(detail).toBeVisible()
    // 默认仅展开常驻记忆；按需记忆折叠
    await expect(detail.getByTestId('memory-item')).toHaveCount(1)
    await window.getByTestId('memory-ondemand-toggle').click()
    await expect(detail.getByTestId('memory-item')).toHaveCount(2)
  })

  test('画像展示、编辑并持久化', async ({ app }) => {
    const { window } = await openMemoryTab(app)
    const profileCard = window.getByTestId('memory-profile-card')
    await expect(profileCard).toContainText('产品经理')
    await expect(profileCard).toContainText('示例公司')

    // 详细画像在二次菜单中
    await window.getByTestId('memory-profile-detail').click()
    const detail = window.getByTestId('memory-profile-detail-body')
    await expect(detail).toContainText('数据平台')
    await expect(detail).toContainText('对外邮件抄送经理')

    await window.getByTestId('memory-profile-drawer-edit').click()
    const dialog = window.getByRole('dialog', { name: '编辑画像' })
    await expect(dialog).toBeVisible()
    await dialog.locator('#identity').fill('产品总监')
    await dialog.locator('#preferences').fill('回复简洁\n先给结论')
    await dialog.getByRole('button', { name: /保\s*存/ }).click()

    await expect(detail).toContainText('产品总监')
    await expect(detail).toContainText('先给结论')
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
    await window.getByTestId('memory-profile-detail').click()
    const detail = window.getByTestId('memory-profile-detail-body')
    await expect(detail).toContainText('处理 Word 文档')

    const sizes = await detail.evaluate((el) => ({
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

  test('全部项目抽屉展示完整项目列表并支持搜索', async ({ app }) => {
    const { window } = app
    await window.evaluate(async () => {
      const api = (window as any).electronAPI
      for (let i = 1; i <= 22; i++) {
        await api.employee.createMemoryEntity({
          type: 'project',
          name: `批量项目 ${i}`,
          summary: `用于验证列表不被截断的项目 ${i}`,
          status: 'active',
        })
      }
    })
    await openMemoryTab(app)

    const projectsCard = window.getByTestId('memory-projects-card')
    await expect(projectsCard.getByTestId('memory-project-card')).toHaveCount(3)
    await window.getByTestId('memory-projects-all').click()
    const drawer = window.getByTestId('memory-projects-detail')
    await expect(drawer).toBeVisible()
    await expect(drawer.getByTestId('memory-project-card')).toHaveCount(23)

    await window.getByTestId('memory-projects-search').fill('批量项目 22')
    await expect(drawer.getByTestId('memory-project-card')).toHaveCount(1)
  })

  test('手动合并项目会迁移别名并移除来源项目', async ({ app }) => {
    const { window } = app
    await window.evaluate(async () => {
      const api = (window as any).electronAPI
      await api.employee.createMemoryEntity({
        type: 'project',
        name: '极光项目',
        aliases: ['Aurora'],
        summary: '海外市场项目',
        status: 'active',
      })
    })
    await openMemoryTab(app)
    await window.getByTestId('memory-projects-all').click()
    const drawer = window.getByTestId('memory-projects-detail')
    const aurora = drawer.getByTestId('memory-project-card').filter({ hasText: '极光项目' })
    await expect(aurora).toBeVisible()
    const auroraId = await aurora.getAttribute('data-project-id')

    await aurora.getByTestId('memory-project-menu').click()
    await window.getByRole('menuitem', { name: /合并到其他项目/ }).click()
    const mergeDialog = window.getByRole('dialog', { name: '合并项目' })
    await expect(mergeDialog).toBeVisible()
    await window.getByTestId('memory-merge-target').click()
    await window.locator('.ant-select-item-option').filter({ hasText: '星云项目' }).click()
    await mergeDialog.getByRole('button', { name: /合\s*并/ }).click()

    await expect(window.locator('.ant-message').last()).toContainText(/已合并/, { timeout: 10_000 })
    await expect(drawer.locator(`[data-project-id="${auroraId}"]`)).toHaveCount(0)
    await expect(drawer.getByTestId('memory-project-card')).toHaveCount(1)
    await expect(drawer.getByTestId('memory-project-card')).toContainText('星云项目')
    const merged = await window.evaluate(async () => {
      const api = (window as any).electronAPI
      return api.employee.listMemoryEntities({ type: 'project', limit: 50 })
    })
    expect(merged).toHaveLength(1)
    expect(merged[0].name).toBe('星云项目')
    expect(merged[0].aliases).toContain('极光项目')
  })

  test('记忆条目详情中筛选、新增、编辑类型与删除', async ({ app }) => {
    const { window } = await openMemoryTab(app)
    await window.getByTestId('memory-manager-detail').click()
    const detail = window.getByTestId('memory-detail')
    await window.getByTestId('memory-ondemand-toggle').click()
    await expect(detail.getByTestId('memory-item')).toHaveCount(2)

    // 类型筛选：只看约束（键盘选择，避免 Antd 虚拟列表的可访问性差异）
    await window.getByTestId('memory-type-filter').click()
    await window.keyboard.press('ArrowDown')
    await window.keyboard.press('ArrowDown')
    await window.keyboard.press('ArrowDown')
    await window.keyboard.press('Enter')
    await expect(detail.getByTestId('memory-item')).toHaveCount(1)
    await expect(detail.getByTestId('memory-item')).toContainText('外部邮件必须抄送经理')

    await window.getByTestId('memory-type-filter').click()
    await window.keyboard.press('ArrowUp')
    await window.keyboard.press('ArrowUp')
    await window.keyboard.press('ArrowUp')
    await window.keyboard.press('Enter')
    await expect(detail.getByTestId('memory-item')).toHaveCount(2)

    // 新增一条约束
    await window.getByTestId('memory-detail-add').click()
    const addDialog = window.getByRole('dialog', { name: '添加记忆' })
    await expect(addDialog).toBeVisible()
    await addDialog.locator('#content').fill('内部汇报必须使用中文')
    await addDialog.locator('#memory_type').click()
    await window.keyboard.press('ArrowDown')
    await window.keyboard.press('Enter')
    await addDialog.getByRole('button', { name: /添\s*加/ }).click()
    await expect(addDialog).toHaveCount(0)

    const newItem = detail.getByTestId('memory-item').filter({ hasText: '内部汇报必须使用中文' })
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
    await expect(detail.getByTestId('memory-item').filter({ hasText: '内部汇报必须使用中文' })).toHaveCount(0)
  })

  test('会话卡回填、工作日志生成与历史日志抽屉可用', async ({ app }) => {
    const { window } = await openMemoryTab(app)
    await expect(window.getByTestId('memory-recent-cards')).toBeVisible()
    await expect(window.getByTestId('memory-worklog')).toBeVisible()

    await window.getByTestId('memory-backfill-cards').click()
    await expect(window.locator('.ant-message').last()).toContainText(/回填|Backfill/, { timeout: 20_000 })

    await window.getByTestId('memory-cards-all').click()
    await expect(window.getByTestId('memory-cards-detail')).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(window.getByTestId('memory-cards-detail')).toHaveCount(0)

    await window.getByTestId('memory-generate-summary').click()
    await expect(window.getByTestId('memory-worklog')).toContainText(/没有记录|No work recorded/, { timeout: 30_000 })

    await window.getByTestId('memory-worklog-history').click()
    const history = window.getByTestId('memory-worklog-history-body')
    await expect(history).toBeVisible()
    await expect(history.getByTestId('memory-worklog-history-item').first()).toBeVisible()
  })

  test('工作日志历史分页加载，避免一次渲染上百条', async ({ app }) => {
    const { window } = app
    await window.evaluate(async () => {
      const api = (window as any).electronAPI
      for (let i = 1; i <= 25; i++) {
        const date = `2026-01-${String(i).padStart(2, '0')}`
        await api.employee.getMemoryWorkLog({ period: 'day', date, use_llm: false })
      }
    })
    await openMemoryTab(app)
    await expect(window.getByTestId('memory-worklog')).toContainText(/没有记录|No work recorded/, { timeout: 30_000 })
    await window.getByTestId('memory-worklog-history').click()
    const history = window.getByTestId('memory-worklog-history-body')
    await expect(history.getByTestId('memory-worklog-history-item')).toHaveCount(20)
    const more = window.getByTestId('memory-worklog-history-more')
    await expect(more).toBeVisible()
    await more.click()
    await expect(history.getByTestId('memory-worklog-history-item')).toHaveCount(26)
    await expect(more).toHaveCount(0)
  })

  test('员工记忆页只显示该员工的画像与项目，不混入全局内容', async ({ app }) => {
    const { window } = app
    await window.evaluate(async () => {
      const api = (window as any).electronAPI
      await api.employee.create({
        name: '隔离测试员工',
        description: '用于验证记忆隔离的员工',
        rules: '你是测试员工',
        profile_json: '',
      })
      const employees = await api.employee.list()
      const emp = employees.find((item: any) => item.name === '隔离测试员工')
      await api.employee.updateMemoryProfile({
        employee_id: emp.id,
        sections: {
          identity: '员工专属画像',
          role: '',
          organization: '',
          domains: [],
          goals: [],
          active_projects: [],
          preferences: ['员工专属偏好'],
          constraints: [],
          artifact_expectations: [],
          interests: [],
          people: [],
          tools: [],
        },
      })
      await api.employee.createMemoryEntity({
        type: 'project',
        name: '员工专属项目',
        summary: '仅该员工可见的项目',
        status: 'active',
        employee_id: emp.id,
      })
    })

    const shell = new AppShellPage(window)
    await shell.openEmployees()
    const employeesPage = new EmployeesPage(window)
    await employeesPage.openSettings('隔离测试员工')
    await window.locator('.employee-settings-segmented .ant-segmented-item').filter({ hasText: '记忆' }).click()
    const profileCard = window.getByTestId('memory-profile-card')
    const projectsCard = window.getByTestId('memory-projects-card')
    await expect(profileCard).toContainText('员工专属画像')
    await expect(profileCard).not.toContainText('产品经理')
    await expect(projectsCard).toContainText('员工专属项目')
    await expect(projectsCard).not.toContainText('星云项目')

    await window.keyboard.press('Escape')
    await shell.openSettings()
    const settings = new SettingsPage(window)
    await settings.openTab('globalMemory', /记忆|Memory/)
    await expect(window.getByTestId('memory-profile-card')).toContainText('产品经理')
    await expect(window.getByTestId('memory-projects-card')).toContainText('星云项目')
    await expect(window.getByTestId('memory-projects-card')).not.toContainText('员工专属项目')
  })
})
