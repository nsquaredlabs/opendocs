// The agent loop: OpenAI-compatible tool calling (LiteLLM), streamed live into the doc's chat log.
import * as Y from 'yjs'
import OpenAI from 'openai'
import { openDoc, withDoc, getTabs, getTabDoc, snapshot, threads, putThread, newMsgId } from '../docstore.ts'
import { clearConvoRow, getConvoJson, putConvoJson, putRun, type RunRow } from '../db.ts'
import { outline, commentAnchors } from '../engine.ts'
import { Y_KEYS } from '../../shared/schema.ts'
import { systemPrompt } from './prompt.ts'
import { toolDefs, runTool, overview, type ToolCtx } from './tools.ts'
import { webSearchEnabled } from './web.ts'

type Msg = OpenAI.Chat.Completions.ChatCompletionMessageParam & { _ctx?: string; _run?: string }

export interface RunInput {
  kind: 'chat' | 'comment'
  message: string
  tab: string
  suggesting: boolean
  selection?: { text: string; blocks: string[] } | null
  threadId?: string
  attachments?: { name: string; text: string }[]
  /** Checked by the route; a queued message keeps the model chosen when it was sent. */
  model?: string
}

const client = () => new OpenAI({
  baseURL: process.env.LLM_BASE_URL ?? process.env.LITELLM_BASE_URL ?? 'http://localhost:4000/v1',
  apiKey: process.env.LLM_API_KEY ?? process.env.LITELLM_API_KEY ?? 'sk-none',
})
export const model = () => process.env.LLM_MODEL ?? 'claude-sonnet'
export const assistantName = () => process.env.ASSISTANT_NAME ?? 'Claude'

// ---------------------------------------------------------------------------
// Model choice. The browser picks per message, so the server decides what is allowed:
// LLM_MODELS set is a hard allowlist enforced without touching the network; unset means
// the endpoint's own list, and then the endpoint itself is the authority.

const MODEL_ID = /^[\w./:@-]+$/

/** The default is always offered, so the server never falls back to something the UI hides. */
const withDefault = (ids: string[]) => (ids.includes(model()) ? ids : [model(), ...ids])

/** The configured allowlist, default included, or null when LLM_MODELS is unset. */
function curated(): string[] | null {
  const raw = process.env.LLM_MODELS?.trim()
  return raw ? withDefault(raw.split(/[,\s]+/).filter(Boolean)) : null
}

let modelCache: { at: number; ids: string[] } | null = null

/** The picker's list. Degrades to the default alone when the endpoint is unreachable. */
export async function listModels(): Promise<{ models: string[]; default: string; error?: string }> {
  const fixed = curated()
  if (fixed) return { models: fixed, default: model() }
  if (modelCache && Date.now() - modelCache.at < 5 * 60_000) return { models: modelCache.ids, default: model() }
  try {
    // the SDK defaults to 2 retries on a 10 minute timeout, which would hang this route
    const page = await client().models.list({ timeout: 5000, maxRetries: 0 })
    // mode is the only capability signal the endpoint offers; there is no tool-calling flag
    const ids = withDefault(page.data.filter((m: any) => !m.mode || m.mode === 'chat').map(m => m.id).sort())
    modelCache = { at: Date.now(), ids }  // successes only: a blip must not stick for 5 minutes
    return { models: ids, default: model() }
  } catch (e: any) {
    console.error('could not list models:', e?.message ?? e)
    return { models: [model()], default: model(), error: String(e?.message ?? e) }
  }
}

/** Checks a client-supplied id. An empty result means "use the default". */
export function checkModel(requested: unknown): { model?: string; error?: string } {
  if (requested === undefined || requested === null || requested === '') return {}
  // dots and slashes are legal (gpt-6.1-sol, flex/opus-default), so rule out the shapes
  // no provider id has rather than relying on the charset alone
  const bad = typeof requested !== 'string' || requested.length > 200 || !MODEL_ID.test(requested)
    || requested.includes('..') || requested.startsWith('/') || requested.endsWith('/')
  if (bad) return { error: 'Bad model id.' }
  const fixed = curated()
  if (fixed && !fixed.includes(requested)) return { error: `Model "${requested}" is not available here.` }
  return { model: requested }
}

