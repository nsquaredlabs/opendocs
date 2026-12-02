// Agent tools: JSON schemas for the model + executors against the live Y.Doc.
import * as Y from 'yjs'
import { compile as compileVegaLite } from 'vega-lite'
import {
  applyOps, outline, readBlocks, search, OpError, addCommentMark, removeCommentMark,
  commentAnchors, listSuggestions, resolveSuggestion, findBlock, type Op,
} from '../engine.ts'
import {
  getTabs, getTabDoc, writeTabDoc, addTab, threads, putThread, newThreadId, newMsgId,
} from '../docstore.ts'
import { Y_KEYS, type Thread, tabField } from '../../shared/schema.ts'
import { hashStr } from '../../shared/hash.ts'
import { webSearch, fetchUrl, webSearchEnabled } from './web.ts'

export interface ToolCtx {
  docId: string
  doc: Y.Doc
  origin: object
  suggesting: boolean
  activeTab: string
  attachments: { name: string; text: string }[]
  signal: AbortSignal
  onTouched(ids: string[], tab: string): void
  onActivity(text: string): void
}

const targetSchema = {
  description: 'What to change: {"find": "exact words", "nth"?: n, "within"?: blockId} | {"ids": ["b…", …]} | {"cell": {"table": id, "row": r, "col": c}}',
  type: 'object',
  properties: {
    find: { type: 'string' }, nth: { type: 'integer' }, within: { type: 'string' },
    ids: { type: 'array', items: { type: 'string' } },
    cell: { type: 'object', properties: { table: { type: 'string' }, row: { type: 'integer' }, col: { type: 'integer' } } },
  },
}
const atSchema = {
  description: '{"after": id} | {"before": id} | {"end_of_section": headingId} | {"start": true} | {"end": true}',
  type: 'object',
  properties: {
    after: { type: 'string' }, before: { type: 'string' }, end_of_section: { type: 'string' },
    start: { type: 'boolean' }, end: { type: 'boolean' },
  },
}

