// Live documents: Hocuspocus (Yjs) with file persistence, tabs, comments, history.
import fs from 'node:fs'
import path from 'node:path'
import * as Y from 'yjs'
import { Hocuspocus } from '@hocuspocus/server'
import { prosemirrorJSONToYXmlFragment, updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap'
import type { Node as PMNode } from '@tiptap/pm/model'
import { nanoid } from 'nanoid'
import { schema, applyOps } from './engine.ts'
import { markdownToNodes } from '../shared/markdown.ts'
import { Y_KEYS, tabField, type TabInfo, type Thread } from '../shared/schema.ts'

export const DATA_DIR = process.env.DATA_DIR ?? path.resolve('data')
const DOCS = path.join(DATA_DIR, 'docs')
const HIST = path.join(DATA_DIR, 'history')
fs.mkdirSync(DOCS, { recursive: true })
fs.mkdirSync(HIST, { recursive: true })

const validId = (id: string) => /^[A-Za-z0-9_-]{4,40}$/.test(id)
const docFile = (id: string) => path.join(DOCS, `${id}.ydoc`)

const saveTimers = new Map<string, NodeJS.Timeout>()
function scheduleSave(id: string, doc: Y.Doc) {
  clearTimeout(saveTimers.get(id))
  saveTimers.set(id, setTimeout(() => saveNow(id, doc), 400))
}
function saveNow(id: string, doc: Y.Doc) {
  const tmp = docFile(id) + '.tmp'
  fs.writeFileSync(tmp, Y.encodeStateAsUpdate(doc))
  fs.renameSync(tmp, docFile(id))
  const meta = doc.getMap(Y_KEYS.meta)
  writeIndex(id, { title: String(meta.get('title') ?? 'Untitled'), updatedAt: Date.now() })
}

// ---------------------------------------------------------------------------
// Index of docs (for the home page)

const INDEX = path.join(DATA_DIR, 'index.json')
type IndexEntry = { id: string; title: string; createdAt: number; updatedAt: number }
function readIndex(): Record<string, IndexEntry> {
  try { return JSON.parse(fs.readFileSync(INDEX, 'utf8')) } catch { return {} }
}
function writeIndex(id: string, patch: Partial<IndexEntry>) {
  const idx = readIndex()
  idx[id] = { ...{ id, title: 'Untitled', createdAt: Date.now(), updatedAt: Date.now() }, ...idx[id], ...patch } as IndexEntry
  fs.writeFileSync(INDEX, JSON.stringify(idx, null, 2))
}
export function listDocs(): IndexEntry[] {
  return Object.values(readIndex()).filter(d => fs.existsSync(docFile(d.id))).sort((a, b) => b.updatedAt - a.updatedAt)
}
export function deleteDoc(id: string) {
  const idx = readIndex(); delete idx[id]; fs.writeFileSync(INDEX, JSON.stringify(idx, null, 2))
  fs.rmSync(docFile(id), { force: true })
}

// ---------------------------------------------------------------------------
// Hocuspocus

let isRunningHook: (id: string) => boolean = () => false
export function setRunningCheck(fn: (id: string) => boolean) { isRunningHook = fn }

export const hocuspocus = new Hocuspocus({
  name: 'opendocs',
  quiet: true,
  async onAuthenticate({ token }: { token: string }) {
    const required = process.env.OPENDOCS_TOKEN
    if (required && token !== required) throw new Error('unauthorized')
  },
  async onLoadDocument({ document, documentName }: { document: Y.Doc; documentName: string }) {
    if (!validId(documentName)) throw new Error('bad doc id')
    const f = docFile(documentName)
    if (fs.existsSync(f)) Y.applyUpdate(document, new Uint8Array(fs.readFileSync(f)))
    // a run can't survive a restart; don't leave the doc looking busy
    const agent = document.getMap<any>(Y_KEYS.agent)
    if (agent.get('status') === 'working' && !isRunningHook(documentName)) document.transact(() => { agent.set('status', 'idle'); agent.set('activity', '') })
    document.on('update', () => scheduleSave(documentName, document))
    return document
  },
  async afterUnloadDocument({ documentName }: { documentName: string }) {
    clearTimeout(saveTimers.get(documentName))
  },
} as any)

/** Keep a direct connection open while we work, so the doc stays loaded and broadcasts. */
export async function openDoc(id: string) {
  if (!validId(id)) throw new Error('bad doc id')
  const conn = await hocuspocus.openDirectConnection(id, { agent: true })
  return { doc: conn.document as unknown as Y.Doc, close: () => conn.disconnect() }
}

export async function withDoc<T>(id: string, fn: (doc: Y.Doc) => T | Promise<T>): Promise<T> {
  const { doc, close } = await openDoc(id)
  try { return await fn(doc) } finally {
    saveNow(id, doc)
    await close()
  }
}

// ---------------------------------------------------------------------------
// Doc structure helpers (operate on an open Y.Doc)

export function getTabs(doc: Y.Doc): { id: string; name: string; order: number }[] {
  const tabs = doc.getMap<TabInfo>(Y_KEYS.tabs)
  return [...tabs.entries()].map(([id, t]) => ({ id, ...t })).sort((a, b) => a.order - b.order)
}

export function getTabDoc(doc: Y.Doc, tabId: string): PMNode {
  if (!doc.getMap(Y_KEYS.tabs).has(tabId)) throw new Error(`No tab ${tabId}`)
  return yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment(tabField(tabId)), schema)
}

