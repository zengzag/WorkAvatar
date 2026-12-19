/**
 * 渲染进程启动垫片：先让 index.html 的静态启动骨架完成首帧，再加载应用入口。
 * 入口 bundle（antd + 业务代码）的解析/执行是同步长任务，会阻塞首帧；
 * 直接静态加载时窗口要等 JS 跑完才第一次绘制。
 *
 * 浏览器直连模式下 window.electronAPI 不存在，先动态加载浏览器桥并建立 WS 连接。
 */
async function ensureRuntime(): Promise<void> {
  if (typeof window !== 'undefined' && !(window as any).electronAPI) {
    const { installWebBridge } = await import('./web/bridge')
    await installWebBridge()
  }
}

function showBootError(err: unknown): void {
  console.error('[Startup] 应用初始化失败:', err)
  const splash = document.getElementById('boot-splash')
  if (!splash) return
  splash.classList.remove('is-hidden')
  splash.innerHTML = ''
  const box = document.createElement('div')
  box.style.cssText = 'max-width:420px;padding:0 24px;text-align:center;font-size:13px;line-height:1.6'
  const zh = (navigator.language || 'zh').toLowerCase().startsWith('zh')
  box.textContent = zh
    ? '无法连接到主机，请确认远程访问已开启后刷新页面重试。'
    : 'Cannot reach the host. Make sure remote access is enabled, then reload the page.'
  splash.appendChild(box)
}

function loadApp(): void {
  void ensureRuntime()
    .then(() => import('./main'))
    .catch((err) => showBootError(err))
}

let started = false
function start(): void {
  if (started) return
  started = true
  loadApp()
}

requestAnimationFrame(() => requestAnimationFrame(start))
// 窗口尚未显示时 rAF 可能被节流，定时器兜底
setTimeout(start, 500)
