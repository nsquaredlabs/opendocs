// Optional web access for the agent: fetch_url always; web_search when a provider is configured.
import { Window } from 'happy-dom'
import { assertPublicUrl } from './net.ts'

export function webSearchEnabled() {
  return !!(process.env.TAVILY_API_KEY || process.env.BRAVE_API_KEY || process.env.SEARXNG_URL)
}

export async function webSearch(query: string, signal: AbortSignal): Promise<string> {
  type Hit = { title: string; url: string; snippet: string }
  let hits: Hit[] = []
  if (process.env.TAVILY_API_KEY) {
    const r = await fetch('https://api.tavily.com/search', {
      method: 'POST', signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ api_key: process.env.TAVILY_API_KEY, query, max_results: 8 }),
    })
    const j: any = await r.json()
    hits = (j.results ?? []).map((x: any) => ({ title: x.title, url: x.url, snippet: x.content }))
  } else if (process.env.BRAVE_API_KEY) {
    const r = await fetch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=8`, {
      signal, headers: { 'X-Subscription-Token': process.env.BRAVE_API_KEY!, accept: 'application/json' },
    })
    const j: any = await r.json()
    hits = (j.web?.results ?? []).map((x: any) => ({ title: x.title, url: x.url, snippet: x.description }))
  } else if (process.env.SEARXNG_URL) {
    const r = await fetch(`${process.env.SEARXNG_URL.replace(/\/$/, '')}/search?format=json&q=${encodeURIComponent(query)}`, { signal })
    const j: any = await r.json()
    hits = (j.results ?? []).slice(0, 8).map((x: any) => ({ title: x.title, url: x.url, snippet: x.content }))
  } else return 'web search is not configured'
  return hits.map((h, i) => `${i + 1}. ${h.title}\n   ${h.url}\n   ${(h.snippet ?? '').replace(/\s+/g, ' ').slice(0, 300)}`).join('\n') || 'no results'
}

export async function fetchUrl(url: string, signal: AbortSignal): Promise<string> {
  if (!/^https?:\/\//.test(url)) return 'error: only http(s) URLs'
  if (process.env.OPENDOCS_ALLOW_FETCH === 'false') return 'error: fetching is disabled on this server'
  // follow redirects by hand so every hop is checked
  let r: Response
  let current = url
  for (let hop = 0; ; hop++) {
    await assertPublicUrl(current)
    r = await fetch(current, { signal, redirect: 'manual', headers: { 'user-agent': 'OpenDocs/1.0 (+agent)' } })
    const loc = r.headers.get('location')
    if (r.status >= 300 && r.status < 400 && loc && hop < 5) { current = new URL(loc, current).href; continue }
    break
  }
  const type = r.headers.get('content-type') ?? ''
  if (!r.ok) return `error: HTTP ${r.status}`
  const body = await r.text()
  if (!type.includes('html')) return body.slice(0, 40000)
  return htmlToText(body, current).slice(0, 40000)
}

export function htmlToText(html: string, base: string) {
  const win = new Window({ url: base, settings: { disableJavaScriptEvaluation: true, disableJavaScriptFileLoading: true, disableCSSFileLoading: true } })
  const doc = win.document
  doc.write(html)
  doc.querySelectorAll('script,style,noscript,svg,nav,footer,iframe,form').forEach(e => e.remove())
  const root = doc.querySelector('article') ?? doc.querySelector('main') ?? doc.body
  const out: string[] = []
  const title = doc.title
  if (title) out.push(`# ${title}`)
  const walk = (el: any) => {
    for (const n of el.childNodes) {
      if (n.nodeType === 3) { const t = n.textContent.replace(/\s+/g, ' '); if (t.trim()) out.push(t) ; continue }
      if (n.nodeType !== 1) continue
      const tag = n.tagName.toLowerCase()
      if (/^h[1-6]$/.test(tag)) { out.push(`\n${'#'.repeat(+tag[1])} ${n.textContent.trim()}\n`); continue }
      if (tag === 'a' && n.getAttribute('href')) {
        const t = n.textContent.trim()
        let href = n.getAttribute('href')
        try { href = new URL(href, base).href } catch { /* keep */ }
        if (t) out.push(`[${t}](${href})`)
        continue
      }
      if (tag === 'tr') { out.push('\n| ' + [...n.children].map((c: any) => c.textContent.trim().replace(/\s+/g, ' ')).join(' | ') + ' |'); continue }
      if (['p', 'div', 'section', 'li', 'br', 'table', 'ul', 'ol', 'blockquote', 'pre'].includes(tag)) out.push('\n')
      if (tag === 'li') out.push('- ')
      walk(n)
    }
  }
  walk(root)
  const text = out.join(' ').replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  win.close()
  return text
}
