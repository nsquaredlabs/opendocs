// Live documents: Hocuspocus (Yjs) over the SQLite store in db.ts, plus tabs, comments and history.
import * as Y from 'yjs'
import { Hocuspocus } from '@hocuspocus/server'
import { prosemirrorJSONToYXmlFragment, updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap'
import type { Node as PMNode } from '@tiptap/pm/model'
import { nanoid } from 'nanoid'
import { schema, applyOps } from './engine.ts'
import { markdownToNodes } from '../shared/markdown.ts'
import { Y_KEYS, tabField, type TabInfo, type Thread } from '../shared/schema.ts'
import {
  allDocs, docExists, getDocState, putDoc, removeDoc,
  getSnapshotState, listSnapshots, putSnapshot, type DocRow,
} from './db.ts'

const validId = (id: string) => /^[A-Za-z0-9_-]{4,40}$/.test(id)

// The doc is held alongside the timer so a shutdown can write what the debounce still owes.
const saveTimers = new Map<string, NodeJS.Timeout>()
const pending = new Map<string, Y.Doc>()
function scheduleSave(id: string, doc: Y.Doc) {
  pending.set(id, doc)
  clearTimeout(saveTimers.get(id))
  saveTimers.set(id, setTimeout(() => saveNow(id, doc), 400))
}
function saveNow(id: string, doc: Y.Doc) {
  clearTimeout(saveTimers.get(id))
  saveTimers.delete(id)
  pending.delete(id)
  const title = String(doc.getMap(Y_KEYS.meta).get('title') ?? 'Untitled')
  putDoc(id, title, Y.encodeStateAsUpdate(doc))
}
/** Write everything still inside the debounce. Called on shutdown; without it a kill loses 400ms. */
export function flushSaves() {
  for (const [id, doc] of [...pending]) {
    try { saveNow(id, doc) } catch (e) { console.error(`could not save ${id} on shutdown:`, e) }
  }
}

// ---------------------------------------------------------------------------
// Index of docs (for the home page)

export type IndexEntry = DocRow
export const listDocs = (): IndexEntry[] => allDocs()
export const deleteDoc = (id: string) => removeDoc(id)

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
    const state = getDocState(documentName)
    if (state) Y.applyUpdate(document, state)
    // a run can't survive a restart; don't leave the doc looking busy
    const agent = document.getMap<any>(Y_KEYS.agent)
    if (agent.get('status') === 'working' && !isRunningHook(documentName)) document.transact(() => { agent.set('status', 'idle'); agent.set('activity', '') })
    document.on('update', () => scheduleSave(documentName, document))
    return document
  },
  async afterUnloadDocument({ documentName }: { documentName: string }) {
    clearTimeout(saveTimers.get(documentName))
    saveTimers.delete(documentName)
    pending.delete(documentName)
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
  // withDoc's saveNow writes the row, title and created_at included, so there is no second write.
  await withDoc(id, doc => {
    doc.transact(() => doc.getMap(Y_KEYS.meta).set('title', title || 'Untitled'))
    tab = addTab(doc, 'Main', markdown || `# ${title || 'Untitled'}\n\n`)
  })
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
  const at = Date.now()
  // The snapshot row points at the doc row, so make sure the doc is on disk before pointing at it.
  if (!docExists(docId)) saveNow(docId, doc)
  putSnapshot(docId, at, label, Y.encodeStateAsUpdate(doc))
  return at
}

export const listHistory = (docId: string) => listSnapshots(docId)

export function loadSnapshot(docId: string, at: number): Y.Doc {
  const d = new Y.Doc()
  Y.applyUpdate(d, getSnapshotState(docId, at))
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
