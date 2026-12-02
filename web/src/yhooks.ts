import { useEffect, useReducer } from 'react'
import type * as Y from 'yjs'

/** Re-render when a Yjs type (or anything inside it) changes. */
export function useY<T extends Y.AbstractType<any>>(type: T | null | undefined): T | null | undefined {
  const [, bump] = useReducer((x: number) => x + 1, 0)
  useEffect(() => {
    if (!type) return
    const on = () => bump()
    type.observeDeep(on)
    return () => type.unobserveDeep(on)
  }, [type])
  return type
}