export function writeTabDoc(doc: Y.Doc, tabId: string, pm: PMNode, origin: unknown) {
  const frag = doc.getXmlFragment(tabField(tabId))
  doc.transact(() => updateYFragment(doc, frag, pm, { mapping: new Map(), isOMark: new Map() }), origin)
}

export function addTab(doc: Y.Doc, name: string, markdown = '', origin?: unknown): string {
  const id = 't' + nanoid(8).replace(/[^A-Za-z0-9]/g, 'x')
  const tabs = doc.getMap<TabInfo>(Y_KEYS.tabs)
  const order = Math.max(0, ...[...tabs.values()].map(t => t.order + 1))
  doc.transact(() => {
    tabs.set(id, { name, order })
    const nodes = markdown ? markdownToNodes(schema, markdown) : [schema.nodes.paragraph.create()]
    const pm = applyOps(schema.node('doc', null, nodes), []).doc
    prosemirrorJSONToYXmlFragment(schema, pm.toJSON(), doc.getXmlFragment(tabField(id)))
  }, origin)
  return id
}

export async function createDoc(title: string, markdown = ''): Promise<{ id: string; tab: string }> {
  const id = nanoid(12).replace(/[^A-Za-z0-9]/g, 'x')
  let tab = ''
  await withDoc(id, doc => {
    doc.transact(() => doc.getMap(Y_KEYS.meta).set('title', title || 'Untitled'))
    tab = addTab(doc, 'Main', markdown || `# ${title || 'Untitled'}\n\n`)
  })
  writeIndex(id, { title: title || 'Untitled', createdAt: Date.now() })
  return { id, tab }
}

// ---------------------------------------------------------------------------
// Comments

export function threads(doc: Y.Doc) { return doc.getMap<Thread>(Y_KEYS.comments) }

export function putThread(doc: Y.Doc, t: Thread, origin?: unknown) {
  doc.transact(() => threads(doc).set(t.id, t), origin)
}

export const newThreadId = () => 'c' + nanoid(8).replace(/[^A-Za-z0-9]/g, 'x')
export const newMsgId = () => 'm' + nanoid(8).replace(/[^A-Za-z0-9]/g, 'x')

// ---------------------------------------------------------------------------
// Version history: snapshots before every agent run + on demand

export function snapshot(docId: string, doc: Y.Doc, label: string) {
  const dir = path.join(HIST, docId)
  fs.mkdirSync(dir, { recursive: true })
  const at = Date.now()
  fs.writeFileSync(path.join(dir, `${at}.ydoc`), Y.encodeStateAsUpdate(doc))
  fs.writeFileSync(path.join(dir, `${at}.json`), JSON.stringify({ at, label }))
  // keep the last 100
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort()
  for (const f of files.slice(0, Math.max(0, files.length - 100))) {
    fs.rmSync(path.join(dir, f)); fs.rmSync(path.join(dir, f.replace('.json', '.ydoc')), { force: true })
  }
  return at
}

export function listHistory(docId: string) {
  const dir = path.join(HIST, docId)
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter(f => f.endsWith('.json'))
    .map(f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as { at: number; label: string })
    .sort((a, b) => b.at - a.at)
}

export function loadSnapshot(docId: string, at: number): Y.Doc {
  const f = path.join(HIST, docId, `${at}.ydoc`)
  const d = new Y.Doc()
  Y.applyUpdate(d, new Uint8Array(fs.readFileSync(f)))
  return d
}

/** Restore a snapshot as a forward edit (keeps the CRDT history intact for connected editors). */
export function restoreSnapshot(doc: Y.Doc, snap: Y.Doc, origin: unknown) {
  const snapTabs = snap.getMap<TabInfo>(Y_KEYS.tabs)
  const tabs = doc.getMap<TabInfo>(Y_KEYS.tabs)
  doc.transact(() => {
    for (const id of [...tabs.keys()]) if (!snapTabs.has(id)) tabs.delete(id)
    for (const [id, info] of snapTabs.entries()) {
      tabs.set(id, info)
      const pm = yXmlFragmentToProseMirrorRootNode(snap.getXmlFragment(tabField(id)), schema)
      updateYFragment(doc, doc.getXmlFragment(tabField(id)), pm, { mapping: new Map(), isOMark: new Map() })
    }
    doc.getMap(Y_KEYS.meta).set('title', snap.getMap(Y_KEYS.meta).get('title'))
  }, origin)
}
