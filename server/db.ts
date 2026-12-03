// The only module that touches storage. Everything lives in one SQLite file so a document and its
// index entry are written together: the old layout wrote the .ydoc and then rewrote index.json, and
// a crash between the two made a document vanish from the home page with its data still on disk.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import * as Y from 'yjs'
import { Y_KEYS } from '../shared/schema.ts'

// node:sqlite is built in from Node 22.13 (unflagged, still experimental). Loaded through
// createRequire rather than `await import` so this module needs no top-level await, which keeps it
// usable from a CJS context. Fail with one readable line rather than a module stack trace, because
// anyone still on Node 20 lands here first.
let DatabaseSync: typeof import('node:sqlite').DatabaseSync
try {
  ;({ DatabaseSync } = createRequire(import.meta.url)('node:sqlite'))
} catch {
  console.error(`OpenDocs needs Node 22.13 or newer for its built-in SQLite (running ${process.version}).`)
  console.error('Run `nvm use` in this folder, or install Node 22.13+.')
  process.exit(1)
}

export const DATA_DIR = process.env.DATA_DIR ?? path.resolve('data')
fs.mkdirSync(DATA_DIR, { recursive: true })
const DB_FILE = path.join(DATA_DIR, 'opendocs.db')

const db = new DatabaseSync(DB_FILE)
// WAL keeps readers off the writer's back and survives an abrupt kill on its own; NORMAL is the
// durable pairing for it. foreign_keys has to be asked for, or the cascades below do nothing.
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
`)

db.exec(`
  CREATE TABLE IF NOT EXISTS docs (
    id         TEXT PRIMARY KEY,
    title      TEXT NOT NULL DEFAULT 'Untitled',
    state      BLOB NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS docs_updated ON docs(updated_at DESC);

  CREATE TABLE IF NOT EXISTS snapshots (
    doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
    at     INTEGER NOT NULL,
    label  TEXT NOT NULL,
    state  BLOB NOT NULL,
    PRIMARY KEY (doc_id, at)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS convos (
    doc_id TEXT PRIMARY KEY REFERENCES docs(id) ON DELETE CASCADE,
    json   TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS runs (
    doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
    run_id TEXT NOT NULL,
    at     INTEGER NOT NULL,
    model  TEXT NOT NULL,
    steps  INTEGER NOT NULL,
    prompt_tokens     INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    cached_tokens     INTEGER NOT NULL DEFAULT 0,
    cost   REAL NOT NULL DEFAULT 0,
    error  TEXT,
    PRIMARY KEY (doc_id, run_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS runs_at ON runs(at DESC);

  CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT;
`)

const getMeta = db.prepare('SELECT v FROM meta WHERE k = ?')
const setMeta = db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
setMeta.run('schema_version', '1')

/**
 * Run fn inside one transaction. Nothing half-written survives a failure.
 * Nestable: putSnapshot and putRun use this themselves, so an outer caller wrapping them would
 * otherwise hit "cannot start a transaction within a transaction". Inner levels use a savepoint.
 */
let depth = 0
export function tx<T>(fn: () => T): T {
  const outer = depth === 0
  const sp = `sp${depth}`
  db.exec(outer ? 'BEGIN' : `SAVEPOINT ${sp}`)
  depth++
  try {
    const r = fn()
    db.exec(outer ? 'COMMIT' : `RELEASE ${sp}`)
    return r
  } catch (e) {
    try { db.exec(outer ? 'ROLLBACK' : `ROLLBACK TO ${sp}; RELEASE ${sp}`) } catch { /* already unwound */ }
    throw e
  } finally {
    depth--
  }
}

// ---------------------------------------------------------------------------
// Documents. title/created_at/updated_at are columns on the document's own row, so there is no
// separate index to fall out of step with it.

const qUpsertDoc = db.prepare(`
  INSERT INTO docs (id, title, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET title = excluded.title, state = excluded.state, updated_at = excluded.updated_at
`)
const qDocState = db.prepare('SELECT state FROM docs WHERE id = ?')
const qListDocs = db.prepare('SELECT id, title, created_at AS createdAt, updated_at AS updatedAt FROM docs ORDER BY updated_at DESC')
const qDeleteDoc = db.prepare('DELETE FROM docs WHERE id = ?')
const qDocExists = db.prepare('SELECT 1 AS n FROM docs WHERE id = ?')

export interface DocRow { id: string; title: string; createdAt: number; updatedAt: number }

/** One statement, so the state and what the home page shows can never disagree. */
export function putDoc(id: string, title: string, state: Uint8Array, at = Date.now()) {
  qUpsertDoc.run(id, title, state, at, at)
}
export function getDocState(id: string): Uint8Array | null {
  const row = qDocState.get(id) as { state: Uint8Array } | undefined
  return row?.state ?? null
}
export const allDocs = () => qListDocs.all() as unknown as DocRow[]
export const docExists = (id: string) => !!qDocExists.get(id)
/** Cascades to snapshots, the conversation and the run records, which the file layout leaked. */
export const removeDoc = (id: string) => { qDeleteDoc.run(id) }

// ---------------------------------------------------------------------------
// Snapshots

const qPutSnap = db.prepare('INSERT OR REPLACE INTO snapshots (doc_id, at, label, state) VALUES (?, ?, ?, ?)')
const qListSnaps = db.prepare('SELECT at, label FROM snapshots WHERE doc_id = ? ORDER BY at DESC')
const qSnapState = db.prepare('SELECT state FROM snapshots WHERE doc_id = ? AND at = ?')
const qPruneSnaps = db.prepare(`
  DELETE FROM snapshots WHERE doc_id = ?
    AND at NOT IN (SELECT at FROM snapshots WHERE doc_id = ? ORDER BY at DESC LIMIT ?)
`)
const SNAP_KEEP = 100

export function putSnapshot(docId: string, at: number, label: string, state: Uint8Array) {
  tx(() => { qPutSnap.run(docId, at, label, state); qPruneSnaps.run(docId, docId, SNAP_KEEP) })
}
export const listSnapshots = (docId: string) => qListSnaps.all(docId) as unknown as { at: number; label: string }[]
export function getSnapshotState(docId: string, at: number): Uint8Array {
  const row = qSnapState.get(docId, at) as { state: Uint8Array } | undefined
  if (!row) throw new Error(`No version ${at} for ${docId}`)
  return row.state
}

// ---------------------------------------------------------------------------
// Conversations. The message array is only ever read whole, so it stays one JSON blob: the shape
// loop.ts already uses, minus the run records, which earn their own table because the eval harness
// and "what has this cost me" both want to query them.

const qGetConvo = db.prepare('SELECT json FROM convos WHERE doc_id = ?')
const qPutConvo = db.prepare('INSERT INTO convos (doc_id, json) VALUES (?, ?) ON CONFLICT(doc_id) DO UPDATE SET json = excluded.json')
const qDelConvo = db.prepare('DELETE FROM convos WHERE doc_id = ?')

export function getConvoJson(docId: string): string | null {
  return (qGetConvo.get(docId) as { json: string } | undefined)?.json ?? null
}
/** Needs the doc row to exist first (foreign key); runs during a run, so it always does. */
export const putConvoJson = (docId: string, json: string) => { qPutConvo.run(docId, json) }
/** Clears the conversation but keeps the run records, so "New chat" no longer wipes cost history. */
export const clearConvoRow = (docId: string) => { qDelConvo.run(docId) }

// ---------------------------------------------------------------------------
// Run records

export interface RunRow {
  runId: string; model: string; at: number; steps: number
  prompt_tokens: number; completion_tokens: number; cached_tokens: number; cost: number
  error?: string
}
const RUN_KEEP = 200
const qPutRun = db.prepare(`
  INSERT INTO runs (doc_id, run_id, at, model, steps, prompt_tokens, completion_tokens, cached_tokens, cost, error)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(doc_id, run_id) DO UPDATE SET
    at = excluded.at, model = excluded.model, steps = excluded.steps,
    prompt_tokens = excluded.prompt_tokens, completion_tokens = excluded.completion_tokens,
    cached_tokens = excluded.cached_tokens, cost = excluded.cost, error = excluded.error
`)
const qListRuns = db.prepare(`
  SELECT run_id AS runId, model, at, steps, prompt_tokens, completion_tokens, cached_tokens, cost, error
  FROM runs WHERE doc_id = ? ORDER BY at ASC
`)
const qPruneRuns = db.prepare(`
  DELETE FROM runs WHERE doc_id = ?
    AND run_id NOT IN (SELECT run_id FROM runs WHERE doc_id = ? ORDER BY at DESC LIMIT ?)
`)

// int() guards the STRICT columns: a provider is free to report a token count as 12.0, and a
// fractional one would otherwise abort the insert at the end of a finished run.
const int = (n: unknown) => Math.round(Number(n) || 0)

export function putRun(docId: string, r: RunRow) {
  tx(() => {
    qPutRun.run(docId, r.runId, int(r.at), r.model, int(r.steps),
      int(r.prompt_tokens), int(r.completion_tokens), int(r.cached_tokens),
      Number(r.cost) || 0, r.error ?? null)
    qPruneRuns.run(docId, docId, RUN_KEEP)
  })
}
export function listRuns(docId: string): RunRow[] {
  return (qListRuns.all(docId) as unknown as (RunRow & { error: string | null })[])
    .map(r => (r.error === null ? (({ error, ...rest }) => rest)(r) : r)) as RunRow[]
}

// ---------------------------------------------------------------------------
// One-time import of the old file layout. It only ever READS data/; the old files stay exactly as
// they are and are the rollback. If this import is wrong, delete opendocs.db and nothing is lost.

function migrateLegacy() {
  if (getMeta.get('migrated_at')) return
  const DOCS = path.join(DATA_DIR, 'docs')
  const HIST = path.join(DATA_DIR, 'history')
  const CHATS = path.join(DATA_DIR, 'chats')
  const ls = (d: string) => { try { return fs.readdirSync(d) } catch { return [] } }

  const ydocs = ls(DOCS).filter(f => f.endsWith('.ydoc'))
  if (!ydocs.length) { setMeta.run('migrated_at', String(Date.now())); return }

  let index: Record<string, { title?: string; createdAt?: number; updatedAt?: number }> = {}
  try { index = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'index.json'), 'utf8')) } catch { /* fine, titles come from the docs */ }

  let docs = 0, snaps = 0, convos = 0, runs = 0
  tx(() => {
    for (const f of ydocs) {
      const id = f.replace(/\.ydoc$/, '')
      const state = new Uint8Array(fs.readFileSync(path.join(DOCS, f)))
      const meta = index[id]
      // A .ydoc with no index entry still comes across, titled from its own meta map. The old
      // listDocs hid these behind an existsSync filter; importing them is strictly better.
      let title = meta?.title
      if (!title) {
        const probe = new Y.Doc()
        try { Y.applyUpdate(probe, state); title = String(probe.getMap(Y_KEYS.meta).get('title') ?? '') } catch { /* keep the fallback */ }
        probe.destroy()
      }
      const mtime = (() => { try { return fs.statSync(path.join(DOCS, f)).mtimeMs } catch { return Date.now() } })()
      qUpsertDoc.run(id, title || 'Untitled', state, Math.round(meta?.createdAt ?? mtime), Math.round(meta?.updatedAt ?? mtime))
      docs++

      for (const h of ls(path.join(HIST, id)).filter(x => x.endsWith('.json'))) {
        const at = Number(h.replace(/\.json$/, ''))
        const blob = path.join(HIST, id, `${at}.ydoc`)
        if (!Number.isFinite(at) || !fs.existsSync(blob)) continue
        let label = 'Saved version'
        try { label = JSON.parse(fs.readFileSync(path.join(HIST, id, h), 'utf8')).label ?? label } catch { /* keep the fallback */ }
        qPutSnap.run(id, at, label, new Uint8Array(fs.readFileSync(blob)))
        snaps++
      }
      qPruneSnaps.run(id, id, SNAP_KEEP)

      const chat = path.join(CHATS, `${id}.json`)
      if (fs.existsSync(chat)) {
        try {
          const c = JSON.parse(fs.readFileSync(chat, 'utf8'))
          const { runs: oldRuns, ...rest } = c
          qPutConvo.run(id, JSON.stringify({ messages: rest.messages ?? [], attachments: rest.attachments ?? [] }))
          convos++
          for (const r of oldRuns ?? []) {
            if (!r?.runId) continue
            qPutRun.run(id, r.runId, int(r.at), String(r.model ?? '?'), int(r.steps),
              int(r.prompt_tokens), int(r.completion_tokens), int(r.cached_tokens), Number(r.cost) || 0, r.error ?? null)
            runs++
          }
          qPruneRuns.run(id, id, RUN_KEEP)
        } catch (e) { console.error(`could not import the chat for ${id}:`, e) }
      }
    }
    setMeta.run('migrated_at', String(Date.now()))
  })

  console.log(`Imported ${docs} document(s), ${snaps} version(s), ${convos} conversation(s) and ${runs} run record(s) into ${DB_FILE}.`)
  console.log('The old files were only read, never changed. Remove data/{docs,history,chats,index.json} once you are happy.')
}
migrateLegacy()

// ---------------------------------------------------------------------------

let closed = false
/** Checkpoint so the -wal file does not grow forever. WAL is crash-safe without this; it's hygiene. */
export function closeDb() {
  if (closed) return
  closed = true
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch (e) { console.error('checkpoint failed:', e) }
  try { db.close() } catch (e) { console.error('db close failed:', e) }
}