// ---------------------------------------------------------------------------
// Conversation persistence (raw model messages, server-side only)

/** What a run cost and how it went. Served by GET /api/docs/:id/runs; never sent to the browser. */
export type RunRecord = RunRow
interface Convo { messages: Msg[]; attachments: { name: string; text: string }[] }

// Far above the window compact() sends the model (the 16th-most-recent user turn), so capping here
// never drops anything the model would have seen. Attachments hold whole extracted files and are
// what actually makes an old conversation large.
const MAX_MESSAGES = 500
const MAX_ATTACHMENTS = 20

/**
 * Trim stored history to a *user* turn. Cutting anywhere else can separate an assistant
 * `tool_calls` message from its `tool` results, which is the exact shape a strict provider
 * rejects (see Known gaps in CLAUDE.md). If the tail holds no user turn, keep everything.
 */
function capMessages(messages: Msg[]): Msg[] {
  if (messages.length <= MAX_MESSAGES) return messages
  const from = messages.length - MAX_MESSAGES
  const cut = messages.findIndex((m, i) => i >= from && m.role === 'user')
  return cut === -1 ? messages : messages.slice(cut)
}

function loadConvo(docId: string): Convo {
  const json = getConvoJson(docId)
  if (!json) return { messages: [], attachments: [] }
  try {
    const c = JSON.parse(json)
    return { messages: c.messages ?? [], attachments: c.attachments ?? [] }
  } catch (e) {
    // A readable row that will not parse is a bug, not an empty conversation: say so rather than
    // starting over in silence, which is what the old file store did on every truncated write.
    console.error(`stored conversation for ${docId} is unreadable:`, e)
    return { messages: [], attachments: [] }
  }
}
function saveConvo(docId: string, c: Convo) {
  putConvoJson(docId, JSON.stringify({ messages: capMessages(c.messages), attachments: c.attachments.slice(-MAX_ATTACHMENTS) }))
}
/** Clears the conversation. Run records survive, so "New chat" no longer erases cost history. */
export function clearConvo(docId: string) { clearConvoRow(docId) }

/**
 * Tool trace for the stored conversation, for the eval harness. Derived here because this module
 * owns the Msg shape, and returned instead of the conversation so the route leaks tool names
 * rather than everything anyone has ever written.
 */
export function runTrace(docId: string): { calls: string[]; withHash: number; refusals: number } {
  const { messages } = loadConvo(docId)
  const calls = messages.filter(m => m.role === 'assistant').flatMap((m: any) => m.tool_calls ?? [])
  const results = messages.filter(m => m.role === 'tool').map((m: any) => String(m.content ?? ''))
  return {
    calls: calls.map((t: any) => t.function?.name).filter(Boolean),
    withHash: calls.filter((t: any) => String(t.function?.arguments ?? '').includes('if_hash')).length,
    refusals: results.filter(r => /guard_mismatch|find_none|find_many|OpError/.test(r)).length,
  }
}

/** Older turns are kept short: their tool results and context snapshots shrink to stubs. */
function compact(messages: Msg[], currentRun: string): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  // keep the last 16 user turns
  const userIdx = messages.map((m, i) => (m.role === 'user' ? i : -1)).filter(i => i >= 0)
  const start = userIdx.length > 16 ? userIdx[userIdx.length - 16] : 0
  return messages.slice(start).map(m => {
    const { _ctx, _run, ...rest } = m as any
    const old = _run !== currentRun
    if (m.role === 'user' && _ctx) return { ...rest, content: (old ? '<context>(earlier snapshot omitted)</context>\n\n' : `<context>\n${_ctx}\n</context>\n\n`) + rest.content }
    if (m.role === 'tool' && old && typeof rest.content === 'string' && rest.content.length > 400) {
      return { ...rest, content: rest.content.slice(0, 400) + '…(older result truncated)' }
    }
    return rest
  })
}

// ---------------------------------------------------------------------------
// Live chat log inside the Y.Doc (every viewer sees the agent stream)

function chatLog(doc: Y.Doc) { return doc.getArray<Y.Map<any>>('chat') }

