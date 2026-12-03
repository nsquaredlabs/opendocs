import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import express from 'express'
import { WebSocketServer } from 'ws'
import * as Y from 'yjs'
import {
  hocuspocus, listDocs, createDoc, deleteDoc, withDoc, getTabs, getTabDoc, writeTabDoc,
  listHistory, loadSnapshot, restoreSnapshot, snapshot, threads,
} from './docstore.ts'
import { startRun, stopRun, isRunning, undoLastRun, clearConvo, model, assistantName, listModels, checkModel, runTrace } from './agent/loop.ts'
import { resolveSuggestion, schema } from './engine.ts'
import { setRunningCheck, flushSaves } from './docstore.ts'
import { closeDb, listRuns } from './db.ts'
import { docToMarkdown } from '../shared/markdown.ts'
import { webSearchEnabled } from './agent/web.ts'

const run = promisify(execFile)
const PORT = Number(process.env.PORT ?? 8787)
const HOST = process.env.HOST ?? '127.0.0.1'
if (!['127.0.0.1', 'localhost', '::1'].includes(HOST) && !process.env.OPENDOCS_TOKEN && process.env.OPENDOCS_INSECURE !== 'true') {
  console.error(`Refusing to listen on ${HOST} without OPENDOCS_TOKEN (set OPENDOCS_INSECURE=true to override).`)
  process.exit(1)
}

setRunningCheck(isRunning)
const app = express()
app.use(express.json({ limit: '30mb' }))

// optional shared-token auth for the HTTP API (the websocket checks the same token)
app.use('/api', (req, res, next) => {
  const token = process.env.OPENDOCS_TOKEN
  if (!token) return next()
  if (req.headers.authorization === `Bearer ${token}`) return next()
  res.status(401).json({ error: 'unauthorized' })
})

const wrap = (fn: (req: express.Request, res: express.Response) => Promise<unknown>) =>
  (req: express.Request, res: express.Response) => { fn(req, res).catch(e => { console.error(e); res.status(500).json({ error: String(e?.message ?? e) }) }) }

app.get('/api/config', (_req, res) => {
  res.json({ name: assistantName(), model: model(), webSearch: webSearchEnabled(), baseUrl: process.env.LLM_BASE_URL ?? process.env.LITELLM_BASE_URL ?? 'http://localhost:4000/v1' })
})

// Any token holder can read the endpoint's model inventory. Acceptable under the one
// shared token this server has; worth remembering if auth ever grows users.
app.get('/api/models', wrap(async (_req, res) => { res.json(await listModels()) }))

app.get('/api/docs', (_req, res) => { res.json(listDocs()) })

app.post('/api/docs', wrap(async (req, res) => {
  res.json(await createDoc(String(req.body.title ?? 'Untitled'), String(req.body.markdown ?? '')))
}))

app.post('/api/docs/import', wrap(async (req, res) => {
  const { name, data } = req.body as { name: string; data: string }
  const text = await extractText(name, Buffer.from(data, 'base64'), true)
  const title = name.replace(/\.[^.]+$/, '')
  res.json(await createDoc(title, text))
}))

app.delete('/api/docs/:id', wrap(async (req, res) => { deleteDoc(String(req.params.id)); res.json({ ok: true }) }))

// --- agent ---------------------------------------------------------------

app.post('/api/docs/:id/chat', wrap(async (req, res) => {
  const id = String(req.params.id)
  const { message, tab, suggesting, selection, attachments } = req.body
  const m = checkModel(req.body?.model)
  if (m.error) return void res.status(400).json({ error: m.error })
  const files = await Promise.all((attachments ?? []).map(async (a: { name: string; data: string }) =>
    ({ name: a.name, text: await extractText(a.name, Buffer.from(a.data, 'base64')) })))
  res.json(startRun(id, { kind: 'chat', message: String(message ?? ''), tab, suggesting: !!suggesting, selection, attachments: files, model: m.model }))
}))

app.post('/api/docs/:id/chat/stop', (req, res) => { stopRun(String(req.params.id)); res.json({ ok: true }) })

