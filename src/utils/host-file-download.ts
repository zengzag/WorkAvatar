export interface HostDownloadTarget {
  path: string
  name: string
  isDirectory?: boolean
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

async function readError(res: Response): Promise<string> {
  try {
    const data = await res.json()
    if (data?.error) return String(data.error)
  } catch {
    /* 非 JSON 响应 */
  }
  return `HTTP_${res.status}`
}

/** 浏览器端下载宿主机文件：单文件直下，多文件/文件夹走 zip 打包端点 */
export async function downloadHostTargets(targets: HostDownloadTarget[]): Promise<void> {
  if (!targets.length) return
  const single = targets.length === 1 && !targets[0].isDirectory
  let res: Response
  if (single) {
    res = await fetch(hostFileDownloadUrl(targets[0].path), {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
    })
  } else {
    res = await fetch('/api/blob/download-zip', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: targets.map((item) => item.path) }),
    })
  }
  if (res.status === 401) {
    window.location.reload()
    throw new Error('REMOTE_NEED_AUTH')
  }
  if (!res.ok) throw new Error(await readError(res))
  const blob = await res.blob()
  const headerName = parseDownloadFileName(res.headers.get('content-disposition') || '')
  let fileName = headerName
  if (!fileName) {
    if (single) {
      fileName = targets[0].name || 'download'
    } else if (targets.length === 1 && targets[0].isDirectory) {
      fileName = `${targets[0].name || 'folder'}.zip`
    } else {
      fileName = 'host-files.zip'
    }
  }
  saveBlob(blob, fileName)
}
