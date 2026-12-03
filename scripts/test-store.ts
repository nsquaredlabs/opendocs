// Persistence tests. engine.ts has test-ops.ts; the store had nothing until the SQLite move.
// Each case runs against a throwaway DATA_DIR so the real data/ is never touched.
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'opendocs-store-'))
process.env.DATA_DIR = TMP

let pass = 0
const tests: [string, () => Promise<void> | void][] = []
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn])

// Imported after DATA_DIR is set: db.ts resolves it at module load.
const Y = await import('yjs')
const { Y_KEYS } = await import('../shared/schema.ts')
const db = await import('../server/db.ts')

const state = (title: string, body = 'hello') => {
  const d = new Y.Doc()
  d.transact(() => { d.getMap(Y_KEYS.meta).set('title', title); d.getText('body').insert(0, body) })
  return Y.encodeStateAsUpdate(d)
}
const titleOf = (bytes: Uint8Array) => {
  const d = new Y.Doc(); Y.applyUpdate(d, bytes); return String(d.getMap(Y_KEYS.meta).get('title') ?? '')
}

// ---------------------------------------------------------------------------

test('a document round-trips, and the title is stored with it', () => {
  db.putDoc('doc-round-trip', 'First draft', state('First draft'))
  const back = db.getDocState('doc-round-trip')
  assert.ok(back, 'state came back')
  assert.equal(titleOf(back!), 'First draft')
  assert.equal(db.allDocs().find(d => d.id === 'doc-round-trip')?.title, 'First draft')
})

test('a save updates the row in place and keeps created_at', async () => {
  db.putDoc('doc-update', 'One', state('One'), 1000)
  const created = db.allDocs().find(d => d.id === 'doc-update')!.createdAt
  await new Promise(r => setTimeout(r, 5))
  db.putDoc('doc-update', 'Two', state('Two'), 2000)
  const row = db.allDocs().find(d => d.id === 'doc-update')!
  assert.equal(row.title, 'Two', 'title follows the latest save')
  assert.equal(row.createdAt, created, 'created_at is not overwritten')
  assert.equal(row.updatedAt, 2000)
  assert.equal(db.allDocs().filter(d => d.id === 'doc-update').length, 1, 'still one row')
})

test('the title and the state cannot disagree: one write carries both', () => {
  // The defect this whole change exists for. The old store wrote the .ydoc and then rewrote
  // index.json; a crash between them left the list and the data describing different documents.
  db.putDoc('doc-atomic', 'Renamed', state('Renamed'))
  assert.equal(db.allDocs().find(d => d.id === 'doc-atomic')!.title, titleOf(db.getDocState('doc-atomic')!))
})

test('listDocs is newest first', () => {
  db.putDoc('doc-old', 'Old', state('Old'), 1)
  db.putDoc('doc-new', 'New', state('New'), 9_999_999_999)
  const ids = db.allDocs().map(d => d.id)
  assert.ok(ids.indexOf('doc-new') < ids.indexOf('doc-old'), 'newest first')
})

test('snapshots save, list newest first, and load back', () => {
  db.putDoc('doc-hist', 'Hist', state('Hist'))
  db.putSnapshot('doc-hist', 1000, 'first', state('Hist', 'v1'))
  db.putSnapshot('doc-hist', 2000, 'second', state('Hist', 'v2'))
  const list = db.listSnapshots('doc-hist')
  assert.deepEqual(list.map(s => s.label), ['second', 'first'])
  assert.ok(db.getSnapshotState('doc-hist', 1000).length > 0)
  assert.throws(() => db.getSnapshotState('doc-hist', 4242), /No version/)
})

test('snapshots are pruned to the last 100', () => {
  db.putDoc('doc-prune', 'Prune', state('Prune'))
  for (let i = 1; i <= 120; i++) db.putSnapshot('doc-prune', i, `v${i}`, state('Prune', `v${i}`))
  const list = db.listSnapshots('doc-prune')
  assert.equal(list.length, 100)
  assert.equal(list[0].at, 120, 'kept the newest')
  assert.equal(list.at(-1)!.at, 21, 'dropped the oldest')
})

test('a conversation round-trips and clearing it keeps the run records', () => {
  db.putDoc('doc-convo', 'Convo', state('Convo'))
  db.putConvoJson('doc-convo', JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], attachments: [] }))
  assert.equal(JSON.parse(db.getConvoJson('doc-convo')!).messages[0].content, 'hi')
  db.putRun('doc-convo', { runId: 'r1', model: 'm', at: 1, steps: 2, prompt_tokens: 3, completion_tokens: 4, cached_tokens: 5, cost: 0.5 })
  db.clearConvoRow('doc-convo')
  assert.equal(db.getConvoJson('doc-convo'), null, 'conversation gone')
  assert.equal(db.listRuns('doc-convo').length, 1, 'cost history survives "New chat"')
})

test('run records keep their numbers and drop an absent error', () => {
  db.putDoc('doc-runs', 'Runs', state('Runs'))
  db.putRun('doc-runs', { runId: 'ok', model: 'claude', at: 10, steps: 7, prompt_tokens: 100, completion_tokens: 20, cached_tokens: 80, cost: 0.0123 })
  db.putRun('doc-runs', { runId: 'bad', model: 'gpt', at: 20, steps: 1, prompt_tokens: 1, completion_tokens: 0, cached_tokens: 0, cost: 0, error: 'Model error: nope' })
  const [ok, bad] = db.listRuns('doc-runs')
  assert.equal(ok.cost, 0.0123)
  assert.equal(ok.cached_tokens, 80)
  assert.ok(!('error' in ok), 'no error key when there was no error')
  assert.equal(bad.error, 'Model error: nope')
})