function pushEntry(doc: Y.Doc, origin: object, fields: Record<string, any>) {
  const m = new Y.Map<any>()
  doc.transact(() => {
    for (const [k, v] of Object.entries(fields)) m.set(k, v)
    if (!('text' in fields)) m.set('text', new Y.Text())
    m.set('tools', new Y.Array())
    chatLog(doc).push([m])
    // keep the visible log bounded
    if (chatLog(doc).length > 400) chatLog(doc).delete(0, chatLog(doc).length - 400)
  }, origin)
  return m
}

// ---------------------------------------------------------------------------
// Runs

interface Active { abort: AbortController; runId: string; undo?: Y.UndoManager }
const active = new Map<string, Active>()
const lastUndo = new Map<string, { um: Y.UndoManager; doc: Y.Doc; close: () => Promise<void> }>()
const queue = new Map<string, RunInput[]>()

export function isRunning(docId: string) { return active.has(docId) }
export function stopRun(docId: string) { active.get(docId)?.abort.abort() }

export async function undoLastRun(docId: string): Promise<boolean> {
  const u = lastUndo.get(docId)
  if (!u) return false
  u.um.undo()
  u.um.clear()
  lastUndo.delete(docId)
  await u.close()
  return true
}

export function startRun(docId: string, input: RunInput): { queued: boolean } {
  if (active.has(docId)) {
    const q = queue.get(docId) ?? []
    q.push(input); queue.set(docId, q)
    return { queued: true }
  }
  // run() handles its own errors once the model loop starts, but a failure in its
  // setup (open, snapshot, context) would otherwise be an unhandled rejection and
  // take the whole server down with every doc connected to it.
  void run(docId, input).catch(async e => {
    console.error(`run setup failed for ${docId}:`, e)
    active.delete(docId)
    const msg = `Could not start: ${e?.message ?? e}`
    try {
      await withDoc(docId, doc => doc.transact(() => {
        const a = doc.getMap<any>(Y_KEYS.agent)
        a.set('status', 'idle'); a.set('activity', ''); a.set('error', msg)
      }))
    } catch (e2) { console.error('could not report the failure in the doc:', e2) }
  }).finally(() => {
    const q = queue.get(docId)
    const next = q?.shift()
    if (next) startRun(docId, next)
  })
  return { queued: false }
}

function buildContext(doc: Y.Doc, input: RunInput): string {
  const ov = overview({ doc, activeTab: input.tab })
  const lines = [
    `doc: "${ov.title}"`,
    `tabs: ${ov.tabs.join('; ')}`,
    `viewer: on tab ${input.tab}, mode: ${input.suggesting ? 'SUGGESTING (your edits become suggestions)' : 'editing'}`,
  ]
  if (input.selection?.text) lines.push(`selection: "${input.selection.text.slice(0, 1500)}"${input.selection.blocks.length ? ` in ${input.selection.blocks.join(', ')}` : ''}`)
  const askingThreads = [...threads(doc).values()].filter(t => !t.resolved && t.messages.at(-1)?.toClaude)
  lines.push(`open comment threads: ${ov.openThreads}${askingThreads.length ? ` (${askingThreads.length} asking you)` : ''}`)
  const o = outline(getTabDoc(doc, input.tab))
  const ol = o.split('\n')
  lines.push(`outline of ${input.tab}:\n${ol.length > 300 ? ol.slice(0, 300).join('\n') + `\n…(${ol.length - 300} more lines: use read)` : o}`)
  return lines.join('\n')
}

