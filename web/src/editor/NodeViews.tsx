import { useEffect, useRef, useState } from 'react'
import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react'
import DOMPurify from 'dompurify'
import { docCtx } from './context.ts'
import { hashStr } from '../../../shared/hash.ts'

function report(bid: string | null, key: string, ok: boolean, error: string | undefined, el: HTMLElement | null) {
  const ydoc = docCtx.ydoc
  if (!ydoc || !bid) return
  const rect = el?.getBoundingClientRect()
  ydoc.getMap('render').set(bid, { ok, error, at: Date.now(), hash: hashStr(key), width: Math.round(rect?.width ?? 0), height: Math.round(rect?.height ?? 0) })
}

export function PendingView({ node }: NodeViewProps) {
  return (
    <NodeViewWrapper className="pending-block" data-bid={node.attrs.bid} contentEditable={false}>
      <span className="pending-dot" />
      <span>{docCtx.assistantName} will write: <em>{node.attrs.intent || 'this section'}</em></span>
    </NodeViewWrapper>
  )
}

function SourceEditor({ value, onSave, onCancel, label }: { value: string; onSave(v: string): void; onCancel(): void; label: string }) {
  const [v, setV] = useState(value)
  return (
    <div className="source-editor" onKeyDown={e => { if (e.key === 'Escape') onCancel(); if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) onSave(v) }}>
      <div className="small muted">{label}</div>
      <textarea autoFocus spellCheck={false} value={v} onChange={e => setV(e.target.value)} rows={Math.min(24, Math.max(6, v.split('\n').length + 1))} />
      <div className="row"><button className="primary" onClick={() => onSave(v)}>Save</button><button onClick={onCancel}>Cancel</button><span className="muted small">⌘↵ to save</span></div>
    </div>
  )
}

export function ChartView({ node, updateAttributes, selected, editor }: NodeViewProps) {
  const ref = useRef<HTMLDivElement>(null)
  const [error, setError] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const spec: string = node.attrs.spec
  useEffect(() => {
    let cancelled = false
    let view: { finalize(): void } | null = null
    ;(async () => {
      try {
        const parsed = JSON.parse(spec)
        const { default: embed } = await import('vega-embed')
        if (cancelled || !ref.current) return
        const width = Math.min(680, ref.current.parentElement?.clientWidth ?? 680) - 24
        const res = await embed(ref.current, { width, autosize: { type: 'fit', contains: 'padding' }, ...parsed, config: { font: 'Inter, system-ui, sans-serif', view: { stroke: null }, axis: { labelColor: '#57534e', titleColor: '#44403c', gridColor: '#e7e5e4', domainColor: '#a8a29e' }, title: { anchor: 'start', fontSize: 15, fontWeight: 600, color: '#1c1917' }, mark: { color: '#2f5d62' }, line: { color: '#2f5d62', strokeWidth: 2.5 }, bar: { color: '#2f5d62' }, point: { color: '#2f5d62' }, area: { color: '#2f5d62' }, range: { category: ['#2f5d62', '#c2703d', '#5b8e7d', '#8c6bb1', '#d4a72c', '#a1495c'] }, ...(parsed.config ?? {}) } }, { actions: false, renderer: 'svg' })
        view = res.view
        if (!cancelled) { setError(null); report(node.attrs.bid, spec, true, undefined, ref.current) }
      } catch (e: any) {
        if (!cancelled) { setError(e.message); report(node.attrs.bid, spec, false, e.message, ref.current) }
      }
    })()
    return () => { cancelled = true; view?.finalize() }
  }, [spec, node.attrs.bid])
  return (
    <NodeViewWrapper className={`visual-block ${selected ? 'is-selected' : ''}`} data-bid={node.attrs.bid} contentEditable={false}>
      <div ref={ref} className="chart-host" onDoubleClick={() => editor.isEditable && setEditing(true)} />
      {error && <div className="render-error">Chart error: {error}</div>}
      {editor.isEditable && !editing && <button className="visual-edit ghost small" onClick={() => setEditing(true)}>Edit spec</button>}
      {editing && <SourceEditor label="Vega-Lite spec (JSON)" value={prettify(spec)} onCancel={() => setEditing(false)} onSave={v => {
        try { JSON.parse(v); updateAttributes({ spec: JSON.stringify(JSON.parse(v)) }); setEditing(false) } catch (e: any) { alert('Not valid JSON: ' + e.message) }
      }} />}
    </NodeViewWrapper>
  )
}

const prettify = (s: string) => { try { return JSON.stringify(JSON.parse(s), null, 2) } catch { return s } }

let mermaidReady: Promise<any> | null = null
let mermaidSeq = 0
function getMermaid() {
  mermaidReady ??= import('mermaid').then(m => {
    m.default.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'base', fontFamily: 'Inter, system-ui, sans-serif',
      themeVariables: { primaryColor: '#e8f0ef', primaryBorderColor: '#2f5d62', primaryTextColor: '#1c1917', lineColor: '#57534e', fontSize: '14px' } })
    return m.default
  })
  return mermaidReady
}

export function DiagramView({ node, updateAttributes, selected, editor }: NodeViewProps) {
  const ref = useRef<HTMLDivElement>(null)
  const [error, setError] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const { source, kind } = node.attrs as { source: string; kind: string }
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      if (!ref.current) return
      try {
        let svg: string
        if (kind === 'svg') {
          svg = DOMPurify.sanitize(source, { USE_PROFILES: { svg: true, svgFilters: true } })
          if (!/<svg[\s>]/.test(svg)) throw new Error('No <svg> element after sanitizing')
        } else {
          const m = await getMermaid()
          await m.parse(source)
          svg = (await m.render(`mmd-${++mermaidSeq}`, source)).svg
        }
        if (cancelled || !ref.current) return
        ref.current.innerHTML = svg
        setError(null)
        report(node.attrs.bid, source, true, undefined, ref.current)
      } catch (e: any) {
        if (cancelled) return
        const msg = String(e?.message ?? e).slice(0, 500)
        setError(msg)
        report(node.attrs.bid, source, false, msg, ref.current)
        document.querySelectorAll('[id^="dmmd-"]').forEach(el => el.remove())
      }
    })()
    return () => { cancelled = true }
  }, [source, kind, node.attrs.bid])
  return (
    <NodeViewWrapper className={`visual-block ${selected ? 'is-selected' : ''}`} data-bid={node.attrs.bid} contentEditable={false}>
      <div ref={ref} className="diagram-host" onDoubleClick={() => editor.isEditable && setEditing(true)} />
      {error && <div className="render-error">Diagram error: {error}</div>}
      {editor.isEditable && !editing && <button className="visual-edit ghost small" onClick={() => setEditing(true)}>Edit source</button>}
      {editing && <SourceEditor label={kind === 'svg' ? 'SVG' : 'Mermaid'} value={source} onCancel={() => setEditing(false)} onSave={v => { updateAttributes({ source: v }); setEditing(false) }} />}
    </NodeViewWrapper>
  )
}