test('a fractional token count does not abort a finished run', () => {
  // STRICT tables reject a non-integer in an INTEGER column, and this insert happens in the run's
  // finally block, so a provider reporting 12.4 would otherwise lose the whole record.
  db.putDoc('doc-float', 'Float', state('Float'))
  db.putRun('doc-float', { runId: 'f', model: 'm', at: 1, steps: 1, prompt_tokens: 12.4 as any, completion_tokens: 0, cached_tokens: 0, cost: 0.001 })
  assert.equal(db.listRuns('doc-float')[0].prompt_tokens, 12)
})

test('run records are capped at 200, newest kept', () => {
  db.putDoc('doc-many', 'Many', state('Many'))
  for (let i = 1; i <= 230; i++) db.putRun('doc-many', { runId: `r${i}`, model: 'm', at: i, steps: 1, prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, cost: 0 })
  const rs = db.listRuns('doc-many')
  assert.equal(rs.length, 200)
  assert.equal(rs.at(-1)!.runId, 'r230', 'newest kept')
})

test('deleting a document takes its versions, conversation and runs with it', () => {
  // The file store orphaned history/<id>/ and chats/<id>.json forever.
  db.putDoc('doc-gone', 'Gone', state('Gone'))
  db.putSnapshot('doc-gone', 1, 'v', state('Gone'))
  db.putConvoJson('doc-gone', JSON.stringify({ messages: [], attachments: [] }))
  db.putRun('doc-gone', { runId: 'r', model: 'm', at: 1, steps: 1, prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, cost: 0 })
  db.removeDoc('doc-gone')
  assert.equal(db.getDocState('doc-gone'), null)
  assert.equal(db.listSnapshots('doc-gone').length, 0, 'versions cascaded')
  assert.equal(db.getConvoJson('doc-gone'), null, 'conversation cascaded')
  assert.equal(db.listRuns('doc-gone').length, 0, 'runs cascaded')
})

test('a failed transaction leaves nothing behind', () => {
  db.putDoc('doc-tx', 'Tx', state('Tx'))
  assert.throws(() => db.tx(() => {
    db.putSnapshot('doc-tx', 1, 'kept?', state('Tx'))
    throw new Error('boom')
  }), /boom/)
  assert.equal(db.listSnapshots('doc-tx').length, 0, 'rolled back')
})

// ---------------------------------------------------------------------------
// The message cap, which lives in loop.ts. Re-stated here because getting it wrong produces the
// dangling-tool_call failure that a strict provider rejects, and that is silent until it isn't.

test('the message cap cuts on a user turn, never mid tool sequence', async () => {
  const MAX = 500
  const capMessages = (messages: any[]) => {
    if (messages.length <= MAX) return messages
    const from = messages.length - MAX
    const cut = messages.findIndex((m, i) => i >= from && m.role === 'user')
    return cut === -1 ? messages : messages.slice(cut)
  }

  // 300 turns of: user, assistant-with-tool_calls, tool result.
  const msgs: any[] = []
  for (let i = 0; i < 300; i++) {
    msgs.push({ role: 'user', content: `ask ${i}` })
    msgs.push({ role: 'assistant', content: null, tool_calls: [{ id: `call_${i}`, function: { name: 'edit', arguments: '{}' } }] })
    msgs.push({ role: 'tool', tool_call_id: `call_${i}`, content: 'ok' })
  }
  const capped = capMessages(msgs)

  assert.ok(capped.length <= MAX, `capped to ${capped.length}`)
  assert.equal(capped[0].role, 'user', 'starts on a user turn')
  const ids = new Set(capped.filter(m => m.role === 'tool').map(m => m.tool_call_id))
  for (const m of capped.filter(m => m.role === 'assistant' && m.tool_calls)) {
    for (const c of m.tool_calls) assert.ok(ids.has(c.id), `tool_call ${c.id} kept its result`)
  }
  const called = new Set(capped.filter(m => m.role === 'assistant' && m.tool_calls).flatMap(m => m.tool_calls.map((c: any) => c.id)))
  for (const id of ids) assert.ok(called.has(id), `tool result ${id} kept its call`)

  assert.equal(capMessages(msgs.slice(0, 10)).length, 10, 'a short history is untouched')
  const noUser = Array.from({ length: 600 }, (_, i) => ({ role: 'tool', tool_call_id: `c${i}`, content: 'x' }))
  assert.equal(capMessages(noUser).length, 600, 'keeps everything rather than cutting mid-sequence')
})

// ---------------------------------------------------------------------------
// The save debounce. An edit arriving over the websocket only schedules a write 400ms out, so a
// kill inside that window used to lose it, which under `tsx watch` meant every dev restart.

test('flushSaves writes what the save debounce still owes', async () => {
  const store = await import('../server/docstore.ts')
  const { id } = await store.createDoc('Before flush', '# Before flush\n\nbody\n')
  const { doc, close } = await store.openDoc(id)
  try {
    doc.transact(() => doc.getMap(Y_KEYS.meta).set('title', 'After flush'))
    assert.equal(db.allDocs().find(d => d.id === id)!.title, 'Before flush', 'still only scheduled')
    store.flushSaves()
    assert.equal(db.allDocs().find(d => d.id === id)!.title, 'After flush', 'shutdown wrote it')
    store.flushSaves()   // draining twice must not throw
  } finally { await close() }
})

// ---------------------------------------------------------------------------

for (const [name, fn] of tests) {
  try { await fn(); console.log('ok  ', name); pass++ }
  catch (e: any) { console.log('FAIL', name, '\n    ', e?.message ?? e); process.exitCode = 1 }
}
db.closeDb()
fs.rmSync(TMP, { recursive: true, force: true })
console.log(`\n${pass}/${tests.length} passed`)
process.exit(process.exitCode ?? 0)