export function toolDefs() {
  const defs: any[] = [
    {
      name: 'read',
      description: 'Read a tab. mode "outline": one line per block with id and hash (h). "section": a heading id\'s whole section as markdown. "blocks": given ids as markdown. "full": the whole tab as markdown (avoid on long docs).',
      parameters: {
        type: 'object',
        properties: {
          tab: { type: 'string', description: 'Tab id; defaults to the tab the person is viewing' },
          mode: { type: 'string', enum: ['outline', 'section', 'blocks', 'full'] },
          ids: { type: 'array', items: { type: 'string' } },
          section: { type: 'string', description: 'Heading block id for mode "section"' },
        },
        required: ['mode'],
      },
    },
    {
      name: 'search',
      description: 'Find text across all tabs (case-insensitive). Returns block ids with context.',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    },
    {
      name: 'edit',
      description: 'Apply one or more edit ops to a tab, atomically. Returns what was written (ids + hashes), so no re-read is needed.',
      parameters: {
        type: 'object',
        properties: {
          tab: { type: 'string' },
          activity: { type: 'string', description: 'Few words shown to the person, e.g. "Filling Risks"' },
          mode: { type: 'string', enum: ['edit', 'suggest'], description: 'suggest = tracked changes for the person to accept. Defaults to the person\'s current mode.' },
          ops: {
            type: 'array',
            items: {
              type: 'object',
              description: [
                'One of:',
                '{"op":"replace","target":T,"content":md,"if_hash"?:{id:h},"as"?:"text"|"markdown"}',
                '{"op":"insert","at":A,"content":md} or {"op":"insert","at":A,"pending":["Section: what will land here", …]}',
                '{"op":"delete","target":T,"if_hash"?:{id:h}}',
                '{"op":"move","ids":[…],"at":A}',
                '{"op":"set_checked","id":taskItemId,"checked":bool}',
                '{"op":"insert_row","table":id,"at_row"?:index(-1=end),"cells":[md,…]}',
                '{"op":"delete_row","table":id,"row":index}',
                '{"op":"set_chart","id":chartId,"spec":vegaLiteObject}',
                '{"op":"set_diagram","id":diagramId,"source":text,"kind"?:"mermaid"|"svg"}',
              ].join('\n'),
              properties: {
                op: { type: 'string', enum: ['replace', 'insert', 'delete', 'move', 'set_checked', 'insert_row', 'delete_row', 'set_chart', 'set_diagram'] },
                target: targetSchema,
                at: atSchema,
                content: { type: 'string' },
                pending: { type: 'array', items: { type: 'string' } },
                as: { type: 'string', enum: ['text', 'markdown'] },
                if_hash: { type: 'object', description: 'Map of block id → its h value, e.g. {"b4k2x9": "1a2b3c"}' },
                force: { type: 'boolean', description: 'Overwrite without a guard. Only when the person told you to overwrite.' },
                ids: { type: 'array', items: { type: 'string' } },
                id: { type: 'string' }, checked: { type: 'boolean' },
                table: { type: 'string' }, at_row: { type: 'integer' }, row: { type: 'integer' },
                cells: { type: 'array', items: { type: 'string' } },
                spec: { type: 'object' }, source: { type: 'string' }, kind: { type: 'string', enum: ['mermaid', 'svg'] },
              },
              required: ['op'],
            },
          },
        },
        required: ['ops'],
      },
    },
    {
      name: 'tabs',
      description: 'Manage tabs. action "create" (name, optional markdown content), "rename" (tab, name), "delete" (tab), "reorder" (order: [tab ids]).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['create', 'rename', 'delete', 'reorder'] },
          tab: { type: 'string' }, name: { type: 'string' }, content: { type: 'string' },
          order: { type: 'array', items: { type: 'string' } },
        },
        required: ['action'],
      },
    },
    {
      name: 'comments',
      description: 'Comment threads. "list" (tab?, include_resolved?), "add" (tab, anchor: exact 3–8 words from the doc, nth?, within?, body), "reply" (thread, body), "resolve" (thread).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'add', 'reply', 'resolve'] },
          tab: { type: 'string' }, thread: { type: 'string' }, body: { type: 'string' },
          anchor: { type: 'string' }, nth: { type: 'integer' }, within: { type: 'string' },
          include_resolved: { type: 'boolean' },
        },
        required: ['action'],
      },
    },
    {
      name: 'suggestions',
      description: 'Tracked changes. "list" (tab?), "accept" / "reject" (tab, id or "*" for all). Accept or reject only when the person asks.',
      parameters: {
        type: 'object',
        properties: { action: { type: 'string', enum: ['list', 'accept', 'reject'] }, tab: { type: 'string' }, id: { type: 'string' } },
        required: ['action'],
      },
    },
    {
      name: 'check_render',
      description: 'Check how charts/diagrams rendered on the person\'s screen (errors, size). Call after writing or changing one.',
      parameters: { type: 'object', properties: { tab: { type: 'string' }, ids: { type: 'array', items: { type: 'string' } } }, required: ['ids'] },
    },
    {
      name: 'set_title',
      description: 'Rename the document (only when asked, or when it is still "Untitled" and you just wrote its content).',
      parameters: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
    },
    {
      name: 'read_attachment',
      description: 'Read a file the person attached to the chat, as text.',
      parameters: { type: 'object', properties: { name: { type: 'string' }, offset: { type: 'integer' } }, required: ['name'] },
    },
    {
      name: 'fetch_url',
      description: 'Fetch a web page and return its readable text (and links).',
      parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    },
  ]
  if (webSearchEnabled()) defs.push({
    name: 'web_search',
    description: 'Search the web. Returns titles, URLs and snippets; fetch_url the pages you rely on.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  })
  return defs.map(d => ({ type: 'function' as const, function: d }))
}

// ---------------------------------------------------------------------------

function tabOf(ctx: ToolCtx, tab?: string) {
  const id = tab || ctx.activeTab
  const all = getTabs(ctx.doc)
  if (!all.some(t => t.id === id)) throw new OpError('not_found', `No tab "${id}". Tabs: ${all.map(t => `${t.name} (${t.id})`).join(', ')}`)
  return id
}

export function overview(ctx: Pick<ToolCtx, 'doc' | 'activeTab'>) {
  const title = ctx.doc.getMap(Y_KEYS.meta).get('title') ?? 'Untitled'
  const tabs = getTabs(ctx.doc).map(t => {
    let n = 0; getTabDoc(ctx.doc, t.id).forEach(() => n++)
    return `${t.name} (${t.id}, ${n} blocks)${t.id === ctx.activeTab ? ' ← viewing' : ''}`
  })
  const open = [...threads(ctx.doc).values()].filter(t => !t.resolved)
  return { title, tabs, openThreads: open.length }
}

function threadView(t: Thread, anchors: Map<string, { block: string; quote: string }>) {
  const a = anchors.get(t.id)
  const head = `thread ${t.id} on "${t.quote}"${a ? ` in ${a.block}` : t.orphaned ? ' (anchor text deleted)' : ''}${t.resolved ? ' [resolved]' : ''}`
  const msgs = t.messages.map(m => `  ${m.author === 'agent' ? 'You' : 'User'}${m.toClaude ? ' (asking you)' : ''}: ${m.body}`)
  return [head, ...msgs].join('\n')
}

export async function runTool(name: string, args: any, ctx: ToolCtx): Promise<string> {
  try {
    switch (name) {
      case 'read': {
        const tab = tabOf(ctx, args.tab)
        const pm = getTabDoc(ctx.doc, tab)
        if (args.mode === 'outline') return `tab ${tab}\n${outline(pm)}`
        if (args.mode === 'section') return readBlocks(pm, { section: args.section })
        if (args.mode === 'blocks') return readBlocks(pm, { ids: args.ids })
        const full = readBlocks(pm)
        return full.length > 60000 ? full.slice(0, 60000) + '\n…(truncated: read sections instead)' : full
      }
      case 'search': {
        return getTabs(ctx.doc).map(t => `tab ${t.name} (${t.id}):\n${search(getTabDoc(ctx.doc, t.id), args.text)}`).join('\n\n')
      }
      case 'edit': {
        const tab = tabOf(ctx, args.tab)
        if (!Array.isArray(args.ops) || !args.ops.length) throw new OpError('bad_op', 'ops must be a non-empty array')
        if (args.activity) ctx.onActivity(args.activity)
        const suggest = args.mode ? args.mode === 'suggest' : ctx.suggesting
        const res = applyOps(getTabDoc(ctx.doc, tab), args.ops as Op[], { suggest, author: 'agent' })
        writeTabDoc(ctx.doc, tab, res.doc, ctx.origin)
        ctx.onTouched(res.touched, tab)
        const charts = res.touched.filter(id => { const l = findBlock(res.doc, id); return l && ['chart', 'diagram'].includes(l.node.type.name) })
        return [
          `ok${suggest ? ' (as suggestions)' : ''}`,
          ...res.written,
          ...res.notes.map(n => 'note: ' + n),
          charts.length ? `Next: check_render ${JSON.stringify(charts)}` : '',
        ].filter(Boolean).join('\n')
      }
      case 'tabs': {
        const tabs = ctx.doc.getMap<{ name: string; order: number }>(Y_KEYS.tabs)
        if (args.action === 'create') {
          const id = addTab(ctx.doc, args.name || 'Untitled tab', args.content || '', ctx.origin)
          return `created tab ${id}\n${outline(getTabDoc(ctx.doc, id))}`
        }
        const tab = tabOf(ctx, args.tab)
        if (args.action === 'rename') { ctx.doc.transact(() => tabs.set(tab, { ...tabs.get(tab)!, name: args.name }), ctx.origin); return 'ok' }
        if (args.action === 'delete') {
          if (tabs.size <= 1) throw new OpError('bad_op', 'cannot delete the only tab')
          ctx.doc.transact(() => { tabs.delete(tab); ctx.doc.getXmlFragment(tabField(tab)).delete(0, ctx.doc.getXmlFragment(tabField(tab)).length) }, ctx.origin)
          return 'deleted'
        }
        if (args.action === 'reorder') {
          ctx.doc.transact(() => (args.order as string[]).forEach((id, i) => { const t = tabs.get(id); if (t) tabs.set(id, { ...t, order: i }) }), ctx.origin)
          return 'ok'
        }
        throw new OpError('bad_op', 'unknown action')
      }
      case 'comments': {
        const all = threads(ctx.doc)
        if (args.action === 'list') {
          const tabIds = args.tab ? [tabOf(ctx, args.tab)] : getTabs(ctx.doc).map(t => t.id)
          const out: string[] = []
          for (const tab of tabIds) {
            const anchors = commentAnchors(getTabDoc(ctx.doc, tab))
            const ts = [...all.values()].filter(t => t.tab === tab && (args.include_resolved || !t.resolved))
            if (ts.length) out.push(`tab ${tab}:\n` + ts.map(t => threadView(t, anchors)).join('\n'))
          }
          return out.join('\n\n') || 'no open threads'
        }
        if (args.action === 'add') {
          const tab = tabOf(ctx, args.tab)
          if (!args.anchor || !args.body) throw new OpError('bad_op', 'add needs anchor and body')
          const id = newThreadId()
          const { doc: pm, quote, block } = addCommentMark(getTabDoc(ctx.doc, tab), id, { find: args.anchor, nth: args.nth, within: args.within })
          ctx.doc.transact(() => {
            writeTabDoc(ctx.doc, tab, pm, ctx.origin)
            putThread(ctx.doc, { id, tab, quote, resolved: false, createdAt: Date.now(), messages: [{ id: newMsgId(), author: 'agent', body: args.body, at: Date.now() }] })
          }, ctx.origin)
          ctx.onTouched([block], tab)
          return `added thread ${id} on "${quote}"`
        }
        const t = all.get(args.thread)
        if (!t) throw new OpError('not_found', `No thread ${args.thread}`)
        if (args.action === 'reply') {
          if (!args.body) throw new OpError('bad_op', 'reply needs body')
          putThread(ctx.doc, { ...t, messages: [...t.messages, { id: newMsgId(), author: 'agent', body: args.body, at: Date.now() }] }, ctx.origin)
          return 'replied'
        }
        if (args.action === 'resolve') {
          putThread(ctx.doc, { ...t, resolved: true }, ctx.origin)
          return 'resolved'
        }
        throw new OpError('bad_op', 'unknown action')
      }
      case 'suggestions': {
        const tab = tabOf(ctx, args.tab)
        const pm = getTabDoc(ctx.doc, tab)
        if (args.action === 'list') {
          const s = listSuggestions(pm)
          return s.length ? s.map(x => `${x.sid} by ${x.author} in ${x.block}: ${x.del ? `delete "${x.del}"` : ''}${x.del && x.ins ? ' → ' : ''}${x.ins ? `insert "${x.ins}"` : ''}`).join('\n') : 'no suggestions'
        }
        if (!args.id) throw new OpError('bad_op', 'id required ("*" for all)')
        writeTabDoc(ctx.doc, tab, resolveSuggestion(pm, args.id, args.action === 'accept'), ctx.origin)
        return 'ok'
      }
      case 'check_render': {
        const tab = tabOf(ctx, args.tab)
        return await checkRender(ctx, tab, args.ids ?? [])
      }
      case 'set_title': {
        ctx.doc.transact(() => ctx.doc.getMap(Y_KEYS.meta).set('title', String(args.title).slice(0, 200)), ctx.origin)
        return 'ok'
      }
      case 'read_attachment': {
        const a = ctx.attachments.find(x => x.name === args.name)
        if (!a) return `No attachment "${args.name}". Attached: ${ctx.attachments.map(x => x.name).join(', ') || 'none'}`
        const off = args.offset ?? 0
        const chunk = a.text.slice(off, off + 40000)
        return chunk + (a.text.length > off + 40000 ? `\n…(more: offset ${off + 40000} of ${a.text.length})` : '')
      }
      case 'fetch_url': return await fetchUrl(args.url, ctx.signal)
      case 'web_search': return await webSearch(args.query, ctx.signal)
      default: return `Unknown tool ${name}`
    }
  } catch (e: any) {
    if (e instanceof OpError) {
      return `refused: ${e.code}: ${e.message}${e.detail ? `\n${typeof e.detail === 'string' ? e.detail : JSON.stringify(e.detail)}` : ''}\nNothing was changed.`
    }
    return `error: ${e?.message ?? e}`
  }
}

/** Wait for a viewer to report how charts/diagrams rendered; fall back to server-side validation. */
async function checkRender(ctx: ToolCtx, tab: string, ids: string[]): Promise<string> {
  const pm = getTabDoc(ctx.doc, tab)
  const render = ctx.doc.getMap<{ ok: boolean; error?: string; at: number; width?: number; height?: number; hash?: string }>(Y_KEYS.render)
  const started = Date.now()
  const lines: string[] = []
  for (const id of ids) {
    const loc = findBlock(pm, id)
    if (!loc) { lines.push(`${id}: not found`); continue }
    const node = loc.node
    const key = node.type.name === 'chart' ? node.attrs.spec : node.attrs.source
    const h = hashStr(key)
    // wait up to 6s for a viewer to draw this exact version
    while (Date.now() - started < 6000) {
      const r = render.get(id)
      if (r && r.hash === h) break
      await new Promise(r => setTimeout(r, 250))
    }
    const r = render.get(id)
    if (r && r.hash === h) {
      lines.push(`${id}: ${r.ok ? `rendered ok on screen (${r.width}×${r.height}px)` : `FAILED to render: ${r.error}`}`)
      continue
    }
    // no viewer: validate what we can on the server
    if (node.type.name === 'chart') {
      try { compileVegaLite(JSON.parse(node.attrs.spec)); lines.push(`${id}: no viewer open; spec compiles`) } catch (e: any) { lines.push(`${id}: spec error: ${e.message}`) }
    } else if (node.attrs.kind === 'svg') {
      lines.push(`${id}: no viewer open; ${/^\s*<svg[\s>]/.test(node.attrs.source) && /<\/svg>\s*$/.test(node.attrs.source) ? 'svg looks well-formed' : 'svg must start with <svg and end with </svg>'}`)
    } else lines.push(`${id}: no viewer open to draw it; check Mermaid syntax carefully`)
  }
  return lines.join('\n')
}

export { removeCommentMark }
