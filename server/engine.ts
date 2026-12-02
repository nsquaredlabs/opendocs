// The document engine: block lookup, views for the agent, and atomic edit ops.
// Everything here works on a ProseMirror doc; docstore.ts moves it in and out of Yjs.
import { getSchema } from '@tiptap/core'
import { EditorState, type Transaction } from '@tiptap/pm/state'
import { Fragment, Slice, type Node as PMNode, type Schema } from '@tiptap/pm/model'
import { baseExtensions, ensureIds, newBlockId, ID_TYPES } from '../shared/schema.ts'
import {
  blockToMarkdown, inlineMarkdownToNodes, inlineToMarkdown, markdownToNodes,
} from '../shared/markdown.ts'

export const schema: Schema = getSchema(baseExtensions())

// ---------------------------------------------------------------------------
// Hashing and lookup

export function hashNode(node: PMNode): string {
  const json = JSON.stringify(node.toJSON(), (k, v) => (k === 'bid' ? undefined : v))
  let h = 0x811c9dc5
  for (let i = 0; i < json.length; i++) { h ^= json.charCodeAt(i); h = Math.imul(h, 0x01000193) }
  return (h >>> 0).toString(16).padStart(8, '0').slice(0, 6)
}

export interface Located { node: PMNode; pos: number; parent: PMNode; index: number; depth: number }

export function findBlock(doc: PMNode, bid: string): Located | null {
  let found: Located | null = null
  doc.descendants((node, pos, parent, index) => {
    if (found) return false
    if (node.attrs?.bid === bid) {
      found = { node, pos, parent: parent!, index, depth: doc.resolve(pos).depth }
      return false
    }
  })
  return found
}

export class OpError extends Error {
  constructor(public code: string, message: string, public detail?: unknown) { super(message) }
}

const cleanIdMarkers = (s: string) => s.replace(/\s*⟨b[a-z0-9]{6}[^⟩]*⟩/g, '')

// ---------------------------------------------------------------------------
// Views

const snippet = (s: string, n = 140) => (s.length > n ? s.slice(0, n - 1) + '…' : s)

function lineFor(node: PMNode, depth: number): string[] {
  const pad = '  '.repeat(depth)
  const id = `${node.attrs.bid ?? '?'} h=${hashNode(node)}`
  const md = (n: PMNode) => snippet(inlineToMarkdown(n, { annotate: true }).replace(/\n/g, ' '))
  switch (node.type.name) {
    case 'heading': return [`${pad}${id}  ${'#'.repeat(node.attrs.level)} ${md(node)}`]
    case 'paragraph': return [`${pad}${id}  ¶ ${node.content.size ? md(node) : '(empty)'}`]
    case 'pending': return [`${pad}${id}  ⧗ pending: ${node.attrs.intent}`]
    case 'chart': {
      let title = ''
      try { const s = JSON.parse(node.attrs.spec); title = typeof s.title === 'string' ? s.title : s.title?.text ?? s.mark?.type ?? s.mark ?? '' } catch { title = '(invalid JSON)' }
      return [`${pad}${id}  ▥ chart: ${title}`]
    }
    case 'diagram': return [`${pad}${id}  ◇ diagram (${node.attrs.kind}): ${snippet(node.attrs.source.replace(/\s+/g, ' '), 80)}`]
    case 'table': {
      const header: string[] = []
      node.firstChild?.forEach(c => header.push(c.textContent))
      return [`${pad}${id}  ▦ table ${node.childCount}×${node.firstChild?.childCount ?? 0}: ${snippet(header.join(' | '), 120)}`]
    }
    case 'bulletList': case 'orderedList': case 'taskList': {
      const out = [`${pad}${id}  ${node.type.name} (${node.childCount} items)`]
      node.forEach(item => {
        const first = item.firstChild
        const box = item.type.name === 'taskItem' ? (item.attrs.checked ? '[x] ' : '[ ] ') : ''
        out.push(`${pad}  ${item.attrs.bid} h=${hashNode(item)}  • ${box}${first ? md(first) : ''}`)
        item.forEach((c, _o, i) => { if (i > 0) out.push(...lineFor(c, depth + 2)) })
      })
      return out
    }
    case 'blockquote': return [`${pad}${id}  > ${snippet(node.textContent)}`]
    case 'codeBlock': return [`${pad}${id}  code(${node.attrs.language ?? ''}): ${snippet(node.textContent.replace(/\n/g, ' ⏎ '), 80)}`]
    case 'horizontalRule': return [`${pad}${id}  ---`]
    case 'image': return [`${pad}${id}  image: ${node.attrs.alt ?? ''} ${node.attrs.src?.slice(0, 60)}`]
    default: return [`${pad}${id}  ${node.type.name}`]
  }
}

