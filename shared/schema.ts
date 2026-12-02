// Shared document schema. Used headless on the server (agent edits, markdown
// conversion, export) and in the browser (with node views added on top).
import { Extension, Mark, Node, mergeAttributes, type AnyExtension } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { TableKit } from '@tiptap/extension-table'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import Image from '@tiptap/extension-image'
import Highlight from '@tiptap/extension-highlight'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import type { Node as PMNode } from '@tiptap/pm/model'

/** Block types that carry a stable id (`bid`). The agent addresses blocks by it. */
export const ID_TYPES = [
  'paragraph', 'heading', 'bulletList', 'orderedList', 'taskList', 'listItem', 'taskItem',
  'blockquote', 'codeBlock', 'horizontalRule', 'table', 'image', 'chart', 'diagram', 'pending',
]

const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789'
export function newBlockId(): string {
  let s = 'b'
  for (let i = 0; i < 6; i++) s += ALPHABET[Math.floor(Math.random() * ALPHABET.length)]
  return s
}

/** Adds `bid` to every id-carrying block and keeps ids present and unique. */
export const BlockIds = Extension.create({
  name: 'blockIds',
  addGlobalAttributes() {
    return [{
      types: ID_TYPES,
      attributes: {
        bid: {
          default: null,
          keepOnSplit: false,
          parseHTML: (el: HTMLElement) => el.getAttribute('data-bid'),
          renderHTML: (attrs: Record<string, unknown>) => (attrs.bid ? { 'data-bid': attrs.bid } : {}),
        },
      },
    }]
  },
  addProseMirrorPlugins() {
    return [new Plugin({
      key: new PluginKey('blockIds'),
      appendTransaction: (trs, _old, state) => {
        if (!trs.some(t => t.docChanged)) return null
        // Never fight the collaboration sync: only fix ids on local edits.
        if (trs.some(t => t.getMeta('y-sync$'))) return null
        const seen = new Set<string>()
        const tr = state.tr
        let changed = false
        state.doc.descendants((node, pos) => {
          if (!ID_TYPES.includes(node.type.name)) return
          const bid = node.attrs.bid as string | null
          if (!bid || seen.has(bid)) {
            tr.setNodeAttribute(pos, 'bid', newBlockId())
            changed = true
          } else seen.add(bid)
        })
        if (!changed) return null
        tr.setMeta('addToHistory', false)
        return tr
      },
    })]
  },
})

/** Ensures ids on a ProseMirror doc (server-side, outside a view). Returns ids assigned. */
export function ensureIds(doc: PMNode, tr: { setNodeAttribute(pos: number, k: string, v: unknown): unknown }) {
  const seen = new Set<string>()
  doc.descendants((node, pos) => {
    if (!ID_TYPES.includes(node.type.name)) return
    const bid = node.attrs.bid as string | null
    if (!bid || seen.has(bid)) tr.setNodeAttribute(pos, 'bid', newBlockId())
    else seen.add(bid)
  })
}

/** A placeholder the agent plants where content will land; replaced when filled. */
export const Pending = Node.create({
  name: 'pending',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: false,
  addAttributes() {
    return { intent: { default: '', parseHTML: el => el.getAttribute('data-intent') ?? '' } }
  },
  parseHTML() { return [{ tag: 'div[data-type="pending"]' }] },
  renderHTML({ HTMLAttributes, node }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-type': 'pending', 'data-intent': node.attrs.intent }), node.attrs.intent]
  },
})

/** A chart drawn from a Vega-Lite spec (JSON string). */
export const Chart = Node.create({
  name: 'chart',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: true,
  addAttributes() {
    return { spec: { default: '{}', parseHTML: el => el.getAttribute('data-spec') ?? '{}' } }
  },
  parseHTML() { return [{ tag: 'figure[data-type="chart"]', priority: 60 }] },
  renderHTML({ HTMLAttributes, node }) {
    return ['figure', mergeAttributes(HTMLAttributes, { 'data-type': 'chart', 'data-spec': node.attrs.spec })]
  },
})

/** A diagram: Mermaid source or a hand-written SVG. */
export const Diagram = Node.create({
  name: 'diagram',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: true,
  addAttributes() {
    return {
      kind: { default: 'mermaid', parseHTML: el => el.getAttribute('data-kind') ?? 'mermaid' },
      source: { default: '', parseHTML: el => el.getAttribute('data-source') ?? '' },
    }
  },
  parseHTML() { return [{ tag: 'figure[data-type="diagram"]', priority: 60 }] },
  renderHTML({ HTMLAttributes, node }) {
    return ['figure', mergeAttributes(HTMLAttributes, {
      'data-type': 'diagram', 'data-kind': node.attrs.kind, 'data-source': node.attrs.source,
    })]
  },
})

/** Comment anchor. Several threads may overlap, so marks don't exclude each other. */
export const CommentMark = Mark.create({
  name: 'comment',
  inclusive: false,
  excludes: '',
  spanning: true,
  addAttributes() {
    return { tid: { default: null, parseHTML: el => el.getAttribute('data-tid') } }
  },
  parseHTML() { return [{ tag: 'span[data-tid]' }] },
  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes, { class: 'comment-anchor', 'data-tid': HTMLAttributes.tid })]
  },
})

function suggestionMark(name: 'insertion' | 'deletion', tag: 'ins' | 'del') {
  return Mark.create({
    name,
    inclusive: false,
    excludes: '',
    addAttributes() {
      return {
        sid: { default: null, parseHTML: el => el.getAttribute('data-sid') },
        author: { default: 'user', parseHTML: el => el.getAttribute('data-author') ?? 'user' },
      }
    },
    parseHTML() { return [{ tag: `${tag}[data-sid]` }] },
    renderHTML({ HTMLAttributes }) {
      return [tag, mergeAttributes(HTMLAttributes, {
        'data-sid': HTMLAttributes.sid, 'data-author': HTMLAttributes.author, class: `suggest-${name}`,
      })]
    },
  })
}
export const Insertion = suggestionMark('insertion', 'ins')
export const Deletion = suggestionMark('deletion', 'del')

/** The schema-defining extensions, without any view-only behaviour. */
export function baseExtensions(): AnyExtension[] {
  return [
    StarterKit.configure({
      undoRedo: false, // collaboration provides history
      link: { openOnClick: false, autolink: true },
    }),
    TableKit.configure({ table: { resizable: false } }),
    TaskList,
    TaskItem.configure({ nested: true }),
    Image,
    Highlight,
    BlockIds,
    Pending,
    Chart,
    Diagram,
    CommentMark,
    Insertion,
    Deletion,
  ]
}

/** Y.Doc layout. */
export const Y_KEYS = {
  meta: 'meta',          // Y.Map: title
  tabs: 'tabs',          // Y.Map<tabId, {name, order, parent?}>
  comments: 'comments',  // Y.Map<threadId, Thread>
  agent: 'agent',        // Y.Map: status, activity, touched, runId
  render: 'render',      // Y.Map<bid, {ok, error?, at}> written by viewers after drawing charts/diagrams
  view: 'view',          // Y.Map<clientKey, {tab, suggesting}> what each viewer is looking at
} as const
export const tabField = (tabId: string) => `tab:${tabId}`

export interface TabInfo { name: string; order: number }
export interface ThreadMessage { id: string; author: 'user' | 'agent'; body: string; at: number; toClaude?: boolean }
export interface Thread {
  id: string
  tab: string
  quote: string
  resolved: boolean
  createdAt: number
  messages: ThreadMessage[]
  orphaned?: boolean
}
