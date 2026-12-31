export interface HostDownloadTarget {
  path: string
  name: string
  isDirectory?: boolean
}

export interface HostDownloadOptions {
  /** 下载进度回调：loaded/total 单位为字节；total 未知时为 0 */
  onProgress?: (loaded: number, total: number) => void
}

export function hostFileDownloadUrl(filePath: string): string {
  return `/api/blob/file?path=${encodeURIComponent(filePath)}&download=1`
}

export function parseDownloadFileName(disposition: string): string {
  if (!disposition) return ''
  const star = /filename\*=UTF-8''([^;]+)/i.exec(disposition)
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1].trim())
    } catch {
      /* 回退普通 filename */
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(disposition)
  return plain?.[1]?.trim() || ''
}

function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName || 'download'
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** 交给浏览器原生下载：流式写盘、自带进度，不把整文件读进内存 */
function triggerNativeDownload(url: string, fileName: string): void {
  const link = document.createElement('a')
  link.href = url
  if (fileName) link.download = fileName
  link.rel = 'noopener'
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  link.remove()
}

async function readError(res: Response): Promise<string> {
  try {
    const data = await res.json()
    if (data?.error) return String(data.error)
  } catch {
    /* 非 JSON 响应 */
  }
  return `HTTP_${res.status}`
}

/** 浏览器端下载宿主机文件：单文件走原生流式下载，多文件/文件夹 zip 走打包端点并回报进度 */
export async function downloadHostTargets(
  targets: HostDownloadTarget[],
  options: HostDownloadOptions = {},
): Promise<void> {
  if (!targets.length) return
  const { onProgress } = options
  const single = targets.length === 1 && !targets[0].isDirectory
  if (single) {
    const target = targets[0]
    const url = hostFileDownloadUrl(target.path)
    // 先 HEAD 探测凭证与权限，避免 401/403 时浏览器直接把当前页面导航到错误文本
    const head = await fetch(url, {
      method: 'HEAD',
      credentials: 'same-origin',
      cache: 'no-store',
    })
    if (head.status === 401) {
      window.location.reload()
      throw new Error('REMOTE_NEED_AUTH')
    }
    if (!head.ok) {
      if (head.status === 403) throw new Error('RESTRICTED')
      throw new Error(`HTTP_${head.status}`)
    }
    const headerName = parseDownloadFileName(head.headers?.get?.('content-disposition') || '')
    triggerNativeDownload(url, headerName || target.name || 'download')
    return
  }

  const res = await fetch('/api/blob/download-zip', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths: targets.map((item) => item.path) }),
  })
  if (res.status === 401) {
    window.location.reload()
    throw new Error('REMOTE_NEED_AUTH')
  }
  if (!res.ok) throw new Error(await readError(res))

  const total = Number(res.headers.get('content-length') || '') || 0
  let blob: Blob
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let loaded = 0
    let lastEmit = 0
    let lastPercent = -1
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      chunks.push(value)
      loaded += value.byteLength
      const percent = total > 0 ? Math.floor((loaded / total) * 100) : -1
      const now = Date.now()
      if (onProgress && percent !== lastPercent && (now - lastEmit >= 150 || percent >= 100)) {
        lastPercent = percent
        lastEmit = now
        onProgress(loaded, total)
      }
    }
    blob = new Blob(chunks as BlobPart[], { type: 'application/zip' })
  } else {
    blob = await res.blob()
    onProgress?.(blob.size, total || blob.size)
  }

  const headerName = parseDownloadFileName(res.headers.get('content-disposition') || '')
  let fileName = headerName
  if (!fileName) {
    if (targets.length === 1 && targets[0].isDirectory) {
      fileName = `${targets[0].name || 'folder'}.zip`
    } else {
      fileName = 'host-files.zip'
    }
  }
  saveBlob(blob, fileName)
}