/** One line per block, with ids and hashes. */
export function outline(doc: PMNode): string {
  const lines: string[] = []
  doc.forEach(n => lines.push(...lineFor(n, 0)))
  return lines.join('\n')
}

/** Full markdown of blocks, each prefixed with its id marker. */
export function readBlocks(doc: PMNode, opts: { ids?: string[]; section?: string } = {}): string {
  const out: string[] = []
  const emit = (n: PMNode) => {
    let body = blockToMarkdown(n, { annotate: true })
    if (['bulletList', 'orderedList', 'taskList'].includes(n.type.name)) {
      // tag each item line with its id so items can be targeted
      const lines = body.split('\n')
      let itemIdx = 0
      const items: PMNode[] = []
      n.forEach(i => items.push(i))
      body = lines.map(l => {
        if (/^(- |\d+\. )/.test(l) && items[itemIdx]) {
          const it = items[itemIdx++]
          return `${l}  ⟨${it.attrs.bid} h=${hashNode(it)}⟩`
        }
        return l
      }).join('\n')
    }
    out.push(`⟨${n.attrs.bid} h=${hashNode(n)}⟩\n${body}`)
  }
  if (opts.section) {
    const loc = findBlock(doc, opts.section)
    if (!loc) throw new OpError('not_found', `No block ${opts.section}`)
    const [from, to] = sectionRange(doc, loc)
    doc.forEach((n, off) => { if (off >= from && off < to) emit(n) })
  } else if (opts.ids?.length) {
    for (const id of opts.ids) {
      const loc = findBlock(doc, id)
      if (!loc) throw new OpError('not_found', `No block ${id}`)
      emit(loc.node)
    }
  } else doc.forEach(emit)
  return out.join('\n\n')
}

/** Plain-text search, returning block ids and context. */
export function search(doc: PMNode, text: string, limit = 20): string {
  const q = text.toLowerCase()
  const hits: string[] = []
  doc.descendants((node) => {
    if (!node.isTextblock) return
    const t = node.textContent
    let i = t.toLowerCase().indexOf(q)
    while (i >= 0 && hits.length < limit) {
      hits.push(`${node.attrs.bid}  …${t.slice(Math.max(0, i - 50), i + q.length + 50)}…`)
      i = t.toLowerCase().indexOf(q, i + 1)
    }
    return false
  })
  return hits.length ? hits.join('\n') : 'no matches'
}

// ---------------------------------------------------------------------------
// Text finding

interface TextRange { from: number; to: number; block: PMNode; blockPos: number }

function textblocks(doc: PMNode, within?: string): { node: PMNode; pos: number }[] {
  let root = doc, base = 0
  if (within) {
    const loc = findBlock(doc, within)
    if (!loc) throw new OpError('not_found', `within: no block ${within}`)
    root = loc.node; base = loc.pos + 1
    if (root.isTextblock) return [{ node: root, pos: loc.pos }]
  }
  const out: { node: PMNode; pos: number }[] = []
  root.descendants((node, pos) => { if (node.isTextblock) { out.push({ node, pos: base + pos }); return false } })
  return out
}

/** Text of a textblock with a map from char offset -> doc position. */
function textMap(block: PMNode, blockPos: number) {
  let text = ''
  const map: number[] = []
  block.forEach((child, offset) => {
    const start = blockPos + 1 + offset
    if (child.isText) {
      for (let i = 0; i < child.text!.length; i++) { text += child.text![i]; map.push(start + i) }
    } else { text += child.type.name === 'hardBreak' ? '\n' : '￼'; map.push(start) }
  })
  map.push(blockPos + 1 + block.content.size)
  return { text, map }
}

