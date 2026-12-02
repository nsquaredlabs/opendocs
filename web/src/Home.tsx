import { useEffect, useRef, useState } from 'react'
import { api, fileToBase64, type Config, type DocEntry } from './api.ts'
import { navigate } from './App.tsx'

const when = (t: number) => {
  const d = new Date(t)
  return d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })
}

export function Home({ config }: { config: Config }) {
  const [docs, setDocs] = useState<DocEntry[] | null>(null)
  const [busy, setBusy] = useState(false)
  const file = useRef<HTMLInputElement>(null)
  const load = () => api.list().then(setDocs).catch(e => alert(e.message))
  useEffect(() => { load() }, [])

  const create = async () => {
    setBusy(true)
    try { const d = await api.create('Untitled'); navigate(`/d/${d.id}`) } finally { setBusy(false) }
  }
  const importFile = async (f: File) => {
    setBusy(true)
    try { const d = await api.import(f.name, await fileToBase64(f)); navigate(`/d/${d.id}`) } catch (e: any) { alert(e.message) } finally { setBusy(false) }
  }

  return (
    <div className="home">
      <header className="home-head">
        <div className="brand"><span className="logo" />OpenDocs</div>
        <div className="muted small">{config.name} · {config.model}</div>
      </header>
      <main className="home-main">
        <div className="home-actions">
          <button className="primary" disabled={busy} onClick={create}>New document</button>
          <button disabled={busy} onClick={() => file.current?.click()}>Import a file…</button>
          <input ref={file} type="file" hidden accept=".md,.txt,.docx,.odt,.html,.rtf,.pdf" onChange={e => e.target.files?.[0] && importFile(e.target.files[0])} />
        </div>
        {docs && docs.length === 0 && <p className="muted">No documents yet. Start one, then ask {config.name} to draft it with you.</p>}
        <ul className="doc-list">
          {docs?.map(d => (
            <li key={d.id}>
              <a href={`/d/${d.id}`} onClick={e => { e.preventDefault(); navigate(`/d/${d.id}`) }}>
                <span className="doc-title">{d.title || 'Untitled'}</span>
                <span className="muted small">{when(d.updatedAt)}</span>
              </a>
              <button className="icon ghost" title="Delete" onClick={async () => { if (confirm(`Delete “${d.title}”? This can't be undone.`)) { await api.remove(d.id); load() } }}>✕</button>
            </li>
          ))}
        </ul>
      </main>
    </div>
  )
}
