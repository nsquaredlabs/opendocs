// Engine tests: run with `npm test`.
import assert from 'node:assert/strict'
import * as Y from 'yjs'
import { prosemirrorJSONToYXmlFragment, yXmlFragmentToProseMirrorRootNode, updateYFragment } from '@tiptap/y-tiptap'
import { schema, applyOps, outline, readBlocks, findBlock, hashNode, OpError, resolveSuggestion, listSuggestions, addCommentMark, commentAnchors } from '../server/engine.ts'
import { markdownToNodes, docToMarkdown } from '../shared/markdown.ts'

let passed = 0
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log('ok  ', name) } catch (e: any) { console.error('FAIL', name, '\n', e); process.exitCode = 1 }
}
const mk = (md: string) => {
  const r = applyOps(schema.node('doc', null, markdownToNodes(schema, md)), [])
  return r.doc
}
const ids = (doc: any) => { const o: string[] = []; doc.forEach((n: any) => o.push(n.attrs.bid)); return o }

const base = `# Plan\n\nWe ship 500 weekly active teams.\n\n## Goals\n\n- alpha\n- beta\n\n## Risks\n\nLegal review.\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n`

test('ids assigned and unique', () => {
  const d = mk(base)
  const all: string[] = []
  d.descendants(n => { if (n.attrs?.bid) all.push(n.attrs.bid) })
  assert.equal(new Set(all).size, all.length)
  assert.ok(all.length >= 8)
})

test('find replace keeps other text', () => {
  const d = mk(base)
  const r = applyOps(d, [{ op: 'replace', target: { find: '500 weekly' }, content: '750 weekly' }])
  assert.match(docToMarkdown(r.doc), /We ship 750 weekly active teams/)
})

test('find with markdown in quote still matches', () => {
  const d = mk('Some **bold words** here.')
  const r = applyOps(d, [{ op: 'replace', target: { find: '**bold words** here' }, content: 'strong text here' }])
  assert.match(docToMarkdown(r.doc), /Some strong text here/)
})

test('ambiguous find refused', () => {
  const d = mk('cat cat')
  assert.throws(() => applyOps(d, [{ op: 'replace', target: { find: 'cat' }, content: 'dog' }]), (e: any) => e.code === 'find_ambiguous')
  const r = applyOps(d, [{ op: 'replace', target: { find: 'cat', nth: 2 }, content: 'dog' }])
  assert.match(docToMarkdown(r.doc), /cat dog/)
})

test('block replace needs guard; keeps id for same type', () => {
  const d = mk(base)
  const p = ids(d)[1]
  assert.throws(() => applyOps(d, [{ op: 'replace', target: { ids: [p] }, content: 'New lead.' }]), (e: any) => e.code === 'missing_guard')
  assert.throws(() => applyOps(d, [{ op: 'replace', target: { ids: [p] }, content: 'x', if_hash: { [p]: 'zzzzzz' } }]), (e: any) => e.code === 'guard_mismatch')
  const h = hashNode(findBlock(d, p)!.node)
  const r = applyOps(d, [{ op: 'replace', target: { ids: [p] }, content: 'New lead.', if_hash: { [p]: h } }])
  assert.equal(ids(r.doc)[1], p)
  assert.match(docToMarkdown(r.doc), /New lead\./)
})