const stripMd = (s: string) => s.replace(/\*\*|__|~~|`/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/(^|[^*])\*([^*]+)\*/g, '$1$2')
const normWs = (s: string) => s.replace(/\s+/g, ' ')

export function findText(doc: PMNode, text: string, nth?: number, within?: string): TextRange {
  if (!text) throw new OpError('bad_target', 'find text is empty')
  text = text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\\([\\`*_[\]#>+-])/g, '$1')
  const blocks = textblocks(doc, within)
  const attempt = (needle: string, norm: (s: string) => string) => {
    const hits: TextRange[] = []
    for (const b of blocks) {
      const { text: t, map } = textMap(b.node, b.pos)
      const hay = norm(t)
      // map from normalized index back to raw index
      const idxMap: number[] = []
      if (norm === normWs) {
        let j = 0
        for (let i = 0; i < t.length; i++) {
          if (/\s/.test(t[i]) && i > 0 && /\s/.test(t[i - 1])) continue
          idxMap[j++] = i
        }
        idxMap[j] = t.length
      }
      let i = hay.indexOf(needle)
      while (i >= 0) {
        const rawFrom = norm === normWs ? idxMap[i] : i
        const rawTo = norm === normWs ? idxMap[i + needle.length] ?? t.length : i + needle.length
        hits.push({ from: map[rawFrom], to: map[rawTo] ?? map[map.length - 1], block: b.node, blockPos: b.pos })
        i = hay.indexOf(needle, i + 1)
      }
    }
    return hits
  }
  let hits = attempt(text, s => s)
  if (!hits.length) hits = attempt(normWs(text), normWs)
  if (!hits.length) hits = attempt(normWs(stripMd(text)), normWs)
  if (!hits.length) {
    if (/\n\s*\n/.test(text)) throw new OpError('find_none', 'find text spans several blocks; target the blocks by id instead')
    throw new OpError('find_none', `Text not found: "${snippet(text, 80)}". Quote words exactly as they stand in the doc (re-read the block), without markdown.`)
  }
  if (hits.length > 1 && !nth) {
    throw new OpError('find_ambiguous', `"${snippet(text, 60)}" occurs ${hits.length} times; add "nth" (1-based) or "within" a block id, or quote more words.`,
      hits.map(h => h.block.attrs.bid))
  }
  const hit = hits[(nth ?? 1) - 1]
  if (!hit) throw new OpError('find_none', `nth=${nth} but only ${hits.length} matches`)
  return hit
}

// ---------------------------------------------------------------------------
// Sections

/** [from, to) offsets of top-level children belonging to a heading's section. */
export function sectionRange(doc: PMNode, loc: Located): [number, number] {
  if (loc.depth !== 0) throw new OpError('bad_target', 'section targets must be a top-level heading')
  if (loc.node.type.name !== 'heading') return [loc.pos, loc.pos + loc.node.nodeSize]
  const level = loc.node.attrs.level
  let end = doc.content.size
  doc.forEach((n, off) => {
    if (off > loc.pos && end === doc.content.size && n.type.name === 'heading' && n.attrs.level <= level) end = off
  })
  return [loc.pos, end]
}

// ---------------------------------------------------------------------------
// Ops

export type Target =
  | { find: string; nth?: number; within?: string }
  | { ids: string[] }
  | { cell: { table: string; row: number; col: number } }

export type At =
  | { after: string } | { before: string } | { end_of_section: string }
  | { start: true } | { end: true }

export type Op =
  | { op: 'replace'; target: Target; content: string; as?: 'markdown' | 'text'; if_hash?: Record<string, string>; force?: boolean }
  | { op: 'insert'; at: At; content?: string; pending?: string[] }
  | { op: 'delete'; target: Target; if_hash?: Record<string, string>; force?: boolean }
  | { op: 'move'; ids: string[]; at: At }
  | { op: 'set_checked'; id: string; checked: boolean }
  | { op: 'insert_row'; table: string; at_row?: number; cells: string[] }
  | { op: 'delete_row'; table: string; row: number }
  | { op: 'set_chart'; id: string; spec: unknown }
  | { op: 'set_diagram'; id: string; source: string; kind?: 'mermaid' | 'svg' }

export interface ApplyOptions { suggest?: boolean; author?: string }
export interface ApplyResult { doc: PMNode; written: string[]; touched: string[]; notes: string[] }

const LIST_TYPES = ['bulletList', 'orderedList', 'taskList']
const ITEM_TYPES = ['listItem', 'taskItem']

function mark(schema: Schema, name: string, sid: string, author: string) {
  return schema.marks[name].create({ sid, author })
}

