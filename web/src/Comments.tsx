import { useEffect, useState } from 'react'
import type * as Y from 'yjs'
import type { Editor } from '@tiptap/core'
import { api, type Config } from './api.ts'
import { useY } from './yhooks.ts'
import type { Thread } from '../../shared/schema.ts'

export interface Draft { from: number; to: number; quote: string; ask?: boolean }

const newId = (p: string) => p + Math.random().toString(36).slice(2, 10)
const ago = (t: number) => {
  const s = (Date.now() - t) / 1000
  return s < 60 ? 'now' : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : new Date(t).toLocaleDateString()
}

export function Comments(props: {
  id: string; ydoc: Y.Doc; tab: string; editor: Editor | null; config: Config; suggesting: boolean
  draft: Draft | null; setDraft(d: Draft | null): void
  active: string | null; setActive(t: string | null): void
}) {
  const { ydoc, editor, config } = props
  const map = useY(ydoc.getMap<Thread>('comments'))!
  const [showResolved, setShowResolved] = useState(false)
  const all = [...map.values()].filter(t => t.tab === props.tab).sort((a, b) => a.createdAt - b.createdAt)
  const threads = all.filter(t => showResolved || !t.resolved)

  // order threads by where they sit in the doc
  const order = new Map<string, number>()
  editor?.state.doc.descendants((n, pos) => {
    if (n.isText) for (const m of n.marks) if (m.type.name === 'comment' && !order.has(m.attrs.tid)) order.set(m.attrs.tid, pos)
  })
  threads.sort((a, b) => (order.get(a.id) ?? 1e9) - (order.get(b.id) ?? 1e9))

  const post = async (body: string, ask: boolean) => {
    const d = props.draft
    if (!d || !editor || !body.trim()) return
    const tid = newId('c')
    editor.chain().setTextSelection({ from: d.from, to: d.to }).setMark('comment', { tid }).setTextSelection(d.to).run()
    const toAgent = ask || new RegExp(`@${config.name}\\b`, 'i').test(body)
    ydoc.getMap<Thread>('comments').set(tid, {
      id: tid, tab: props.tab, quote: d.quote, resolved: false, createdAt: Date.now(),
      messages: [{ id: newId('m'), author: 'user', body: body.trim(), at: Date.now(), toClaude: toAgent }],
    })
    props.setDraft(null)
    props.setActive(tid)
    if (toAgent) await api.askComment(props.id, tid, props.suggesting)
  }

  return (
    <div className="comments">
      {props.draft && <Composer quote={props.draft.quote} name={config.name} initialAsk={!!props.draft.ask} onCancel={() => props.setDraft(null)} onSend={post} />}
      {threads.length === 0 && !props.draft && <p className="muted small pad">Select text and choose Comment. Mention @{config.name} or use “Ask {config.name}” to have it answer or make the change.</p>}
      {threads.map(t => (
        <ThreadCard key={t.id} t={t} {...props} anchored={order.has(t.id)} />
      ))}
      {all.some(t => t.resolved) && (
        <button className="ghost small pad" onClick={() => setShowResolved(!showResolved)}>{showResolved ? 'Hide' : 'Show'} resolved ({all.filter(t => t.resolved).length})</button>
      )}
    </div>
  )
}

function Composer({ quote, name, initialAsk, onSend, onCancel, placeholder }: { quote?: string; name: string; initialAsk: boolean; onSend(b: string, ask: boolean): void; onCancel?(): void; placeholder?: string }) {
  const [body, setBody] = useState(initialAsk ? '' : '')
  return (
    <div className="composer">
      {quote && <div className="quote">“{quote.slice(0, 140)}”</div>}
      <textarea autoFocus={!!quote} rows={2} placeholder={placeholder ?? (initialAsk ? `What should ${name} do here?` : 'Comment…')} value={body}
        onChange={e => setBody(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { onSend(body, initialAsk); setBody('') } if (e.key === 'Escape') onCancel?.() }} />
      <div className="row">
        {initialAsk
          ? <button className="primary small" disabled={!body.trim()} onClick={() => { onSend(body, true); setBody('') }}>Ask {name}</button>
          : <>
              <button className="primary small" disabled={!body.trim()} onClick={() => { onSend(body, false); setBody('') }}>{quote ? 'Comment' : 'Reply'}</button>
              <button className="small" disabled={!body.trim()} onClick={() => { onSend(body, true); setBody('') }}>Send to {name}</button>
            </>}
        {onCancel && <button className="ghost small" onClick={onCancel}>Cancel</button>}
      </div>
    </div>
  )
}

function ThreadCard(props: { t: Thread; id: string; ydoc: Y.Doc; config: Config; suggesting: boolean; active: string | null; setActive(t: string | null): void; editor: Editor | null; anchored: boolean }) {
  const { t, config } = props
  const isActive = props.active === t.id
  const waiting = t.messages.at(-1)?.toClaude
  const [replying, setReplying] = useState(false)
  useEffect(() => { if (isActive) document.getElementById(`thread-${t.id}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }) }, [isActive])

  const update = (patch: Partial<Thread>) => props.ydoc.getMap<Thread>('comments').set(t.id, { ...t, ...patch })
  const reply = async (body: string, ask: boolean) => {
    if (!body.trim()) return
    const toAgent = ask || new RegExp(`@${config.name}\\b`, 'i').test(body)
    update({ resolved: false, messages: [...t.messages, { id: newId('m'), author: 'user', body: body.trim(), at: Date.now(), toClaude: toAgent }] })
    setReplying(false)
    if (toAgent) await api.askComment(props.id, t.id, props.suggesting)
  }
  const focusAnchor = () => {
    props.setActive(t.id)
    const el = document.querySelector(`.comment-anchor[data-tid="${t.id}"]`)
    el?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }

  return (
    <div id={`thread-${t.id}`} className={`thread ${isActive ? 'active' : ''} ${t.resolved ? 'resolved' : ''}`} onClick={focusAnchor}>
      <div className="quote">“{t.quote.slice(0, 120)}”{!props.anchored && <span className="muted small"> · text removed</span>}</div>
      {t.messages.map(m => (
        <div key={m.id} className={`cmsg ${m.author}`}>
          <div className="cmeta"><strong>{m.author === 'agent' ? config.name : 'You'}</strong> <span className="muted">{ago(m.at)}</span></div>
          <div className="cbody">{m.body}</div>
        </div>
      ))}
      {waiting && <div className="agent-status small"><span className="pulse" />{config.name} is on it…</div>}
      <div className="row thread-actions" onClick={e => e.stopPropagation()}>
        {!replying && <button className="ghost small" onClick={() => setReplying(true)}>Reply</button>}
        {!t.resolved
          ? <button className="ghost small" onClick={() => update({ resolved: true })}>Resolve</button>
          : <button className="ghost small" onClick={() => update({ resolved: false })}>Reopen</button>}
      </div>
      {replying && <div onClick={e => e.stopPropagation()}><Composer name={config.name} initialAsk={false} placeholder="Reply…" onSend={reply} onCancel={() => setReplying(false)} /></div>}
    </div>
  )
}