test('pending insert then fill', () => {
  const d = mk(base)
  const r1 = applyOps(d, [{ op: 'insert', at: { end: true }, pending: ['Timeline: milestones', 'Sources'] }])
  const pend = ids(r1.doc).filter(id => findBlock(r1.doc, id)!.node.type.name === 'pending')
  assert.equal(pend.length, 2)
  const r2 = applyOps(r1.doc, [{ op: 'replace', target: { ids: [pend[0]] }, content: '## Timeline\n\n- Q1 beta\n- Q2 GA' }])
  const md = docToMarkdown(r2.doc)
  assert.match(md, /## Timeline\n\n- Q1 beta/)
  assert.ok(md.indexOf('Timeline') < md.indexOf('pending: Sources'))
})

test('insert at end of section', () => {
  const d = mk(base)
  const goals = ids(d)[2]
  const r = applyOps(d, [{ op: 'insert', at: { end_of_section: goals }, content: 'Added under goals.' }])
  const md = docToMarkdown(r.doc)
  assert.ok(md.indexOf('Added under goals.') < md.indexOf('## Risks'))
  assert.ok(md.indexOf('Added under goals.') > md.indexOf('- beta'))
})

test('list item insert after item', () => {
  const d = mk(base)
  const list = findBlock(d, ids(d)[3])!.node
  const firstItem = list.firstChild!.attrs.bid
  const r = applyOps(d, [{ op: 'insert', at: { after: firstItem }, content: '- gamma' }])
  assert.match(docToMarkdown(r.doc), /- alpha\n- gamma\n- beta/)
})

test('table cell replace and row insert', () => {
  const d = mk(base)
  const table = ids(d).find(id => findBlock(d, id)!.node.type.name === 'table')!
  const r = applyOps(d, [
    { op: 'replace', target: { cell: { table, row: 1, col: 1 } }, content: '**42**' },
    { op: 'insert_row', table, cells: ['3', '4'] },
  ])
  assert.match(docToMarkdown(r.doc), /\| 1 \| \*\*42\*\* \|\n\| 3 \| 4 \|/)
})

test('move section heading after another', () => {
  const d = mk(base)
  const [h1, lead, goals, list, risks, legal] = ids(d)
  const r = applyOps(d, [{ op: 'move', ids: [risks, legal], at: { before: goals } }])
  const md = docToMarkdown(r.doc)
  assert.ok(md.indexOf('## Risks') < md.indexOf('## Goals'))
  void h1; void lead; void list
})

test('atomic: failing op leaves doc unchanged', () => {
  const d = mk(base)
  assert.throws(() => applyOps(d, [
    { op: 'replace', target: { find: '500' }, content: '600' },
    { op: 'replace', target: { find: 'nonexistent words' }, content: 'x' },
  ]))
  assert.match(docToMarkdown(d), /500/)
})

test('suggestions: replace, accept, reject', () => {
  const d = mk('Revenue grew 10% last year.')
  const r = applyOps(d, [{ op: 'replace', target: { find: '10%' }, content: '12%' }], { suggest: true })
  const sug = listSuggestions(r.doc)
  assert.equal(sug.length, 1)
  assert.equal(sug[0].ins, '12%'); assert.equal(sug[0].del, '10%')
  assert.match(docToMarkdown(resolveSuggestion(r.doc, sug[0].sid, true)), /grew 12% last/)
  assert.match(docToMarkdown(resolveSuggestion(r.doc, sug[0].sid, false)), /grew 10% last/)
})

test('suggestions: block insert rejected disappears', () => {
  const d = mk('One.\n\nTwo.')
  const first = ids(d)[0]
  const r = applyOps(d, [{ op: 'insert', at: { after: first }, content: 'Inserted para.' }], { suggest: true })
  const out = resolveSuggestion(r.doc, '*', false)
  assert.equal(docToMarkdown(out).trim(), 'One.\n\nTwo.')
})

test('comment anchor', () => {
  const d = mk(base)
  const { doc, quote } = addCommentMark(d, 't1', { find: 'Legal review' })
  assert.equal(quote, 'Legal review')
  assert.equal(commentAnchors(doc).get('t1')?.quote, 'Legal review')
  assert.match(readBlocks(doc), /⟦Legal review⟧\^t1/)
})

test('yjs round trip keeps untouched blocks and merges concurrent edit', () => {
  const ydoc = new Y.Doc()
  const frag = ydoc.getXmlFragment('tab:main')
  const d = mk(base)
  prosemirrorJSONToYXmlFragment(schema, d.toJSON(), frag)
  // a "user" edits the Risks paragraph in a second replica
  const other = new Y.Doc()
  Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc))
  const ofrag = other.getXmlFragment('tab:main')
  const opm = yXmlFragmentToProseMirrorRootNode(ofrag, schema)
  const edited = applyOps(opm, [{ op: 'replace', target: { find: 'Legal review' }, content: 'Legal and privacy review' }])
  updateYFragment(other, ofrag, edited.doc, { mapping: new Map(), isOMark: new Map() })
  // meanwhile the agent edits the lead on the first replica
  const pm = yXmlFragmentToProseMirrorRootNode(frag, schema)
  const agent = applyOps(pm, [{ op: 'replace', target: { find: '500' }, content: '750' }])
  updateYFragment(ydoc, frag, agent.doc, { mapping: new Map(), isOMark: new Map() })
  // sync both ways
  Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(other))
  Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc))
  const a = docToMarkdown(yXmlFragmentToProseMirrorRootNode(frag, schema))
  const b = docToMarkdown(yXmlFragmentToProseMirrorRootNode(ofrag, schema))
  assert.equal(a, b)
  assert.match(a, /750 weekly/)
  assert.match(a, /Legal and privacy review/)
})

test('outline format', () => {
  const o = outline(mk(base))
  assert.match(o, /b[a-z0-9]{6} h=[0-9a-f]{6} {2}# Plan/)
  assert.match(o, /▦ table 2×2/)
})

console.log(`\n${passed} passed`)
