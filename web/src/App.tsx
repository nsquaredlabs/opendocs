import { useEffect, useState } from 'react'
import { Home } from './Home.tsx'
import { DocPage } from './DocPage.tsx'
import { api, type Config } from './api.ts'

export function navigate(path: string) {
  history.pushState(null, '', path)
  dispatchEvent(new PopStateEvent('popstate'))
}

export function App() {
  const [path, setPath] = useState(location.pathname)
  const [config, setConfig] = useState<Config | null>(null)
  useEffect(() => {
    const on = () => setPath(location.pathname)
    addEventListener('popstate', on)
    api.config().then(setConfig).catch(() => setConfig({ name: 'Claude', model: '?', webSearch: false, baseUrl: '' }))
    return () => removeEventListener('popstate', on)
  }, [])
  if (!config) return null
  const m = /^\/d\/([A-Za-z0-9_-]+)/.exec(path)
  return m ? <DocPage key={m[1]} id={m[1]} config={config} /> : <Home config={config} />
}
