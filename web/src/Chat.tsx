import { useEffect, useMemo, useRef, useState } from 'react'
import * as Y from 'yjs'
import MarkdownIt from 'markdown-it'
import { api, fileToBase64, type Config } from './api.ts'
import { useY } from './yhooks.ts'

const md = new MarkdownIt({ linkify: true, breaks: true })
md.renderer.rules.link_open = (tokens, idx, opts, _env, self) => { tokens[idx].attrSet('target', '_blank'); tokens[idx].attrSet('rel', 'noreferrer'); return self.renderToken(tokens, idx, opts) }

export interface Selection { text: string; blocks: string[] }

/** Vendor family from the id alone: the endpoint reports owned_by: "openai" for everything. */
function family(id: string): string {
  if (id.includes('/')) return id.slice(0, id.indexOf('/'))   // proxy/team aliases: flex/…, decisions/…
  return /^[a-z]+/i.exec(id)?.[0] ?? 'other'                  // stops at the digit: qwen3.8-max -> qwen
}

/** Groups in first-appearance order (the server's, so admin curation survives), default first. */
function groups(ids: string[], def: string): [string, string[]][] {
  const by = new Map<string, string[]>()
  for (const id of ids) {
    const k = family(id)
    by.set(k, [...(by.get(k) ?? []), id])
  }
  const out = [...by.entries()]
  const i = out.findIndex(([, v]) => v.includes(def))
  if (i > 0) out.unshift(...out.splice(i, 1))
  return out
}

function ModelPick({ picked, models, onPick, def }: { picked: string; models: string[] | null; onPick(id: string): void; def: string }) {
  const opt = (id: string) => <option key={id} value={id}>{id === def ? `${id} (default)` : id}</option>
  return (
    <select
      value={picked}
      title={`Model for the next message: ${picked}`}
      aria-label="Model"
      disabled={!models}
      onChange={e => onPick(e.target.value)}
    >
      {/* never render an empty select, or a value that is not among the options */}
      {!models?.length ? opt(picked)
        : models.length > 12 ? groups(models, def).map(([g, ids]) =>
            <optgroup key={g} label={g[0].toUpperCase() + g.slice(1)}>{ids.map(opt)}</optgroup>)
        : models.map(opt)}
    </select>
  )
}

