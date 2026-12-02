// Per-page context the node views need (they're rendered outside React's tree context).
import type * as Y from 'yjs'
export const docCtx: { ydoc: Y.Doc | null; assistantName: string; suggesting: boolean } = {
  ydoc: null, assistantName: 'Claude', suggesting: false,
}
