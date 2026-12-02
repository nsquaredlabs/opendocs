// Markdown <-> ProseMirror conversion for the agent, import and export.
import MarkdownIt from 'markdown-it'
import { generateJSON } from '@tiptap/html'
import type { Node as PMNode, Schema, Mark } from '@tiptap/pm/model'
import { baseExtensions } from './schema.ts'

const extensions = baseExtensions()

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function buildMd() {
  const md = new MarkdownIt({ html: true, linkify: true, breaks: false })
  md.enable(['table', 'strikethrough'])

  // Fenced special blocks: charts, diagrams.
  const defaultFence = md.renderer.rules.fence!
  md.renderer.rules.fence = (tokens, idx, opts, env, self) => {
    const t = tokens[idx]
    const lang = t.info.trim().split(/\s+/)[0].toLowerCase()
    const body = t.content.replace(/\n$/, '')
    if (lang === 'chart' || lang === 'vega-lite' || lang === 'vegalite') {
      return `<figure data-type="chart" data-spec="${esc(body)}"></figure>\n`
    }
    if (lang === 'mermaid') return `<figure data-type="diagram" data-kind="mermaid" data-source="${esc(body)}"></figure>\n`
    if (lang === 'svg') return `<figure data-type="diagram" data-kind="svg" data-source="${esc(body)}"></figure>\n`
    return defaultFence(tokens, idx, opts, env, self)
  }

  // Task lists: "- [ ] item" / "- [x] item". A list becomes a task list only when every item is a task.
  md.core.ruler.after('inline', 'tasklists', state => {
    const toks = state.tokens
    for (let i = 0; i < toks.length; i++) {
      if (toks[i].type !== 'bullet_list_open') continue
      const level = toks[i].level
      const items: { li: any; inline: any }[] = []
      let allTasks = true
      for (let j = i + 1; j < toks.length; j++) {
        const t = toks[j]
        if (t.type === 'bullet_list_close' && t.level === level) break
        if (t.type === 'list_item_open' && t.level === level + 1) {
          const inline = toks[j + 2]
          const ok = toks[j + 1]?.type === 'paragraph_open' && inline?.type === 'inline' && /^\[( |x|X)\]\s+/.test(inline.content)
          if (!ok) allTasks = false
          items.push({ li: t, inline })
        }
      }
      if (!allTasks || !items.length) continue
      toks[i].attrSet('data-type', 'taskList')
      for (const { li, inline } of items) {
        const m = /^\[( |x|X)\]\s+/.exec(inline.content)!
        li.attrSet('data-type', 'taskItem')
        li.attrSet('data-checked', m[1] === ' ' ? 'false' : 'true')
        const first = inline.children?.[0]
        if (first && first.type === 'text') first.content = first.content.replace(/^\[( |x|X)\]\s+/, '')
        inline.content = inline.content.slice(m[0].length)
      }
    }
  })
  return md
}
const md = buildMd()

export function markdownToHtml(markdown: string): string {
  return md.render(markdown)
}

/** Markdown -> ProseMirror JSON doc (top-level content array under `doc`). */
export function markdownToJSON(markdown: string): { type: 'doc'; content: any[] } {
  return generateJSON(markdownToHtml(markdown), extensions) as any
}

export function markdownToNodes(schema: Schema, markdown: string): PMNode[] {
  const json = markdownToJSON(markdown)
  const doc = schema.nodeFromJSON(json)
  const out: PMNode[] = []
  doc.forEach(n => out.push(n))
  return out
}

/** Inline markdown -> inline nodes (for find/replace inside a paragraph). */
export function inlineMarkdownToNodes(schema: Schema, markdown: string): PMNode[] {
  const html = md.renderInline(markdown)
  const json = generateJSON(`<p>${html}</p>`, extensions) as any
  const doc = schema.nodeFromJSON(json)
  const out: PMNode[] = []
  doc.firstChild?.forEach(n => out.push(n))
  return out
}

// ---------------------------------------------------------------------------
// ProseMirror -> Markdown

export interface SerializeOptions {
  /** Show suggestions as {++ins++} / {--del--} and comment anchors as ⟦text⟧^tid (agent views). */
  annotate?: boolean
  /** Drop pending placeholders (export). */
  dropPending?: boolean
  /** Apply suggestions as if accepted (export). */
  acceptSuggestions?: boolean
}

