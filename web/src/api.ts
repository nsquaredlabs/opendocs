// Thin HTTP client for the OpenDocs server.
export const token = () => localStorage.getItem('opendocs-token') ?? ''
// The chosen model is read here, not passed down, so chat and comment asks cannot disagree.
export const pickedModel = () => localStorage.getItem('opendocs-model') ?? ''

async function req<T>(method: string, url: string, body?: unknown): Promise<T> {
  const r = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', ...(token() ? { authorization: `Bearer ${token()}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (r.status === 401) {
    const t = prompt('This OpenDocs server needs an access token:')
    if (t) { localStorage.setItem('opendocs-token', t); return req(method, url, body) }
  }
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? r.statusText)
  return r.json()
}

export interface DocEntry { id: string; title: string; createdAt: number; updatedAt: number }
export interface Config { name: string; model: string; webSearch: boolean; baseUrl: string }
export interface Models { models: string[]; default: string; error?: string }

export const api = {
  config: () => req<Config>('GET', '/api/config'),
  models: () => req<Models>('GET', '/api/models'),
  list: () => req<DocEntry[]>('GET', '/api/docs'),
  create: (title: string, markdown = '') => req<{ id: string; tab: string }>('POST', '/api/docs', { title, markdown }),
  import: (name: string, data: string) => req<{ id: string }>('POST', '/api/docs/import', { name, data }),
  remove: (id: string) => req('DELETE', `/api/docs/${id}`),
  chat: (id: string, body: { message: string; tab: string; suggesting: boolean; selection?: { text: string; blocks: string[] } | null; attachments?: { name: string; data: string }[] }) =>
    req<{ queued: boolean }>('POST', `/api/docs/${id}/chat`, { ...body, ...(pickedModel() ? { model: pickedModel() } : {}) }),
  stop: (id: string) => req('POST', `/api/docs/${id}/chat/stop`),
  clear: (id: string) => req('POST', `/api/docs/${id}/chat/clear`),
  undo: (id: string) => req<{ ok: boolean }>('POST', `/api/docs/${id}/agent/undo`),
  askComment: (id: string, tid: string, suggesting: boolean) =>
    req('POST', `/api/docs/${id}/comments/${tid}/ask`, { suggesting, ...(pickedModel() ? { model: pickedModel() } : {}) }),
  resolveSuggestion: (id: string, tab: string, sid: string, accept: boolean) => req('POST', `/api/docs/${id}/suggestions`, { tab, sid, accept }),
  history: (id: string) => req<{ at: number; label: string }[]>('GET', `/api/docs/${id}/history`),
  saveVersion: (id: string, label: string) => req('POST', `/api/docs/${id}/history`, { label }),
  version: (id: string, at: number) => req<{ tabs: { id: string; name: string; markdown: string }[] }>('GET', `/api/docs/${id}/history/${at}`),
  restore: (id: string, at: number) => req('POST', `/api/docs/${id}/history/${at}/restore`),
}

export async function downloadBlob(url: string, init: RequestInit | undefined, fallbackName: string) {
  const r = await fetch(url, { ...init, headers: { ...(init?.headers ?? {}), ...(token() ? { authorization: `Bearer ${token()}` } : {}) } })
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? r.statusText)
  const blob = await r.blob()
  const name = /filename="?([^";]+)"?/.exec(r.headers.get('content-disposition') ?? '')?.[1] ?? fallbackName
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = decodeURIComponent(name)
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}

export const fileToBase64 = (f: File) => new Promise<string>((resolve, reject) => {
  const r = new FileReader()
  r.onload = () => resolve(String(r.result).split(',')[1] ?? '')
  r.onerror = reject
  r.readAsDataURL(f)
})