app.post('/api/docs/:id/chat/clear', wrap(async (req, res) => {
  const id = String(req.params.id)
  if (isRunning(id)) return void res.status(409).json({ error: 'The assistant is working' })
  clearConvo(id)
  await withDoc(id, doc => doc.transact(() => { const a = doc.getArray('chat'); a.delete(0, a.length) }))
  res.json({ ok: true })
}))

app.post('/api/docs/:id/agent/undo', wrap(async (req, res) => {
  res.json({ ok: await undoLastRun(String(req.params.id)) })
}))

app.post('/api/docs/:id/comments/:tid/ask', wrap(async (req, res) => {
  const id = String(req.params.id), tid = String(req.params.tid)
  const t = await withDoc(id, doc => threads(doc).get(tid))
  if (!t) return void res.status(404).json({ error: 'no thread' })
  const m = checkModel(req.body?.model)
  if (m.error) return void res.status(400).json({ error: m.error })
  res.json(startRun(id, { kind: 'comment', message: t.messages.at(-1)?.body ?? '', tab: t.tab, suggesting: !!req.body?.suggesting, threadId: tid, model: m.model }))
}))

app.post('/api/docs/:id/suggestions', wrap(async (req, res) => {
  const { tab, sid, accept } = req.body
  await withDoc(String(req.params.id), doc => writeTabDoc(doc, tab, resolveSuggestion(getTabDoc(doc, tab), sid, !!accept), { user: true }))
  res.json({ ok: true })
}))

// --- runs ------------------------------------------------------------------

// What each run cost and which tools it called. scripts/eval-models.ts reads this instead of
// reaching into the store. It hands any token holder the model names, token counts and tool
// names for a doc, which is consistent with the one-shared-token auth model.
app.get('/api/docs/:id/runs', wrap(async (req, res) => {
  const id = String(req.params.id)
  res.json({ runs: listRuns(id), trace: runTrace(id) })
}))

// --- history ---------------------------------------------------------------

app.get('/api/docs/:id/history', (req, res) => { res.json(listHistory(String(req.params.id))) })

app.post('/api/docs/:id/history', wrap(async (req, res) => {
  const id = String(req.params.id)
  const at = await withDoc(id, doc => snapshot(id, doc, String(req.body?.label ?? 'Saved version')))
  res.json({ at })
}))

app.get('/api/docs/:id/history/:at', wrap(async (req, res) => {
  const snap = loadSnapshot(String(req.params.id), Number(req.params.at))
  const tabs = [...snap.getMap<{ name: string; order: number }>('tabs').entries()].sort((a, b) => a[1].order - b[1].order)
  const { yXmlFragmentToProseMirrorRootNode } = await import('@tiptap/y-tiptap')
  res.json({ tabs: tabs.map(([tid, t]) => ({ id: tid, name: t.name, markdown: docToMarkdown(yXmlFragmentToProseMirrorRootNode(snap.getXmlFragment(`tab:${tid}`), schema)) })) })
}))

app.post('/api/docs/:id/history/:at/restore', wrap(async (req, res) => {
  const id = String(req.params.id)
  await withDoc(id, doc => {
    snapshot(id, doc, 'Before restoring an older version')
    restoreSnapshot(doc, loadSnapshot(id, Number(req.params.at)), { user: true })
  })
  res.json({ ok: true })
}))

// --- export ----------------------------------------------------------------

app.get('/api/docs/:id/export.md', wrap(async (req, res) => {
  const id = String(req.params.id)
  const md = await withDoc(id, doc => {
    const tabs = getTabs(doc).filter(t => !req.query.tab || req.query.tab === 'all' || t.id === req.query.tab)
    return tabs.map(t => docToMarkdown(resolveSuggestion(getTabDoc(doc, t.id), '*', false), { dropPending: true })).join('\n\n---\n\n')
  })
  res.type('text/markdown').attachment(`${safeName(String(req.query.name ?? 'document'))}.md`).send(md)
}))