/** Apply suggestion marks to all text in a set of nodes. */
function markAll(nodes: PMNode[], m: ReturnType<typeof mark>): PMNode[] {
  const walk = (n: PMNode): PMNode => {
    if (n.isText) return n.mark(m.addToSet(n.marks))
    if (!n.content.size) return n
    const kids: PMNode[] = []
    n.forEach(c => kids.push(walk(c)))
    return n.copy(Fragment.from(kids))
  }
  return nodes.map(walk)
}

function resolveTargetBlocks(doc: PMNode, ids: string[]) {
  if (!ids.length) throw new OpError('bad_target', 'ids is empty')
  const locs = ids.map(id => {
    const l = findBlock(doc, id)
    if (!l) throw new OpError('not_found', `No block ${id} (it may have been deleted or replaced — read the outline again)`)
    return l
  })
  // must be contiguous siblings
  for (let i = 1; i < locs.length; i++) {
    const prev = locs[i - 1], cur = locs[i]
    if (cur.parent !== prev.parent || cur.pos !== prev.pos + prev.node.nodeSize) {
      throw new OpError('bad_target', 'ids must be adjacent siblings, in document order')
    }
  }
  return { locs, from: locs[0].pos, to: locs[locs.length - 1].pos + locs[locs.length - 1].node.nodeSize }
}

function checkGuards(locs: Located[], op: { if_hash?: Record<string, string>; force?: boolean }) {
  if (op.force) return
  for (const l of locs) {
    if (l.node.type.name === 'pending') continue
    const want = op.if_hash?.[l.node.attrs.bid]
    const have = hashNode(l.node)
    if (!want) throw new OpError('missing_guard', `Replacing/deleting block ${l.node.attrs.bid} needs if_hash {"${l.node.attrs.bid}":"<h from your last read>"}`)
    if (want !== have) {
      throw new OpError('guard_mismatch', `Block ${l.node.attrs.bid} changed since you read it (someone edited it). Re-read it and keep their edit.`, {
        id: l.node.attrs.bid, now: blockToMarkdown(l.node, { annotate: true }), h: have,
      })
    }
  }
}

/** Parse markdown into nodes fitting the parent of the target (list items when in a list). */
function nodesFor(parentType: string, markdown: string): PMNode[] {
  const nodes = markdownToNodes(schema, cleanIdMarkers(markdown))
  if (LIST_TYPES.includes(parentType)) {
    const itemType = parentType === 'taskList' ? 'taskItem' : 'listItem'
    const items: PMNode[] = []
    for (const n of nodes) {
      if (LIST_TYPES.includes(n.type.name)) n.forEach(i => {
        items.push(i.type.name === itemType ? i : schema.nodes[itemType].create(itemType === 'taskItem' ? { checked: false } : null, i.content))
      })
      else items.push(schema.nodes[itemType].create(null, n.type.name === 'paragraph' ? n : schema.nodes.paragraph.create(null, schema.text(n.textContent || ' '))))
    }
    return items
  }
  return nodes
}

function resolveAt(doc: PMNode, at: At): { pos: number; parentType: string } {
  if ('start' in at) return { pos: 0, parentType: 'doc' }
  if ('end' in at) {
    // before a trailing empty paragraph, so the doc doesn't grow blank tails
    const last = doc.lastChild
    if (last && last.type.name === 'paragraph' && last.content.size === 0 && doc.childCount > 1) {
      return { pos: doc.content.size - last.nodeSize, parentType: 'doc' }
    }
    return { pos: doc.content.size, parentType: 'doc' }
  }
  const id = 'after' in at ? at.after : 'before' in at ? at.before : at.end_of_section
  const loc = findBlock(doc, id)
  if (!loc) throw new OpError('not_found', `No block ${id}`)
  if ('end_of_section' in at) {
    const [, to] = sectionRange(doc, loc)
    // skip back over trailing empty paragraphs
    return { pos: to, parentType: 'doc' }
  }
  const pos = 'after' in at ? loc.pos + loc.node.nodeSize : loc.pos
  return { pos, parentType: loc.parent.type.name }
}

