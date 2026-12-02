import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as Y from 'yjs'
import { HocuspocusProvider } from '@hocuspocus/provider'
import { EditorContent, useEditor, useEditorState } from '@tiptap/react'
import type { Editor } from '@tiptap/core'
import MarkdownIt from 'markdown-it'
import { api, downloadBlob, token, type Config } from './api.ts'
import { navigate } from './App.tsx'
import { useY } from './yhooks.ts'
import { Chat, type Selection } from './Chat.tsx'
import { Comments, type Draft } from './Comments.tsx'
import { clientExtensions, agentFlashKey } from './editor/extensions.ts'
import { docCtx } from './editor/context.ts'
import { exportHtml } from './exporter.ts'
import { tabField, type Thread, type TabInfo } from '../../shared/schema.ts'

const COLORS = ['#2f5d62', '#c2703d', '#5b8e7d', '#8c6bb1', '#a1495c']
const me = { name: localStorage.getItem('opendocs-name') || 'You', color: COLORS[Math.floor(Math.random() * COLORS.length)] }

export function DocPage({ id, config }: { id: string; config: Config }) {
  const ydoc = useMemo(() => new Y.Doc(), [id])
  const provider = useMemo(() => new HocuspocusProvider({
    url: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/collab`,
    name: id, document: ydoc, token: token() || 'none',
  }), [id, ydoc])
  const [synced, setSynced] = useState(false)
  useEffect(() => {
    const on = () => setSynced(true)
    provider.on('synced', on)
    if (provider.isSynced) setSynced(true)
    docCtx.ydoc = ydoc
    docCtx.assistantName = config.name
    return () => { provider.off('synced', on); provider.destroy(); ydoc.destroy() }
  }, [provider])

  const tabsMap = useY(ydoc.getMap<TabInfo>('tabs'))!
  const meta = useY(ydoc.getMap<any>('meta'))!
  const agent = useY(ydoc.getMap<any>('agent'))!
  const comments = useY(ydoc.getMap<Thread>('comments'))!
  const tabs = [...tabsMap.entries()].map(([tid, t]) => ({ id: tid, ...t })).sort((a, b) => a.order - b.order)

  const [tab, setTabState] = useState<string | null>(() => new URLSearchParams(location.hash.slice(1)).get('t'))
  const setTab = (t: string) => { setTabState(t); history.replaceState(null, '', `#t=${t}`) }
  useEffect(() => { if (synced && tabs.length && (!tab || !tabsMap.has(tab))) setTab(tabs[0].id) }, [synced, tabs.length, tab])

  const [suggesting, setSuggesting] = useState(false)
  useEffect(() => { docCtx.suggesting = suggesting }, [suggesting])
  const [panel, setPanel] = useState<'chat' | 'comments' | 'suggestions'>('chat')
  const [draft, setDraft] = useState<Draft | null>(null)
  const [activeThread, setActiveThread] = useState<string | null>(null)
  const [selection, setSelection] = useState<Selection | null>(null)
  const [editor, setEditor] = useState<Editor | null>(null)
  const [showHistory, setShowHistory] = useState(false)
  const chatInput = useRef<HTMLTextAreaElement | null>(null)
  const title = (meta.get('title') as string) ?? 'Untitled'
  useEffect(() => { document.title = `${title} · OpenDocs` }, [title])

  const working = agent.get('status') === 'working'
  const openThreads = [...comments.values()].filter(t => !t.resolved && t.tab === tab).length
  const waitingThreads = [...comments.values()].filter(t => !t.resolved && t.messages.at(-1)?.toClaude).length

  const askAbout = useCallback((sel: Selection | null) => {
    setSelection(sel)
    setPanel('chat')
    setTimeout(() => chatInput.current?.focus(), 30)
  }, [])

  if (!synced || !tab) return <div className="loading">Opening…</div>

  return (
    <div className="docpage">
      <style>{[...comments.values()].map(t => t.resolved ? `.comment-anchor[data-tid="${t.id}"]{background:none;border:0}` : '').join('') +
        (activeThread ? `.comment-anchor[data-tid="${activeThread}"]{background:var(--comment-active)}` : '')}</style>
      <header className="doc-head">
        <a className="brand small" href="/" onClick={e => { e.preventDefault(); navigate('/') }}><span className="logo" /></a>
        <input className="title-input" value={title} onChange={e => meta.set('title', e.target.value)} aria-label="Title" />
        <span className="spacer" />
        {working && <span className="agent-pill"><span className="pulse" />{config.name}: {agent.get('activity') || 'working'}</span>}
        <div className="seg" role="group" aria-label="Mode">
          <button className={!suggesting ? 'on' : ''} onClick={() => setSuggesting(false)}>Editing</button>
          <button className={suggesting ? 'on' : ''} onClick={() => setSuggesting(true)}>Suggesting</button>
        </div>
        <ExportMenu id={id} title={title} tab={tab} editor={editor} />
        <button className="ghost" onClick={() => setShowHistory(true)}>History</button>
      </header>

      <div className="doc-body">
        <main className="doc-main">
          <TabsBar ydoc={ydoc} tabs={tabs} tab={tab} setTab={setTab} />
          {editor && <Toolbar editor={editor} onComment={() => startComment(editor, setDraft, setPanel, false)} onAsk={() => askAbout(currentSelection(editor))} name={config.name} />}
          <TabEditor key={tab} ydoc={ydoc} provider={provider} tab={tab} agent={agent} config={config}
            onReady={setEditor}
            onCommentClick={tid => { setActiveThread(tid); setPanel('comments') }}
            onComment={() => editor && startComment(editor, setDraft, setPanel, false)}
            onAskInline={() => editor && startComment(editor, setDraft, setPanel, true)}
            onAsk={() => editor && askAbout(currentSelection(editor))}
          />
        </main>
        <aside className="side">
          <div className="side-tabs">
            <button className={panel === 'chat' ? 'on' : ''} onClick={() => setPanel('chat')}>{config.name}</button>
            <button className={panel === 'comments' ? 'on' : ''} onClick={() => setPanel('comments')}>Comments{openThreads ? ` ${openThreads}` : ''}{waitingThreads ? ' •' : ''}</button>
            <button className={panel === 'suggestions' ? 'on' : ''} onClick={() => setPanel('suggestions')}>Suggestions</button>
          </div>
          <div className="side-body">
            {panel === 'chat' && <Chat id={id} ydoc={ydoc} tab={tab} suggesting={suggesting} config={config} selection={selection} clearSelection={() => setSelection(null)} inputRef={chatInput} />}
            {panel === 'comments' && <Comments id={id} ydoc={ydoc} tab={tab} editor={editor} config={config} suggesting={suggesting} draft={draft} setDraft={setDraft} active={activeThread} setActive={setActiveThread} />}
            {panel === 'suggestions' && <Suggestions id={id} tab={tab} editor={editor} name={config.name} />}
          </div>
        </aside>
      </div>
      {showHistory && <HistoryModal id={id} onClose={() => setShowHistory(false)} />}
    </div>
  )
}

function currentSelection(editor: Editor): Selection | null {
  const { from, to, empty } = editor.state.selection
  if (empty) return null
  const blocks = new Set<string>()
  editor.state.doc.nodesBetween(from, to, n => { if (n.isTextblock && n.attrs.bid) blocks.add(n.attrs.bid); return !n.isTextblock })
  return { text: editor.state.doc.textBetween(from, to, '\n'), blocks: [...blocks] }
}

function startComment(editor: Editor, setDraft: (d: Draft) => void, setPanel: (p: 'comments') => void, ask: boolean) {
  const { from, to, empty } = editor.state.selection
  if (empty) return alert('Select the text you want to comment on first.')
  setDraft({ from, to, quote: editor.state.doc.textBetween(from, to, ' '), ask })
  setPanel('comments')
}

// ---------------------------------------------------------------------------

function TabEditor(props: {
  ydoc: Y.Doc; provider: HocuspocusProvider; tab: string; agent: Y.Map<any>; config: Config
  onReady(e: Editor | null): void; onCommentClick(tid: string): void
  onComment(): void; onAsk(): void; onAskInline(): void
}) {
  const editor = useEditor({
    extensions: clientExtensions({ ydoc: props.ydoc, provider: props.provider, tab: props.tab, user: me, placeholder: `Start writing, or ask ${props.config.name} to draft this with you…` }),
    editorProps: {
      attributes: { class: 'prose', spellcheck: 'true' },
      handleClick: (_view, _pos, event) => {
        const el = (event.target as HTMLElement).closest('.comment-anchor') as HTMLElement | null
        if (el?.dataset.tid) props.onCommentClick(el.dataset.tid.split(' ')[0])
        const a = (event.target as HTMLElement).closest('a') as HTMLAnchorElement | null
        if (a && (event.metaKey || event.ctrlKey)) window.open(a.href, '_blank')
        return false
      },
      handleKeyDown: (_view, event) => {
        const mod = event.metaKey || event.ctrlKey
        if (mod && event.key.toLowerCase() === 'k' && !event.shiftKey) { event.preventDefault(); props.onAsk(); return true }
        if (mod && event.altKey && event.key.toLowerCase() === 'm') { event.preventDefault(); props.onComment(); return true }
        return false
      },
    },
  }, [props.tab])

  useEffect(() => { props.onReady(editor); return () => props.onReady(null) }, [editor])

  // flash + follow blocks the agent touches
  const touched = props.agent.get('touched') as { ids: string[]; tab: string; at: number } | undefined
  useEffect(() => {
    if (!editor || !touched || touched.tab !== props.tab || Date.now() - touched.at > 5000) return
    editor.view.dispatch(editor.state.tr.setMeta(agentFlashKey, touched.ids).setMeta('addToHistory', false))
    requestAnimationFrame(() => {
      const el = document.querySelector(`.ProseMirror [data-bid="${touched.ids[0]}"]`)
      const r = el?.getBoundingClientRect()
      if (el && r && (r.top < 80 || r.top > innerHeight - 120)) el.scrollIntoView({ block: 'center', behavior: 'smooth' })
    })
    const t = setTimeout(() => !editor.isDestroyed && editor.view.dispatch(editor.state.tr.setMeta(agentFlashKey, []).setMeta('addToHistory', false)), 2600)
    return () => clearTimeout(t)
  }, [touched?.at, editor])

  // floating menu for selections
  const sel = useEditorState({ editor, selector: ({ editor: e }) => {
    if (!e || e.state.selection.empty || !e.isFocused) return null
    const { from, to } = e.state.selection
    try { const a = e.view.coordsAtPos(from), b = e.view.coordsAtPos(to); return { top: Math.min(a.top, b.top), left: (a.left + b.left) / 2, from, to } } catch { return null }
  } })

  return (
    <div className="editor-wrap">
      <EditorContent editor={editor} className="page" />
      {sel && (
        <div className="bubble-menu" style={{ top: sel.top - 44, left: sel.left }} onMouseDown={e => e.preventDefault()}>
          <button onClick={props.onAsk} title="⌘K">Ask {props.config.name}</button>
          <button onClick={props.onAskInline}>Ask here</button>
          <button onClick={props.onComment} title="⌘⌥M">Comment</button>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------

function TabsBar({ ydoc, tabs, tab, setTab }: { ydoc: Y.Doc; tabs: { id: string; name: string; order: number }[]; tab: string; setTab(t: string): void }) {
  const map = ydoc.getMap<TabInfo>('tabs')
  const add = () => {
    const name = prompt('Tab name', 'Notes')
    if (!name) return
    const id = 't' + Math.random().toString(36).slice(2, 10)
    ydoc.transact(() => map.set(id, { name, order: Math.max(0, ...tabs.map(t => t.order + 1)) }))
    setTab(id)
  }
  const rename = (id: string) => {
    const t = map.get(id)!
    const name = prompt('Rename tab', t.name)
    if (name) map.set(id, { ...t, name })
  }
  const remove = (id: string) => {
    if (tabs.length < 2) return
    if (!confirm(`Delete tab “${map.get(id)?.name}”? You can restore it from History.`)) return
    ydoc.transact(() => { map.delete(id); const f = ydoc.getXmlFragment(tabField(id)); f.delete(0, f.length) })
    if (id === tab) setTab(tabs.find(t => t.id !== id)!.id)
  }
  if (tabs.length < 2) return <div className="tabsbar single"><button className="ghost small" onClick={add}>+ Tab</button></div>
  return (
    <div className="tabsbar">
      {tabs.map(t => (
        <div key={t.id} className={`tab ${t.id === tab ? 'on' : ''}`} onClick={() => setTab(t.id)} onDoubleClick={() => rename(t.id)} title="Double-click to rename">
          {t.name}
          {t.id === tab && <button className="icon ghost tiny" onClick={e => { e.stopPropagation(); remove(t.id) }} title="Delete tab">✕</button>}
        </div>
      ))}
      <button className="ghost small" onClick={add} title="Add tab">+</button>
    </div>
  )
}

function Toolbar({ editor, onComment, onAsk, name }: { editor: Editor; onComment(): void; onAsk(): void; name: string }) {
  const s = useEditorState({ editor, selector: ({ editor: e }) => ({
    block: e.isActive('heading', { level: 1 }) ? 'h1' : e.isActive('heading', { level: 2 }) ? 'h2' : e.isActive('heading', { level: 3 }) ? 'h3' : 'p',
    bold: e.isActive('bold'), italic: e.isActive('italic'), strike: e.isActive('strike'), code: e.isActive('code'), link: e.isActive('link'),
    bullet: e.isActive('bulletList'), ordered: e.isActive('orderedList'), task: e.isActive('taskList'), quote: e.isActive('blockquote'),
    table: e.isActive('table'),
  }) })
  const c = () => editor.chain().focus()
  const B = ({ on, label, title, run }: { on?: boolean; label: string; title: string; run(): void }) =>
    <button className={`tb ${on ? 'on' : ''}`} title={title} onMouseDown={e => e.preventDefault()} onClick={run}>{label}</button>
  return (
    <div className="toolbar">
      <select value={s.block} onChange={e => {
        const v = e.target.value
        if (v === 'p') c().setParagraph().run(); else c().setHeading({ level: Number(v[1]) as 1 | 2 | 3 }).run()
      }}>
        <option value="p">Text</option><option value="h1">Title</option><option value="h2">Heading</option><option value="h3">Subheading</option>
      </select>
      <B on={s.bold} label="B" title="Bold ⌘B" run={() => c().toggleBold().run()} />
      <B on={s.italic} label="I" title="Italic ⌘I" run={() => c().toggleItalic().run()} />
      <B on={s.strike} label="S̶" title="Strikethrough" run={() => c().toggleStrike().run()} />
      <B on={s.code} label="</>" title="Code" run={() => c().toggleCode().run()} />
      <B on={s.link} label="🔗" title="Link" run={() => {
        if (s.link) return c().unsetLink().run()
        const url = prompt('Link URL'); if (url) c().setLink({ href: url }).run()
      }} />
      <span className="sep" />
      <B on={s.bullet} label="•" title="Bulleted list" run={() => c().toggleBulletList().run()} />
      <B on={s.ordered} label="1." title="Numbered list" run={() => c().toggleOrderedList().run()} />
      <B on={s.task} label="☐" title="Checklist" run={() => c().toggleTaskList().run()} />
      <B on={s.quote} label="❝" title="Quote" run={() => c().toggleBlockquote().run()} />
      <span className="sep" />
      {!s.table
        ? <B label="⊞" title="Insert table" run={() => c().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()} />
        : <>
            <B label="+Row" title="Add row" run={() => c().addRowAfter().run()} />
            <B label="+Col" title="Add column" run={() => c().addColumnAfter().run()} />
            <B label="−Row" title="Delete row" run={() => c().deleteRow().run()} />
            <B label="−Col" title="Delete column" run={() => c().deleteColumn().run()} />
          </>}
      <B label="▥" title="Insert chart (Vega-Lite)" run={() => c().insertContent({ type: 'chart', attrs: { spec: JSON.stringify({ title: 'New chart', data: { values: [{ x: 'A', y: 3 }, { x: 'B', y: 5 }, { x: 'C', y: 2 }] }, mark: 'bar', encoding: { x: { field: 'x', type: 'nominal' }, y: { field: 'y', type: 'quantitative' } } }) } }).run()} />
      <B label="◇" title="Insert diagram (Mermaid)" run={() => c().insertContent({ type: 'diagram', attrs: { kind: 'mermaid', source: 'flowchart LR\n  A[Start] --> B[Next] --> C[Done]' } }).run()} />
      <span className="spacer" />
      <B label="↶" title="Undo ⌘Z" run={() => c().undo().run()} />
      <B label="↷" title="Redo ⇧⌘Z" run={() => c().redo().run()} />
      <B label="💬" title="Comment ⌘⌥M" run={onComment} />
      <B label={`Ask ${name}`} title="⌘K" run={onAsk} />
    </div>
  )
}

// ---------------------------------------------------------------------------

function Suggestions({ id, tab, editor, name }: { id: string; tab: string; editor: Editor | null; name: string }) {
  const list = useEditorState({ editor, selector: ({ editor: e }) => {
    if (!e) return []
    const m = new Map<string, { sid: string; author: string; ins: string; del: string; pos: number }>()
    e.state.doc.descendants((n, pos) => {
      if (!n.isText) return
      for (const mk of n.marks) if (mk.type.name === 'insertion' || mk.type.name === 'deletion') {
        const x = m.get(mk.attrs.sid) ?? { sid: mk.attrs.sid, author: mk.attrs.author, ins: '', del: '', pos }
        if (mk.type.name === 'insertion') x.ins += n.text; else x.del += n.text
        m.set(mk.attrs.sid, x)
      }
    })
    return [...m.values()]
  }, equalityFn: (a, b) => JSON.stringify(a) === JSON.stringify(b) }) ?? []
  const act = (sid: string, accept: boolean) => api.resolveSuggestion(id, tab, sid, accept).catch(e => alert(e.message))
  return (
    <div className="suggestions">
      {list.length === 0 && <p className="muted small pad">No suggestions. Switch to Suggesting to propose edits as tracked changes; {name} follows the same mode.</p>}
      {list.length > 1 && <div className="row pad"><button className="small" onClick={() => act('*', true)}>Accept all</button><button className="small ghost" onClick={() => act('*', false)}>Reject all</button></div>}
      {list.map(s => (
        <div className="thread" key={s.sid} onClick={() => { editor?.commands.setTextSelection(s.pos); document.querySelector(`[data-sid="${s.sid}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }) }}>
          <div className="cmeta"><strong>{s.author === 'agent' ? name : 'You'}</strong></div>
          {s.del && <div className="sdel">{s.del.slice(0, 300)}</div>}
          {s.ins && <div className="sins">{s.ins.slice(0, 300)}</div>}
          <div className="row" onClick={e => e.stopPropagation()}>
            <button className="small primary" onClick={() => act(s.sid, true)}>Accept</button>
            <button className="small ghost" onClick={() => act(s.sid, false)}>Reject</button>
          </div>
        </div>
      ))}
    </div>
  )
}

function ExportMenu({ id, title, tab, editor }: { id: string; title: string; tab: string; editor: Editor | null }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const go = async (fn: () => Promise<void>) => { setBusy(true); try { await fn() } catch (e: any) { alert(e.message) } finally { setBusy(false); setOpen(false) } }
  const viaServer = (format: 'docx' | 'odt' | 'html') => go(async () => {
    const html = await exportHtml()
    await downloadBlob('/api/export', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ html, format, title }) }, `${title}.${format}`)
  })
  return (
    <div className="menu-wrap">
      <button className="ghost" disabled={busy || !editor} onClick={() => setOpen(!open)}>{busy ? 'Exporting…' : 'Export'}</button>
      {open && (
        <div className="menu" onMouseLeave={() => setOpen(false)}>
          <button onClick={() => viaServer('docx')}>Word (.docx)</button>
          <button onClick={() => go(async () => { setOpen(false); await new Promise(r => setTimeout(r, 50)); print() })}>PDF (print)</button>
          <button onClick={() => go(() => downloadBlob(`/api/docs/${id}/export.md?tab=${tab}&name=${encodeURIComponent(title)}`, undefined, `${title}.md`))}>Markdown (this tab)</button>
          <button onClick={() => go(() => downloadBlob(`/api/docs/${id}/export.md?tab=all&name=${encodeURIComponent(title)}`, undefined, `${title}.md`))}>Markdown (all tabs)</button>
          <button onClick={() => viaServer('html')}>HTML</button>
          <button onClick={() => viaServer('odt')}>OpenDocument (.odt)</button>
        </div>
      )}
    </div>
  )
}

const md = new MarkdownIt({ html: false })

function HistoryModal({ id, onClose }: { id: string; onClose(): void }) {
  const [list, setList] = useState<{ at: number; label: string }[] | null>(null)
  const [sel, setSel] = useState<number | null>(null)
  const [preview, setPreview] = useState<{ id: string; name: string; markdown: string }[] | null>(null)
  const load = () => api.history(id).then(setList)
  useEffect(() => { load() }, [])
  useEffect(() => { if (sel) api.version(id, sel).then(v => setPreview(v.tabs)); else setPreview(null) }, [sel])
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal" onClick={e => e.stopPropagation()}>
        <div className="row modal-head">
          <strong>Version history</strong><span className="spacer" />
          <button className="small" onClick={async () => { const l = prompt('Name this version', 'Saved version'); if (l) { await api.saveVersion(id, l); load() } }}>Save current version</button>
          <button className="ghost small" onClick={onClose}>Close</button>
        </div>
        <div className="history">
          <ul>
            {list?.length === 0 && <li className="muted small">Versions are saved before every assistant run.</li>}
            {list?.map(v => (
              <li key={v.at} className={sel === v.at ? 'on' : ''} onClick={() => setSel(v.at)}>
                <div>{v.label}</div><div className="muted small">{new Date(v.at).toLocaleString()}</div>
              </li>
            ))}
          </ul>
          <div className="history-preview">
            {!preview && <p className="muted">Pick a version to preview it.</p>}
            {preview && <>
              <div className="row"><button className="primary small" onClick={async () => {
                if (!confirm('Restore this version? The current state is saved first, so you can come back to it.')) return
                await api.restore(id, sel!); onClose()
              }}>Restore this version</button></div>
              {preview.map(t => <div key={t.id}>{preview.length > 1 && <h4 className="muted">{t.name}</h4>}<div className="prose preview" dangerouslySetInnerHTML={{ __html: md.render(t.markdown) }} /></div>)}
            </>}
          </div>
        </div>
      </div>
    </div>
  )
}