/** The browser sends rendered HTML (charts/diagrams already drawn as images); pandoc makes the file. */
app.post('/api/export', wrap(async (req, res) => {
  const { html, format, title } = req.body as { html: string; format: 'docx' | 'odt' | 'html' | 'pdf'; title: string }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opendocs-'))
  try {
    const src = path.join(dir, 'in.html')
    fs.writeFileSync(src, `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body>${html}</body></html>`)
    if (format === 'html') return void res.type('text/html').attachment(`${safeName(title)}.html`).send(fs.readFileSync(src))
    const out = path.join(dir, `out.${format}`)
    const args = [src, '-f', 'html', '-o', out, '--standalone', '--metadata', `title=${title}`]
    if (format === 'pdf') args.push('--pdf-engine', process.env.PDF_ENGINE ?? 'wkhtmltopdf')
    try { await run(process.env.PANDOC ?? 'pandoc', args, { timeout: 60000 }) } catch (e: any) {
      return void res.status(501).json({ error: `Export needs pandoc${format === 'pdf' ? ' and a PDF engine' : ''} on the server: ${e.message}` })
    }
    res.attachment(`${safeName(title)}.${format}`).send(fs.readFileSync(out))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}))

// --- static (production build) ----------------------------------------------

const dist = path.resolve('dist')
if (fs.existsSync(dist)) {
  app.use(express.static(dist))
  app.get(/^\/(?!api|collab).*/, (_req, res) => res.sendFile(path.join(dist, 'index.html')))
}

const server = http.createServer(app)
const wss = new WebSocketServer({ noServer: true })
server.on('upgrade', (req, socket, head) => {
  if (!req.url?.startsWith('/collab')) return socket.destroy()
  wss.handleUpgrade(req, socket, head, ws => {
    // Hocuspocus v4 takes a web Request and is fed messages explicitly.
    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v)
    const request = new Request(`http://${req.headers.host ?? 'localhost'}${req.url}`, { headers })
    const conn = hocuspocus.handleConnection(ws as any, request)
    ws.on('message', (data: Buffer | ArrayBuffer | Buffer[]) => {
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer)
      conn.handleMessage(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
    })
    ws.on('close', (code, reason) => conn.handleClose({ code, reason: reason.toString() }))
    ws.on('pong', () => conn.touch())
  })
})
server.listen(PORT, HOST, () => {
  console.log(`OpenDocs on http://${HOST}:${PORT}  ·  default model ${model()} via ${process.env.LLM_BASE_URL ?? process.env.LITELLM_BASE_URL ?? 'http://localhost:4000/v1'}`)
})

// Without this a kill loses whatever the 400ms save debounce still owes, which under `tsx watch`
// means every restart during development. destroy() belongs to Hocuspocus's Server class, not the
// instance this code drives by hand, so connections are closed directly.
let closing = false
function shutdown(signal: string) {
  if (closing) return
  closing = true
  console.log(`\n${signal}: saving and closing…`)
  server.close()
  try { hocuspocus.closeConnections() } catch (e) { console.error('closing connections failed:', e) }
  flushSaves()
  closeDb()
  process.exit(0)
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))

// ---------------------------------------------------------------------------

function safeName(s: string) { return s.replace(/[^\w\- ]+/g, '').trim().slice(0, 80) || 'document' }
function escapeHtml(s: string) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;') }

async function extractText(name: string, buf: Buffer, asMarkdown = false): Promise<string> {
  const ext = path.extname(name).toLowerCase()
  if (['.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.yaml', '.yml', '.xml', '.log', '.py', '.js', '.ts', '.sql'].includes(ext)) {
    const t = buf.toString('utf8')
    return asMarkdown && ext !== '.md' && ext !== '.markdown' ? '```\n' + t + '\n```' : t
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opendocs-in-'))
  try {
    const f = path.join(dir, 'in' + ext)
    fs.writeFileSync(f, buf)
    if (ext === '.pdf') {
      const { stdout } = await run('pdftotext', ['-layout', f, '-'], { maxBuffer: 50e6 })
      return stdout
    }
    const { stdout } = await run(process.env.PANDOC ?? 'pandoc', [f, '-t', 'gfm', '--wrap=none'], { maxBuffer: 50e6 })
    return stdout
  } catch (e: any) {
    return `(could not read ${name}: ${e.message}. Install pandoc/pdftotext on the server, or attach text.)`
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

void Y