function newIdsFor(nodes: PMNode[]): PMNode[] {
  // fresh ids for every id-carrying node so inserted content never collides
  const walk = (n: PMNode): PMNode => {
    const attrs = ID_TYPES.includes(n.type.name) ? { ...n.attrs, bid: newBlockId() } : n.attrs
    if (n.isText) return n
    const kids: PMNode[] = []
    n.forEach(c => kids.push(walk(c)))
    return n.type.create(attrs, kids.length ? Fragment.from(kids) : n.content, n.marks)
  }
  return nodes.map(walk)
}

function written(nodes: PMNode[]): string[] {
  return nodes.map(n => lineFor(n, 0).join('\n'))
}

export function applyOps(doc: PMNode, ops: Op[], opts: ApplyOptions = {}): ApplyResult {
  const state = EditorState.create({ schema, doc })
  const tr: Transaction = state.tr
  const out: string[] = []
  const touched: string[] = []
  const notes: string[] = []
  const author = opts.author ?? 'agent'
  const sid = () => 's' + newBlockId().slice(1)

  ops.forEach((op, i) => {
    const d = tr.doc
    const tag = `op ${i} (${op.op})`
    try {
      switch (op.op) {
        case 'replace': {
          const t = op.target
          if ('find' in t) {
            const r = findText(d, t.find, t.nth, t.within)
            if (/\n\s*\n/.test(op.content)) throw new OpError('bad_content', 'Replacement for a find target must be inline (one paragraph). Replace the block by id to change structure.')
            const useText = op.as === 'text' || (op.as !== 'markdown' && !/[*_`[\]~<]/.test(op.content))
            const inline = useText ? (op.content ? [schema.text(op.content, d.resolve(r.from).marks())] : []) : inlineMarkdownToNodes(schema, op.content)
            if (opts.suggest) {
              const s = sid()
              tr.addMark(r.from, r.to, mark(schema, 'deletion', s, author))
              if (inline.length) tr.insert(r.to, markAll(inline, mark(schema, 'insertion', s, author)))
            } else {
              // keep comment threads anchored when their words are rewritten
              const comments = new Map<string, ReturnType<typeof schema.marks.comment.create>>()
              d.nodesBetween(r.from, r.to, n => { for (const m of n.marks) if (m.type.name === 'comment') comments.set(m.attrs.tid, m) })
              tr.replaceWith(r.from, r.to, inline)
              const size = inline.reduce((s, n) => s + n.nodeSize, 0)
              for (const m of comments.values()) if (size) tr.addMark(r.from, r.from + size, m)
            }
            touched.push(r.block.attrs.bid)
            out.push(`${tag}: in ${r.block.attrs.bid}: ${lineFor(tr.doc.nodeAt(tr.mapping.map(r.blockPos)) ?? r.block, 0)[0]}`)
          } else if ('ids' in t) {
            const { locs, from, to } = resolveTargetBlocks(d, t.ids)
            checkGuards(locs, op)
            let nodes = nodesFor(locs[0].parent.type.name, op.content)
            if (!nodes.length) throw new OpError('bad_content', 'content parsed to nothing; use delete to remove blocks')
            nodes = newIdsFor(nodes)
            // keep a single block's id when re-written as the same type (stable references)
            if (locs.length === 1 && nodes.length === 1 && nodes[0].type === locs[0].node.type && locs[0].node.type.name !== 'pending') {
              nodes[0] = nodes[0].type.create({ ...nodes[0].attrs, bid: locs[0].node.attrs.bid }, nodes[0].content, nodes[0].marks)
            }
            if (opts.suggest && !locs.every(l => l.node.type.name === 'pending')) {
              const s = sid()
              const delMark = mark(schema, 'deletion', s, author)
              for (const l of locs) tr.addMark(tr.mapping.map(l.pos), tr.mapping.map(l.pos + l.node.nodeSize), delMark)
              nodes = nodes.map(n => (n.attrs.bid === locs[0].node.attrs.bid ? n.type.create({ ...n.attrs, bid: newBlockId() }, n.content, n.marks) : n))
              tr.insert(tr.mapping.map(to), markAll(nodes, mark(schema, 'insertion', s, author)))
            } else {
              tr.replaceWith(from, to, nodes)
            }
            touched.push(...nodes.map(n => n.attrs.bid))
            out.push(`${tag}: wrote\n${written(nodes).join('\n')}`)
          } else if ('cell' in t) {
            const cellPos = locateCell(d, t.cell.table, t.cell.row, t.cell.col)
            const cell = d.nodeAt(cellPos)!
            const nodes = newIdsFor(markdownToNodes(schema, cleanIdMarkers(op.content || ' ')).filter(n => n.isTextblock || n.type.name === 'bulletList'))
            const content = nodes.length ? nodes : [schema.nodes.paragraph.create()]
            if (opts.suggest) {
              const s = sid()
              tr.addMark(cellPos + 1, cellPos + cell.nodeSize - 1, mark(schema, 'deletion', s, author))
              tr.insert(cellPos + cell.nodeSize - 1, markAll(content, mark(schema, 'insertion', s, author)))
            } else tr.replaceWith(cellPos + 1, cellPos + cell.nodeSize - 1, content)
            touched.push(t.cell.table)
            out.push(`${tag}: cell r${t.cell.row} c${t.cell.col} of ${t.cell.table} set`)
          }
          break
        }
        case 'insert': {
          const { pos, parentType } = resolveAt(d, op.at)
          let nodes: PMNode[]
          if (op.pending?.length) nodes = op.pending.map(intent => schema.nodes.pending.create({ intent, bid: newBlockId() }))
          else {
            if (!op.content) throw new OpError('bad_content', 'insert needs content or pending')
            nodes = newIdsFor(nodesFor(parentType, op.content))
            if (opts.suggest) nodes = markAll(nodes, mark(schema, 'insertion', sid(), author))
          }
          tr.insert(pos, nodes)
          touched.push(...nodes.map(n => n.attrs.bid))
          out.push(`${tag}: wrote\n${written(nodes).join('\n')}`)
          break
        }
        case 'delete': {
          const t = op.target
          if ('find' in t) {
            const r = findText(d, t.find, t.nth, t.within)
            if (opts.suggest) tr.addMark(r.from, r.to, mark(schema, 'deletion', sid(), author))
            else tr.delete(r.from, r.to)
            touched.push(r.block.attrs.bid)
            out.push(`${tag}: deleted text in ${r.block.attrs.bid}`)
          } else if ('ids' in t) {
            const { locs, from, to } = resolveTargetBlocks(d, t.ids)
            checkGuards(locs, op)
            if (opts.suggest && !locs.every(l => l.node.type.name === 'pending')) tr.addMark(from, to, mark(schema, 'deletion', sid(), author))
            else tr.delete(from, to)
            out.push(`${tag}: deleted ${t.ids.join(', ')}`)
          } else throw new OpError('bad_target', 'delete a cell by replacing it with empty content')
          break
        }
        case 'move': {
          const { from, to, locs } = resolveTargetBlocks(d, op.ids)
          const slice = d.slice(from, to)
          const { pos } = resolveAt(d, op.at)
          if (pos > from && pos < to) throw new OpError('bad_target', 'cannot move blocks inside themselves')
          tr.delete(from, to)
          tr.insert(tr.mapping.map(pos), slice.content)
          touched.push(...locs.map(l => l.node.attrs.bid))
          out.push(`${tag}: moved ${op.ids.join(', ')}`)
          break
        }
        case 'set_checked': {
          const loc = findBlock(d, op.id)
          if (!loc || loc.node.type.name !== 'taskItem') throw new OpError('bad_target', `${op.id} is not a task item`)
          tr.setNodeAttribute(loc.pos, 'checked', !!op.checked)
          touched.push(op.id)
          out.push(`${tag}: ${op.id} ${op.checked ? 'checked' : 'unchecked'}`)
          break
        }
        case 'insert_row': {
          const loc = findBlock(d, op.table)
          if (!loc || loc.node.type.name !== 'table') throw new OpError('bad_target', `${op.table} is not a table`)
          const width = loc.node.firstChild?.childCount ?? op.cells.length
          const cells = Array.from({ length: width }, (_, i) => {
            const inline = op.cells[i] ? inlineMarkdownToNodes(schema, op.cells[i]) : []
            let para = schema.nodes.paragraph.create({ bid: newBlockId() }, inline)
            if (opts.suggest) para = markAll([para], mark(schema, 'insertion', sid(), author))[0]
            return schema.nodes.tableCell.create(null, para)
          })
          const row = schema.nodes.tableRow.create(null, cells)
          const n = loc.node.childCount
          let idx = op.at_row ?? -1
          if (idx < 0) idx = n + 1 + idx
          idx = Math.max(1, Math.min(n, idx))
          let p = loc.pos + 1
          for (let r = 0; r < idx; r++) p += loc.node.child(r).nodeSize
          tr.insert(p, row)
          touched.push(op.table)
          out.push(`${tag}: row inserted at ${idx} in ${op.table}`)
          break
        }
        case 'delete_row': {
          const loc = findBlock(d, op.table)
          if (!loc || loc.node.type.name !== 'table') throw new OpError('bad_target', `${op.table} is not a table`)
          const n = loc.node.childCount
          const idx = op.row < 0 ? n + op.row : op.row
          if (idx < 0 || idx >= n) throw new OpError('cell_none', `table has ${n} rows (0 = header)`)
          let p = loc.pos + 1
          for (let r = 0; r < idx; r++) p += loc.node.child(r).nodeSize
          const rowNode = loc.node.child(idx)
          if (opts.suggest) tr.addMark(p, p + rowNode.nodeSize, mark(schema, 'deletion', sid(), author))
          else tr.delete(p, p + rowNode.nodeSize)
          touched.push(op.table)
          out.push(`${tag}: row ${idx} deleted from ${op.table}`)
          break
        }
        case 'set_chart': {
          const loc = findBlock(d, op.id)
          if (!loc || loc.node.type.name !== 'chart') throw new OpError('bad_target', `${op.id} is not a chart`)
          const spec = typeof op.spec === 'string' ? op.spec : JSON.stringify(op.spec)
          try { JSON.parse(spec) } catch { throw new OpError('bad_content', 'spec is not valid JSON') }
          tr.setNodeAttribute(loc.pos, 'spec', spec)
          touched.push(op.id)
          out.push(`${tag}: chart ${op.id} updated`)
          break
        }
        case 'set_diagram': {
          const loc = findBlock(d, op.id)
          if (!loc || loc.node.type.name !== 'diagram') throw new OpError('bad_target', `${op.id} is not a diagram`)
          tr.setNodeAttribute(loc.pos, 'source', op.source)
          if (op.kind) tr.setNodeAttribute(loc.pos, 'kind', op.kind)
          touched.push(op.id)
          out.push(`${tag}: diagram ${op.id} updated`)
          break
        }
        default: throw new OpError('bad_op', `Unknown op ${(op as any).op}`)
      }
    } catch (e: any) {
      if (e instanceof OpError) { e.message = `${tag}: ${e.message}`; throw e }
      throw new OpError('invalid', `${tag}: ${e.message}`)
    }
  })

  // never leave the doc empty; keep ids complete and unique
  if (tr.doc.childCount === 0) tr.insert(0, schema.nodes.paragraph.create())
  ensureIds(tr.doc, tr)
  // validate charts
  tr.doc.descendants(n => {
    if (n.type.name === 'chart') { try { JSON.parse(n.attrs.spec) } catch { notes.push(`chart ${n.attrs.bid}: spec is not valid JSON`) } }
  })
  return { doc: tr.doc, written: out, touched: [...new Set(touched)], notes }
}

function locateCell(doc: PMNode, tableId: string, row: number, col: number): number {
  const loc = findBlock(doc, tableId)
  if (!loc || loc.node.type.name !== 'table') throw new OpError('bad_target', `${tableId} is not a table`)
  const rows = loc.node.childCount
  const r = row < 0 ? rows + row : row
  if (r < 0 || r >= rows) throw new OpError('cell_none', `row ${row} out of range: table has ${rows} rows (0 = header)`)
  const rowNode = loc.node.child(r)
  const cols = rowNode.childCount
  const c = col < 0 ? cols + col : col
  if (c < 0 || c >= cols) throw new OpError('cell_none', `col ${col} out of range: table has ${cols} columns`)
  let p = loc.pos + 1
  for (let i = 0; i < r; i++) p += loc.node.child(i).nodeSize
  p += 1
  for (let i = 0; i < c; i++) p += rowNode.child(i).nodeSize
  return p
}

// ---------------------------------------------------------------------------
// Comments anchoring and suggestions resolution (shared by agent + HTTP API)

export function addCommentMark(doc: PMNode, tid: string, anchor: { find: string; nth?: number; within?: string }) {
  const r = findText(doc, anchor.find, anchor.nth, anchor.within)
  const state = EditorState.create({ schema, doc })
  const tr = state.tr.addMark(r.from, r.to, schema.marks.comment.create({ tid }))
  return { doc: tr.doc, quote: doc.textBetween(r.from, r.to, ' '), block: r.block.attrs.bid as string }
}

export function removeCommentMark(doc: PMNode, tid: string) {
  const state = EditorState.create({ schema, doc })
  const tr = state.tr
  doc.descendants((n, pos) => {
    if (n.isText) {
      const m = n.marks.find(m => m.type.name === 'comment' && m.attrs.tid === tid)
      if (m) tr.removeMark(pos, pos + n.nodeSize, m)
    }
  })
  return tr.doc
}

/** Where each comment thread is anchored: tid -> {block, quote}. */
export function commentAnchors(doc: PMNode): Map<string, { block: string; quote: string }> {
  const res = new Map<string, { block: string; quote: string }>()
  doc.descendants((n) => {
    if (!n.isTextblock) return
    n.forEach(c => {
      for (const m of c.marks) if (m.type.name === 'comment') {
        const prev = res.get(m.attrs.tid)
        res.set(m.attrs.tid, { block: prev?.block ?? n.attrs.bid, quote: (prev?.quote ?? '') + (c.text ?? '') })
      }
    })
    return false
  })
  return res
}

export function listSuggestions(doc: PMNode) {
  const map = new Map<string, { sid: string; author: string; ins: string; del: string; block: string }>()
  doc.descendants((n, _p, parent) => {
    if (!n.isText) return
    for (const m of n.marks) if (m.type.name === 'insertion' || m.type.name === 'deletion') {
      const e = map.get(m.attrs.sid) ?? { sid: m.attrs.sid, author: m.attrs.author, ins: '', del: '', block: parent?.attrs?.bid }
      if (m.type.name === 'insertion') e.ins += n.text; else e.del += n.text
      map.set(m.attrs.sid, e)
    }
  })
  return [...map.values()]
}

/** Accept or reject one suggestion (sid) or all (sid = '*'). */
export function resolveSuggestion(doc: PMNode, sid: string, accept: boolean): PMNode {
  const state = EditorState.create({ schema, doc })
  const tr = state.tr
  const removeText: [number, number][] = []
  doc.descendants((n, pos) => {
    if (!n.isText) return
    for (const m of n.marks) {
      if ((m.type.name !== 'insertion' && m.type.name !== 'deletion') || (sid !== '*' && m.attrs.sid !== sid)) continue
      const keep = (m.type.name === 'insertion') === accept
      if (keep) tr.removeMark(pos, pos + n.nodeSize, m)
      else removeText.push([pos, pos + n.nodeSize])
    }
  })
  for (const [from, to] of removeText.reverse()) tr.delete(tr.mapping.map(from), tr.mapping.map(to))
  return cleanupEmpty(tr.doc, doc)
}

/** Remove textblocks that became empty because all their text was a resolved suggestion. */
function cleanupEmpty(next: PMNode, prev: PMNode): PMNode {
  const prevIds = new Set<string>()
  prev.descendants(n => { if (n.isTextblock && n.content.size > 0 && n.attrs.bid) prevIds.add(n.attrs.bid) })
  const state = EditorState.create({ schema, doc: next })
  const tr = state.tr
  const kill: [number, number][] = []
  next.descendants((n, pos) => {
    if (n.isTextblock && n.content.size === 0 && prevIds.has(n.attrs.bid)) kill.push([pos, pos + n.nodeSize])
    if (n.isTextblock) return false
  })
  for (const [f, t] of kill.reverse()) {
    try {
      const $f = tr.doc.resolve(tr.mapping.map(f))
      // delete the enclosing list item / cell content safely
      if ($f.parent.type.name === 'listItem' || $f.parent.type.name === 'taskItem') {
        if ($f.parent.childCount === 1) { const d = $f.depth - 1; tr.delete($f.before(d + 1), $f.after(d + 1)); continue }
      }
      if ($f.parent.type.name === 'tableCell' || $f.parent.type.name === 'tableHeader') continue
      tr.delete(tr.mapping.map(f), tr.mapping.map(t))
    } catch { /* leave it */ }
  }
  // drop table rows that are entirely empty after rejection of an inserted row
  if (tr.doc.childCount === 0) tr.insert(0, schema.nodes.paragraph.create())
  return tr.doc
}

export { Slice }
