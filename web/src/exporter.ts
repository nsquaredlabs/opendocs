// Builds clean HTML from what's on screen: charts and diagrams become PNG images,
// suggestions are shown as the original text, comments and editor chrome are removed.

async function svgToPng(svg: SVGSVGElement): Promise<{ src: string; width: number; height: number }> {
  const rect = svg.getBoundingClientRect()
  const width = Math.max(1, Math.round(rect.width)), height = Math.max(1, Math.round(rect.height))
  const clone = svg.cloneNode(true) as SVGSVGElement
  clone.setAttribute('width', String(width))
  clone.setAttribute('height', String(height))
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
  // inline computed fonts so text renders the same off-page
  const xml = new XMLSerializer().serializeToString(clone)
  const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml)
  const img = new Image()
  await new Promise<void>((resolve, reject) => { img.onload = () => resolve(); img.onerror = () => reject(new Error('could not rasterize a visual')); img.src = url })
  const scale = 2
  const canvas = document.createElement('canvas')
  canvas.width = width * scale; canvas.height = height * scale
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.scale(scale, scale)
  ctx.drawImage(img, 0, 0, width, height)
  return { src: canvas.toDataURL('image/png'), width, height }
}

export async function exportHtml(): Promise<string> {
  const root = document.querySelector('.page .ProseMirror') as HTMLElement | null
  if (!root) throw new Error('Nothing to export')
  // rasterize visuals from the live DOM (clones lose their layout)
  const visuals = [...root.querySelectorAll<HTMLElement>('.visual-block')]
  const images = await Promise.all(visuals.map(async v => {
    const svg = v.querySelector('svg') as SVGSVGElement | null
    return svg ? await svgToPng(svg).catch(() => null) : null
  }))
  const clone = root.cloneNode(true) as HTMLElement
  clone.querySelectorAll<HTMLElement>('.visual-block').forEach((v, i) => {
    const img = images[i]
    const fig = document.createElement('p')
    if (img) {
      const el = document.createElement('img')
      el.src = img.src
      const w = Math.min(img.width, 640)
      el.width = w
      el.height = Math.round(img.height * (w / img.width))
      fig.appendChild(el)
    }
    v.replaceWith(fig)
  })
  clone.querySelectorAll('.pending-block, .ProseMirror-widget, .collaboration-carets__caret, .collaboration-carets__selection, .ProseMirror-gapcursor, .ProseMirror-separator, .ProseMirror-trailingBreak, ins[data-sid]').forEach(e => {
    if (e.matches('.ProseMirror-trailingBreak')) e.remove()
    else e.remove()
  })
  const unwrap = (sel: string) => clone.querySelectorAll(sel).forEach(e => e.replaceWith(...Array.from(e.childNodes)))
  unwrap('del[data-sid]')
  unwrap('.comment-anchor')
  unwrap('.collaboration-carets__caret')
  // task lists → plain checkbox glyphs (pandoc ignores inputs)
  clone.querySelectorAll('li[data-type="taskItem"]').forEach(li => {
    const checked = li.getAttribute('data-checked') === 'true'
    li.querySelector('label')?.remove()
    const content = li.querySelector('div') ?? li
    const p = content.querySelector('p')
    if (p) p.insertAdjacentText('afterbegin', checked ? '☑ ' : '☐ ')
    li.replaceWith(Object.assign(document.createElement('li'), { innerHTML: content.innerHTML }))
  })
  clone.querySelectorAll('ul[data-type="taskList"]').forEach(ul => ul.setAttribute('style', 'list-style:none'))
  clone.querySelectorAll('*').forEach(e => {
    for (const a of [...e.attributes]) if (a.name.startsWith('data-') || a.name === 'contenteditable' || a.name === 'class' || a.name === 'draggable' || a.name === 'spellcheck' || a.name === 'translate') e.removeAttribute(a.name)
  })
  clone.querySelectorAll('colgroup').forEach(e => e.remove())
  return clone.innerHTML
}