async function run(docId: string, input: RunInput) {
  const abort = new AbortController()
  const runId = 'r' + Date.now().toString(36)
  const { doc, close } = await openDoc(docId)
  // The browser always sends the viewer's tab; an API caller may not, and a tab can
  // be deleted between the request and the run. Fall back to the first tab.
  const tabs = getTabs(doc)
  if (!tabs.some(t => t.id === input.tab)) {
    if (!tabs.length) { await close(); throw new Error(`Doc ${docId} has no tabs`) }
    input = { ...input, tab: tabs[0].id }
  }
  const useModel = input.model ?? model()
  const origin = { agent: runId }
  const agentMap = doc.getMap<any>(Y_KEYS.agent)
  const setAgent = (patch: Record<string, unknown>) => doc.transact(() => { for (const [k, v] of Object.entries(patch)) agentMap.set(k, v) }, origin)

  // Undo for this run: tracks only this run's changes, across all tabs + comments + title.
  const scopes: Y.AbstractType<any>[] = [doc.getMap(Y_KEYS.meta), doc.getMap(Y_KEYS.tabs), doc.getMap(Y_KEYS.comments)]
  for (const t of getTabs(doc)) scopes.push(doc.getXmlFragment(`tab:${t.id}`))
  const um = new Y.UndoManager(scopes, { trackedOrigins: new Set([origin]), captureTimeout: 1e9 })
  active.set(docId, { abort, runId, undo: um })

  const convo = loadConvo(docId)
  if (input.attachments?.length) {
    for (const a of input.attachments) {
      convo.attachments = convo.attachments.filter(x => x.name !== a.name)
      convo.attachments.push(a)
    }
  }

  snapshot(docId, doc, input.kind === 'comment' ? 'Before answering a comment' : `Before: ${input.message.slice(0, 80)}`)

  // visible log
  let userText = input.message
  if (input.kind === 'comment' && input.threadId) {
    const t = threads(doc).get(input.threadId)
    userText = `💬 ${t?.messages.at(-1)?.body ?? input.message}`
  }
  pushEntry(doc, origin, { id: runId + 'u', role: 'user', kind: input.kind, at: Date.now(), text: new Y.Text(userText), attachments: input.attachments?.map(a => a.name) ?? [] })
  let entry = pushEntry(doc, origin, { id: runId + 'a', role: 'assistant', kind: input.kind, at: Date.now(), runId, model: useModel })
  setAgent({ status: 'working', activity: 'Reading the doc', runId, error: null })

  // the turn's user message
  let content = input.message
  if (input.kind === 'comment' && input.threadId) {
    const t = threads(doc).get(input.threadId)!
    const anchors = commentAnchors(getTabDoc(doc, t.tab))
    const a = anchors.get(t.id)
    content = `[Comment thread ${t.id} sent to you] on "${t.quote}"${a ? ` (block ${a.block}, tab ${t.tab})` : ' (its anchor text was deleted)'}\n` +
      t.messages.map(m => `${m.author === 'agent' ? 'You' : 'User'}: ${m.body}`).join('\n') +
      `\n\nDo what the latest user message asks (a change → make it in tab ${t.tab}; a question → answer). Then reply in thread ${t.id} with comments(action="reply") — short, saying what you changed or the answer. Keep your chat reply to a few words.`
  }
  if (input.attachments?.length) content += `\n\n(Attached: ${input.attachments.map(a => `${a.name}, ${a.text.length} chars`).join('; ')} — use read_attachment.)`
  convo.messages.push({ role: 'user', content, _ctx: buildContext(doc, input), _run: runId } as Msg)

  const ctx: ToolCtx = {
    docId, doc, origin, suggesting: input.suggesting, activeTab: input.tab,
    attachments: convo.attachments, signal: abort.signal,
    onTouched: (ids, tab) => setAgent({ touched: { ids, tab, at: Date.now() } }),
    onActivity: text => setAgent({ activity: text }),
  }

  const today = new Date().toISOString().slice(0, 10)
  const sys = systemPrompt({ name: assistantName(), today, webSearch: webSearchEnabled(), fetchUrl: process.env.OPENDOCS_ALLOW_FETCH !== 'false' })
  // cache_control is Anthropic-shaped: another provider behind the same proxy rejects it.
  // Nothing in the stored convo carries it (this message is rebuilt every run), so switching
  // providers mid-thread never replays a previous provider's cache directives.
  const cacheSystem = process.env.LLM_PROMPT_CACHE === 'always'
    || (process.env.LLM_PROMPT_CACHE === 'anthropic' && /claude|anthropic|sonnet|opus|haiku/i.test(useModel))
  const system: any = cacheSystem
    ? { role: 'system', content: [{ type: 'text', text: sys, cache_control: { type: 'ephemeral' } }] }
    : { role: 'system', content: sys }
  const tools = toolDefs()
  let repliedInThread = false
  let finalText = ''
  const usage = { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, cost: 0 }
  let steps = 0
  let runError: string | undefined

  try {
    for (let step = 0; step < Number(process.env.AGENT_MAX_STEPS ?? 60); step++) {
      if (abort.signal.aborted) throw new Error('stopped')
      steps++
      const stream = await client().chat.completions.create({
        model: useModel,
        messages: [system, ...compact(convo.messages, runId)],
        tools,
        tool_choice: 'auto',
        stream: true,
        stream_options: { include_usage: true },   // LiteLLM reports tokens and a cost figure
        max_tokens: Number(process.env.LLM_MAX_TOKENS ?? 8192),
        ...(process.env.LLM_TEMPERATURE ? { temperature: Number(process.env.LLM_TEMPERATURE) } : {}),
      } as any, { signal: abort.signal })

      let text = ''
      const calls: { id: string; name: string; args: string }[] = []
      let pending = ''
      let flushAt = Date.now()
      const ytext = entry.get('text') as Y.Text
      const flush = () => { if (pending) { const p = pending; pending = ''; doc.transact(() => ytext.insert(ytext.length, p), origin) } }
      for await (const chunk of stream as any) {
        if (chunk.usage) {
          usage.prompt_tokens += chunk.usage.prompt_tokens ?? 0
          usage.completion_tokens += chunk.usage.completion_tokens ?? 0
          usage.cached_tokens += chunk.usage.prompt_tokens_details?.cached_tokens ?? 0
          usage.cost += chunk.usage.cost ?? 0
        }
        const d = chunk.choices?.[0]?.delta
        if (!d) continue
        if (d.content) {
          text += d.content; pending += d.content
          if (Date.now() - flushAt > 60) { flush(); flushAt = Date.now() }
        }
        for (const tc of d.tool_calls ?? []) {
          const c = (calls[tc.index ?? 0] ??= { id: '', name: '', args: '' })
          if (tc.id) c.id = tc.id
          if (tc.function?.name) c.name += tc.function.name
          if (tc.function?.arguments) c.args += tc.function.arguments
          if (c.name === 'edit' && !agentMap.get('activity')?.startsWith('Writing')) setAgent({ activity: 'Writing…' })
        }
      }
      flush()
      const toolCalls = calls.filter(Boolean)
      convo.messages.push({
        role: 'assistant',
        content: text || null,
        ...(toolCalls.length ? { tool_calls: toolCalls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.args || '{}' } })) } : {}),
        _run: runId,
      } as Msg)
      if (text) finalText = text
      if (!toolCalls.length) break

      for (const c of toolCalls) {
        let args: any
        let result: string
        try { args = JSON.parse(c.args || '{}') } catch { args = null }
        if (args === null) result = 'error: arguments were not valid JSON — resend the call'
        else {
          if (c.name === 'read') setAgent({ activity: 'Reading' })
          if (c.name === 'web_search' || c.name === 'fetch_url') setAgent({ activity: 'Researching' })
          result = await runTool(c.name, args, ctx)
          if (c.name === 'comments' && args.action === 'reply' && args.thread === input.threadId) repliedInThread = true
        }
        convo.messages.push({ role: 'tool', tool_call_id: c.id, content: result, _run: runId } as Msg)
        const ok = !/^(refused|error)/.test(result)
        doc.transact(() => (entry.get('tools') as Y.Array<any>).push([{ name: c.name, summary: summarize(c.name, args), ok, detail: ok ? undefined : result.slice(0, 300) }]), origin)
      }
      // text after tools goes into a fresh bubble so the log reads in order
      if (text) entry = pushEntry(doc, origin, { id: runId + 'a' + step, role: 'assistant', kind: input.kind, at: Date.now(), runId, model: useModel })
      saveConvo(docId, convo)
    }
    if (input.kind === 'comment' && input.threadId && !repliedInThread) {
      const t = threads(doc).get(input.threadId)
      if (t) putThread(doc, { ...t, messages: [...t.messages, { id: newMsgId(), author: 'agent', body: finalText || 'Done.', at: Date.now() }] }, origin)
    }
    autoTitle(doc, origin)
    setAgent({ status: 'idle', activity: '', error: null })
  } catch (e: any) {
    const msg = abort.signal.aborted ? 'Stopped.' : `Model error: ${e?.message ?? e}`
    runError = msg
    const yt = entry.get('text') as Y.Text
    doc.transact(() => yt.insert(yt.length, (yt.length ? '\n\n' : '') + msg), origin)
    convo.messages.push({ role: 'assistant', content: msg, _run: runId } as Msg)
    // drop a dangling tool_call message (no results) so the next run's history is valid
    fixDangling(convo.messages)
    setAgent({ status: 'idle', activity: '', error: abort.signal.aborted ? null : msg })
  } finally {
    const rec: RunRecord = { runId, model: useModel, at: Date.now(), steps, ...usage }
    if (runError) rec.error = runError
    putRun(docId, rec)
    // mark thread as answered
    if (input.threadId) {
      const t = threads(doc).get(input.threadId)
      if (t) putThread(doc, { ...t, messages: t.messages.map(m => ({ ...m, toClaude: false })) }, origin)
    }
    saveConvo(docId, convo)
    active.delete(docId)
    // keep the doc (and its undo manager) alive until the next run replaces it
    const prev = lastUndo.get(docId)
    if (prev) { prev.um.destroy(); await prev.close() }
    if (um.undoStack.length) lastUndo.set(docId, { um, doc, close })
    else { um.destroy(); await close() }
  }
}

