import { Extension, type AnyExtension } from '@tiptap/core'
import { ReactNodeViewRenderer } from '@tiptap/react'
import Collaboration from '@tiptap/extension-collaboration'
import CollaborationCaret from '@tiptap/extension-collaboration-caret'
import Placeholder from '@tiptap/extension-placeholder'
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { ReplaceStep } from '@tiptap/pm/transform'
import { Fragment, type Node as PMNode } from '@tiptap/pm/model'
import type * as Y from 'yjs'
import type { HocuspocusProvider } from '@hocuspocus/provider'
import { baseExtensions, tabField, Pending, Chart, Diagram } from '../../../shared/schema.ts'
import { PendingView, ChartView, DiagramView } from './NodeViews.tsx'
import { docCtx } from './context.ts'

// ---------------------------------------------------------------------------
// Highlight blocks the agent just touched

export const agentFlashKey = new PluginKey<DecorationSet>('agentFlash')
const AgentFlash = Extension.create({
  name: 'agentFlash',
  addProseMirrorPlugins() {
    return [new Plugin({
      key: agentFlashKey,
      state: {
        init: () => ({ ids: [] as string[] }),
        apply(tr, value) {
          const ids = tr.getMeta(agentFlashKey)
          return ids ? { ids } : value
        },
      },
      props: {
        decorations(state) {
          const { ids } = agentFlashKey.getState(state) as unknown as { ids: string[] }
          if (!ids?.length) return null
          const set = new Set(ids)
          const decos: Decoration[] = []
          state.doc.descendants((n, pos) => {
            if (n.attrs?.bid && set.has(n.attrs.bid)) { decos.push(Decoration.node(pos, pos + n.nodeSize, { class: 'agent-flash' })); return false }
          })
          return DecorationSet.create(state.doc, decos)
        },
      },
    })]
  },
})

// ---------------------------------------------------------------------------
// Suggesting mode for the person's own typing: inserts are marked, deletes are kept and struck.

const suggestKey = new PluginKey('suggestMode')
let burst = { sid: '', pos: -1, at: 0 }
const newSid = () => 's' + Math.random().toString(36).slice(2, 8)

function stripInsertions(frag: Fragment): PMNode[] {
  const out: PMNode[] = []
  frag.forEach(n => {
    if (n.isText && n.marks.some(m => m.type.name === 'insertion')) return
    out.push(n)
  })
  return out
}

const SuggestMode = Extension.create({
  name: 'suggestMode',
  addProseMirrorPlugins() {
    return [new Plugin({
      key: suggestKey,
      appendTransaction(trs: readonly Transaction[], oldState: EditorState, newState: EditorState) {
        if (!docCtx.suggesting) return null
        const tr0 = trs.find(t => t.docChanged)
        if (!tr0 || trs.length !== 1 || tr0.getMeta('y-sync$') || tr0.getMeta(suggestKey) || tr0.getMeta('blockIds')) return null
        if (tr0.steps.length !== 1 || !(tr0.steps[0] instanceof ReplaceStep)) return null
        const step = tr0.steps[0] as ReplaceStep & { from: number; to: number; slice: any }
        const { from, to, slice } = step
        const $from = oldState.doc.resolve(from), $to = oldState.doc.resolve(to)
        // only inline edits inside one textblock are tracked; structural edits pass through
        if (!$from.parent.isTextblock || $from.parent !== $to.parent) return null
        if (slice.openStart !== slice.openEnd || (slice.content.size && !slice.content.firstChild?.isInline)) return null
        const schema = newState.schema
        const author = 'user'
        const now = Date.now()
        const sid = (Math.abs(from - burst.pos) <= 2 || Math.abs(to - burst.pos) <= 2) && now - burst.at < 4000 ? burst.sid : newSid()
        const tr = newState.tr
        const insSize = slice.content.size
        if (insSize) tr.addMark(from, from + insSize, schema.marks.insertion.create({ sid, author }))
        let kept = 0
        if (to > from) {
          const deleted = stripInsertions(oldState.doc.slice(from, to).content)
          if (deleted.length) {
            const del = schema.marks.deletion.create({ sid, author })
            const nodes = deleted.map(n => (n.isText ? n.mark(del.addToSet(n.marks.filter(m => m.type.name !== 'deletion'))) : n))
            const frag = Fragment.from(nodes)
            tr.insert(from, frag)
            kept = frag.size
          }
        }
        // place the cursor sensibly
        const old = oldState.selection
        let cursor: number
        if (old.empty && old.from === to && !insSize) cursor = from               // backspace
        else if (old.empty && old.from === from && !insSize) cursor = from + kept // forward delete
        else cursor = from + kept + insSize                                       // typing / replacing a selection
        tr.setSelection(TextSelection.create(tr.doc, Math.min(cursor, tr.doc.content.size)))
        tr.setMeta(suggestKey, true)
        burst = { sid, pos: cursor, at: now }
        return tr
      },
    })]
  },
})

// ---------------------------------------------------------------------------

export function clientExtensions(opts: { ydoc: Y.Doc; provider: HocuspocusProvider; tab: string; user: { name: string; color: string }; placeholder: string }): AnyExtension[] {
  const replaced: Record<string, AnyExtension> = {
    pending: Pending.extend({ addNodeView() { return ReactNodeViewRenderer(PendingView) } }),
    chart: Chart.extend({ addNodeView() { return ReactNodeViewRenderer(ChartView) } }),
    diagram: Diagram.extend({ addNodeView() { return ReactNodeViewRenderer(DiagramView) } }),
  }
  return [
    ...baseExtensions().map(e => replaced[e.name] ?? e),
    Collaboration.configure({ document: opts.ydoc, field: tabField(opts.tab) }),
    CollaborationCaret.configure({ provider: opts.provider, user: opts.user }),
    Placeholder.configure({ placeholder: opts.placeholder }),
    AgentFlash,
    SuggestMode,
  ]
}