function escapeText(s: string) {
  return s
    .replace(/([\\`*])/g, '\\$1')
    .replace(/(^|[^\w])_/g, '$1\\_')
    .replace(/</g, '&lt;')
    .replace(/\[([^\]]*)\](?=[(:[])/g, '\\[$1\\]')
    .replace(/^(\s*)([#>+-]|\d+\.)(\s)/, '$1\\$2$3')
}

export function inlineToMarkdown(node: PMNode, opts: SerializeOptions = {}): string {
  let out = ''
  const children: { text: string; marks: readonly Mark[]; node: PMNode }[] = []
  node.forEach(child => {
    if (opts.acceptSuggestions && child.marks.some(m => m.type.name === 'deletion')) return
    children.push({ text: child.text ?? '', marks: child.marks, node: child })
  })
  for (const c of children) {
    let s: string
    if (c.node.type.name === 'hardBreak') s = '  \n'
    else if (c.node.type.name === 'image') s = `![${c.node.attrs.alt ?? ''}](${c.node.attrs.src})`
    else if (c.node.isText) s = c.marks.some(m => m.type.name === 'code') ? c.text : escapeText(c.text)
    else s = c.node.textContent
    let open = '', close = ''
    const names = c.marks.map(m => m.type.name)
    if (names.includes('code')) { open += '`'; close = '`' + close }
    if (names.includes('bold')) { open = '**' + open; close += '**' }
    if (names.includes('italic')) { open = '*' + open; close += '*' }
    if (names.includes('strike')) { open = '~~' + open; close += '~~' }
    if (names.includes('highlight')) { open = '<mark>' + open; close += '</mark>' }
    if (names.includes('underline')) { open = '<u>' + open; close += '</u>' }
    const link = c.marks.find(m => m.type.name === 'link')
    if (link) { open = '[' + open; close += `](${link.attrs.href})` }
    s = open + s + close
    if (opts.annotate) {
      const ins = c.marks.find(m => m.type.name === 'insertion')
      const del = c.marks.find(m => m.type.name === 'deletion')
      if (ins) s = `{++${s}++}`
      if (del) s = `{--${s}--}`
      for (const cm of c.marks.filter(m => m.type.name === 'comment')) s = `⟦${s}⟧^${cm.attrs.tid}`
    }
    out += s
  }
  // Merge adjacent identical wrappers produced per-text-node (e.g. "**a****b**").
  return out.replace(/\*\*\*\*/g, '').replace(/~~~~/g, '')
}

function cellToMarkdown(cell: PMNode, opts: SerializeOptions) {
  const parts: string[] = []
  cell.forEach(b => parts.push(b.isTextblock ? inlineToMarkdown(b, opts) : b.textContent))
  return parts.join('<br>').replace(/\|/g, '\\|').replace(/\n/g, ' ') || ' '
}

export function tableToMarkdown(table: PMNode, opts: SerializeOptions = {}): string {
  const rows: string[][] = []
  table.forEach(row => {
    const cells: string[] = []
    row.forEach(cell => cells.push(cellToMarkdown(cell, opts)))
    rows.push(cells)
  })
  if (!rows.length) return ''
  const width = Math.max(...rows.map(r => r.length))
  const line = (r: string[]) => '| ' + Array.from({ length: width }, (_, i) => r[i] ?? ' ').join(' | ') + ' |'
  return [line(rows[0]), '| ' + Array(width).fill('---').join(' | ') + ' |', ...rows.slice(1).map(line)].join('\n')
}

function indent(s: string, pad: string) {
  return s.split('\n').map((l, i) => (i === 0 || l === '' ? l : pad + l)).join('\n')
}

export function blockToMarkdown(node: PMNode, opts: SerializeOptions = {}, orderedIndex = 1): string {
  switch (node.type.name) {
    case 'paragraph': return inlineToMarkdown(node, opts)
    case 'heading': return '#'.repeat(node.attrs.level) + ' ' + inlineToMarkdown(node, opts)
    case 'blockquote': {
      const inner: string[] = []
      node.forEach(c => inner.push(blockToMarkdown(c, opts)))
      return inner.join('\n\n').split('\n').map(l => '> ' + l).join('\n')
    }
    case 'codeBlock': return '```' + (node.attrs.language ?? '') + '\n' + node.textContent.replace(/\n$/, '') + '\n```'
    case 'horizontalRule': return '---'
    case 'image': return `![${node.attrs.alt ?? ''}](${node.attrs.src})`
    case 'table': return tableToMarkdown(node, opts)
    case 'chart': return '```chart\n' + prettyJSON(node.attrs.spec) + '\n```'
    case 'diagram': return '```' + (node.attrs.kind === 'svg' ? 'svg' : 'mermaid') + '\n' + node.attrs.source + '\n```'
    case 'pending': return opts.dropPending ? '' : `<!-- pending: ${node.attrs.intent} -->`
    case 'bulletList': case 'orderedList': case 'taskList': {
      const items: string[] = []
      let n = node.attrs.start ?? 1
      node.forEach(item => {
        const marker = node.type.name === 'orderedList' ? `${n++}. ` : node.type.name === 'taskList'
          ? `- [${item.attrs.checked ? 'x' : ' '}] ` : '- '
        items.push(marker + indent(itemBody(item, opts), ' '.repeat(node.type.name === 'orderedList' ? 3 : 2)))
      })
      return items.join('\n')
    }
    default: return node.textContent
  }
}

function itemBody(item: PMNode, opts: SerializeOptions) {
  const parts: string[] = []
  item.forEach(c => parts.push(blockToMarkdown(c, opts)))
  return parts.join('\n')
}

function prettyJSON(s: string) {
  try { return JSON.stringify(JSON.parse(s)) } catch { return s }
}

export function docToMarkdown(doc: PMNode, opts: SerializeOptions = {}): string {
  const out: string[] = []
  doc.forEach(n => {
    const s = blockToMarkdown(n, opts)
    if (s !== '') out.push(s)
  })
  return out.join('\n\n') + '\n'
}