/** A doc still called "Untitled" takes its first heading as its title. */
function autoTitle(doc: Y.Doc, origin: object) {
  const meta = doc.getMap(Y_KEYS.meta)
  if ((meta.get('title') ?? 'Untitled') !== 'Untitled') return
  const first = getTabs(doc)[0]
  if (!first) return
  const pm = getTabDoc(doc, first.id)
  const h = pm.firstChild
  if (h?.type.name === 'heading' && h.textContent.trim() && h.textContent.trim() !== 'Untitled') {
    doc.transact(() => meta.set('title', h.textContent.trim().slice(0, 200)), origin)
  }
}

function fixDangling(messages: Msg[]) {
  for (let i = 0; i < messages.length; i++) {
    const m: any = messages[i]
    if (m.role === 'assistant' && m.tool_calls) {
      const ids = new Set(m.tool_calls.map((c: any) => c.id))
      for (let j = i + 1; j < messages.length && (messages[j] as any).role === 'tool'; j++) ids.delete((messages[j] as any).tool_call_id)
      if (ids.size) {
        const results = [...ids].map(id => ({ role: 'tool', tool_call_id: id, content: 'interrupted' } as Msg))
        let k = i + 1
        while (k < messages.length && (messages[k] as any).role === 'tool') k++
        messages.splice(k, 0, ...results)
      }
    }
  }
}

function summarize(name: string, args: any): string {
  if (!args) return name
  switch (name) {
    case 'read': return `Read ${args.mode}${args.section ? ' of a section' : args.ids ? ` of ${args.ids.length} block(s)` : ''}`
    case 'edit': return args.activity || `Edited (${args.ops?.length ?? 0} change${args.ops?.length === 1 ? '' : 's'})${args.mode === 'suggest' ? ' as suggestions' : ''}`
    case 'search': return `Searched “${args.text}”`
    case 'comments': return args.action === 'add' ? `Commented on “${args.anchor}”` : args.action === 'reply' ? 'Replied in a thread' : args.action === 'resolve' ? 'Resolved a thread' : 'Read comments'
    case 'tabs': return `${args.action} tab${args.name ? ` “${args.name}”` : ''}`
    case 'check_render': return 'Checked how the visuals render'
    case 'web_search': return `Searched the web: “${args.query}”`
    case 'fetch_url': { try { return `Read ${new URL(args.url).hostname}` } catch { return 'Fetched a page' } }
    case 'read_attachment': return `Read ${args.name}`
    case 'set_title': return `Renamed doc to “${args.title}”`
    case 'suggestions': return `${args.action} suggestions`
    default: return name
  }
}