export function Chat(props: {
  id: string; ydoc: Y.Doc; tab: string; suggesting: boolean; config: Config
  selection: Selection | null; clearSelection(): void
  inputRef: React.RefObject<HTMLTextAreaElement | null>
}) {
  const { id, ydoc, config } = props
  const log = useY(ydoc.getArray<Y.Map<any>>('chat'))!
  const agent = useY(ydoc.getMap<any>('agent'))!
  const [text, setText] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const [sending, setSending] = useState(false)
  const [undone, setUndone] = useState<string | null>(null)
  const [picked, setPicked] = useState(() => localStorage.getItem('opendocs-model') || config.model)
  const [models, setModels] = useState<string[] | null>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const working = agent.get('status') === 'working'
  const entries = log.toArray()
  const lastRun = useMemo(() => [...entries].reverse().find(e => e.get('role') === 'assistant')?.get('runId'), [entries.length])

  useEffect(() => {
    api.models().then(m => {
      setModels(m.models)
      // the allowlist can change under a stored pick; the server would 400 on it
      if (!m.models.includes(picked)) { setPicked(m.default); localStorage.setItem('opendocs-model', m.default) }
    }).catch(() => setModels([]))   // chat still works; the server uses the stored pick or its default
  }, [])

  // stick to the bottom while streaming
  const stick = useRef(true)
  useEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  })

  const send = async () => {
    const message = text.trim()
    if (!message || sending) return
    setSending(true)
    try {
      const attachments = await Promise.all(files.map(async f => ({ name: f.name, data: await fileToBase64(f) })))
      const r = await api.chat(id, { message, tab: props.tab, suggesting: props.suggesting, selection: props.selection, attachments })
      setText(''); setFiles([]); props.clearSelection(); setUndone(null)
      if (r.queued) alert(`${config.name} is busy; your message will run next.`)
    } catch (e: any) { alert(e.message) } finally { setSending(false) }
  }

  return (
    <div className="chat">
      <div className="chat-log" ref={scroller} onScroll={e => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40 }}>
        {entries.length === 0 && (
          <div className="chat-empty">
            <p><strong>{config.name}</strong> works in this document with you: it plans sections, writes them in place, edits what you point at, answers comments and draws charts and diagrams.</p>
            <p className="muted small">Try “Draft a one-page project brief for…”, select a paragraph and ask “tighten this”, or switch to Suggesting so edits arrive as tracked changes.</p>
          </div>
        )}
        {entries.map((e, i) => <Entry key={e.get('id') ?? i} e={e} name={config.name} live={working && i === entries.length - 1} />)}
        {working && <div className="agent-status"><span className="pulse" />{agent.get('activity') || 'Working'}…</div>}
        {!working && agent.get('error') && <div className="render-error">{agent.get('error')}</div>}
        {!working && lastRun && undone !== lastRun && entries.length > 0 && (
          <div className="chat-after">
            <button className="ghost small" onClick={async () => {
              const r = await api.undo(id)
              setUndone(lastRun)
              if (!r.ok) alert('Nothing to undo from the last run here. Use History to restore an earlier version.')
            }}>Undo {config.name}'s last changes</button>
          </div>
        )}
      </div>
      <div className="chat-input">
        {props.selection && (
          <div className="chip">
            <span className="chip-label">Selection</span>
            <span className="chip-text">“{props.selection.text.slice(0, 80)}{props.selection.text.length > 80 ? '…' : ''}”</span>
            <button className="icon ghost" onClick={props.clearSelection} title="Don't include">✕</button>
          </div>
        )}
        {files.map(f => (
          <div className="chip" key={f.name}><span className="chip-label">File</span><span className="chip-text">{f.name}</span>
            <button className="icon ghost" onClick={() => setFiles(files.filter(x => x !== f))}>✕</button></div>
        ))}
        <textarea
          ref={props.inputRef}
          placeholder={working ? `${config.name} is working — you can keep editing` : `Ask ${config.name} to write, edit or review…`}
          value={text}
          rows={3}
          onChange={e => setText(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() } }}
          onPaste={e => { const fs = [...e.clipboardData.files]; if (fs.length) { e.preventDefault(); setFiles([...files, ...fs]) } }}
        />
        <div className="row">
          <button className="ghost small" onClick={() => fileInput.current?.click()} title="Attach files (txt, md, csv, pdf, docx…)">Attach</button>
          <input ref={fileInput} type="file" multiple hidden onChange={e => { setFiles([...files, ...(e.target.files ? [...e.target.files] : [])]); e.target.value = '' }} />
          <button className="ghost small" disabled={working} onClick={async () => { if (confirm('Start a new conversation? The document is not affected.')) await api.clear(id) }}>New chat</button>
          <ModelPick picked={picked} models={models} def={config.model}
            onPick={id => { setPicked(id); localStorage.setItem('opendocs-model', id) }} />
          <span className="spacer" />
          {props.suggesting && <span className="badge">Suggesting</span>}
          {working
            ? <button onClick={() => api.stop(id)}>Stop</button>
            : <button className="primary" disabled={!text.trim() || sending} onClick={send}>Send</button>}
        </div>
      </div>
    </div>
  )
}

function Entry({ e, name, live }: { e: Y.Map<any>; name: string; live: boolean }) {
  const text = useY(e.get('text') as Y.Text)?.toString() ?? ''
  const tools = (useY(e.get('tools') as Y.Array<any>)?.toArray() ?? []) as { name: string; summary: string; ok: boolean; detail?: string }[]
  const role = e.get('role')
  if (role === 'user') {
    const att: string[] = e.get('attachments') ?? []
    return (
      <div className="msg user">
        <div className="bubble">{text}</div>
        {att.length > 0 && <div className="small muted">📎 {att.join(', ')}</div>}
      </div>
    )
  }
  if (!text && tools.length === 0 && !live) return null
  return (
    <div className="msg assistant">
      {text && <div className="md" dangerouslySetInnerHTML={{ __html: md.render(text) }} />}
      {tools.length > 0 && (
        <details className="steps" open={tools.length <= 3}>
          <summary>{tools.length} step{tools.length > 1 ? 's' : ''}{tools.some(t => !t.ok) ? ' · some retried' : ''}</summary>
          <ul>{tools.map((t, i) => <li key={i} className={t.ok ? '' : 'warn'} title={t.detail}>{t.ok ? '✓' : '↻'} {t.summary}</li>)}</ul>
        </details>
      )}
      {!text && tools.length === 0 && <div className="muted small">{name} is thinking…</div>}
    </div>
  )
}
