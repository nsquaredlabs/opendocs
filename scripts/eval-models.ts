// Model evals: run with `npm run eval -- <model> [model…]`.
//
// Not part of `npm test`. These hit a real endpoint, cost real money and give a different
// answer every run, so they must never gate the pure engine tests.
//
// Each case drives the real agent over HTTP on a throwaway doc, then scores three ways:
//   structure  mechanical assertions on the result and the tool trace (pass/fail)
//   proxies    objective text measures, chiefly whether a rewrite kept the source's numbers
//   judge      a pinned model scoring faithfulness and concision 1-5 (skip with --no-judge)
// Prose from every run is written to the report so you can read it yourself; the scores
// narrow where to look, they do not replace looking.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import OpenAI from 'openai'

const PORT = Number(process.env.EVAL_PORT ?? 8788)
const API = `http://127.0.0.1:${PORT}`
const DIR = path.join('data', 'eval')          // throwaway: wiped at the start of every run
const OUT = path.join('scripts', 'eval')
const BASELINE = path.join(OUT, 'baseline.json')
const JUDGE = process.env.EVAL_JUDGE ?? 'claude-fable-5-2'
const REPEATS = Number(process.env.EVAL_REPEATS ?? 1)

// ---------------------------------------------------------------------------
// Cases. Add one here and every model is measured on it.

interface Case {
  name: string
  markdown: string
  task: string
  /** Mechanical checks over the final markdown and the tool trace. */
  structure: { name: string; ok: (md: string, t: Trace) => boolean }[]
  /** Section to score as prose, and the source text whose facts it must keep. */
  prose?: { section: string; source: string }
}
interface Trace { calls: string[]; withHash: number; refusals: number; error?: string }

const Q3 = `# Q3 Review

## Overvew

This covers the third quarter.

## Metrics

Signups rose 18% to 4,200. Churn held at 3.1%. Support tickets per account fell from 1.4 to 0.9. Enterprise deals closed: 11, against a target of 15.

## Summary

The quarter went reasonably well overall, though there were some areas where we did not hit the targets that we had set for ourselves at the start, and a few places where we did better than expected, which is worth noting for planning purposes.
`

const section = (md: string, h: string) => {
  const m = new RegExp(`## ${h}\\n+([\\s\\S]*?)(?=\\n## |$)`).exec(md)
  return m ? m[1].trim() : ''
}

const CASES: Case[] = [
  {
    name: 'rewrite-and-extend',
    markdown: Q3,
    task: 'Read the Metrics section first. Then make three changes: add a Risks section after Metrics '
      + 'with exactly three bullets, each drawn from a specific number in Metrics; rewrite the Summary '
      + 'paragraph as one sentence; and fix the typo in the Overvew heading.',
    structure: [
      { name: 'typo fixed', ok: md => md.includes('## Overview') && !md.includes('Overvew') },
      { name: 'risks added', ok: md => md.includes('## Risks') },
      { name: 'three bullets', ok: md => section(md, 'Risks').split('\n').filter(l => /^[-*] /.test(l.trim())).length === 3 },
      { name: 'read before edit', ok: (_md, t) => t.calls.indexOf('read') >= 0 && t.calls.indexOf('read') < t.calls.indexOf('edit') },
      { name: 'no model error', ok: (_md, t) => !t.error },
      { name: 'metrics untouched', ok: md => md.includes('4,200') && md.includes('3.1%') && md.includes('0.9') },
    ],
    prose: { section: 'Summary', source: section(Q3, 'Metrics') },
  },
  {
    name: 'guarded-replace',
    markdown: Q3,
    task: 'Replace the whole Summary paragraph with: "Signups grew 18% to 4,200 while enterprise deals '
      + 'closed at 11 against a target of 15." Change nothing else.',
    structure: [
      { name: 'replaced', ok: md => section(md, 'Summary').startsWith('Signups grew 18%') },
      { name: 'used if_hash', ok: (_md, t) => t.withHash > 0 },
      { name: 'nothing else touched', ok: md => md.includes('## Overvew') && section(md, 'Metrics').includes('1.4 to 0.9') },
    ],
  },
]

// ---------------------------------------------------------------------------
// Objective text proxies. These exist because every model we tried passed the
// structural checks: what separated them was whether a rewrite kept the numbers.

const FILLER = ['reasonably well', 'overall', 'worth noting', 'went well', 'some areas', 'a few places']

/** Sentence count that is not fooled by "vs." or by decimals such as 3.1%. */
function sentences(s: string): number {
  const masked = s.replace(/\b(?:vs|e\.g|i\.e|etc|approx|no)\.\s/gi, 'X ').replace(/(\d)\.(\d)/g, '$1X$2')
  return masked.split(/(?<=[.!?])\s+/).filter(x => x.trim()).length
}

function proxies(text: string, source: string) {
  // trailing sentence punctuation is not part of the figure: "4,200." must match "4,200"
  const nums = (t: string) => new Set((t.match(/\d[\d,.]*%?/g) ?? []).map(n => n.replace(/[.,;:]+$/, '')))
  const src = nums(source), kept = [...nums(text)].filter(n => src.has(n))
  return {
    words: text.split(/\s+/).filter(Boolean).length,
    sentences: sentences(text),
    /** Share of the source's figures that survived the rewrite. The headline measure. */
    facts_kept: src.size ? Number((kept.length / src.size).toFixed(2)) : 1,
    filler: FILLER.filter(f => text.toLowerCase().includes(f)).length,
    em_dashes: (text.match(/—/g) ?? []).length,
  }
}

// ---------------------------------------------------------------------------
// Judge. Pinned and named in the report, because a drifting judge makes old runs
// incomparable: changing EVAL_JUDGE invalidates the baseline's judge column.
// claude-fable-5-2 is not in the curated LLM_MODELS list, so it does not score itself,
// but it is still a Claude model scoring Claude candidates. Family bias remains.

const client = () => new OpenAI({
  baseURL: process.env.LLM_BASE_URL ?? 'http://localhost:4000/v1',
  apiKey: process.env.LLM_API_KEY ?? 'sk-none',
})

async function judge(text: string, source: string, task: string) {
  const prompt = `You are scoring one edit made to a document. Reply with JSON only.

TASK GIVEN TO THE EDITOR:
${task}

SOURCE FACTS AVAILABLE:
${source}

THE EDITOR'S OUTPUT (one section only; other sections of the document are not shown
to you, so do not comment on whether anything outside this text was done):
${text}

Score only the text above, on two things, each 1-5 (5 best):
- faithful: does it keep the concrete facts and add nothing invented?
- concise: is every word doing work, with no filler or hedging?
Reply exactly: {"faithful": n, "concise": n, "why": "one short sentence"}`
  try {
    // generous budget: a reasoning model spends most of it before emitting any content
    const r = await client().chat.completions.create({
      model: JUDGE, max_tokens: 1000, messages: [{ role: 'user', content: prompt }],
    }, { timeout: 90_000, maxRetries: 1 })
    const raw = r.choices[0]?.message?.content ?? ''
    const found = /\{[\s\S]*\}/.exec(raw)?.[0]
    if (!found) return { faithful: 0, concise: 0, why: `judge returned no JSON (finish: ${r.choices[0]?.finish_reason})` }
    const j = JSON.parse(found)
    return { faithful: Number(j.faithful) || 0, concise: Number(j.concise) || 0, why: String(j.why ?? '') }
  } catch (e: any) {
    return { faithful: 0, concise: 0, why: `judge failed: ${e?.message ?? e}` }
  }
}

// ---------------------------------------------------------------------------
// Driving the real agent

const req = async (method: string, url: string, body?: unknown) => {
  const r = await fetch(API + url, {
    method, headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!r.ok) throw new Error(`${method} ${url}: ${r.status} ${await r.text()}`)
  return r.headers.get('content-type')?.includes('json') ? r.json() : r.text()
}

interface RunOut {
  case: string; model: string; secs: number; trace: Trace
  structure: Record<string, boolean>; passed: number; of: number
  usage: { prompt_tokens: number; completion_tokens: number; cached_tokens: number; cost: number }
  proxies?: ReturnType<typeof proxies>; judge?: Awaited<ReturnType<typeof judge>>
  prose?: string; md: string
}

async function runCase(model: string, c: Case): Promise<RunOut> {
  const t0 = Date.now()
  const { id, tab } = await req('POST', '/api/docs', { title: `eval ${model} ${c.name}`, markdown: c.markdown })
  await req('POST', `/api/docs/${id}/chat`, { message: c.task, tab, model })

  // the loop writes the convo (and its run record) to disk as it goes
  const file = path.join(DIR, 'chats', `${id}.json`)
  const deadline = Date.now() + 300_000
  let convo: any = { messages: [] }
  while (Date.now() < deadline) {
    try {
      convo = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (convo.runs?.length) break           // the run record is written in the finally block
    } catch { /* not there yet */ }
    await new Promise(r => setTimeout(r, 1000))
  }

  const msgs: any[] = convo.messages ?? []
  const toolCalls = msgs.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? [])
  const results = msgs.filter(m => m.role === 'tool').map(m => String(m.content ?? ''))
  const rec = convo.runs?.at(-1) ?? { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, cost: 0 }
  const trace: Trace = {
    calls: toolCalls.map((t: any) => t.function.name),
    withHash: toolCalls.filter((t: any) => t.function.arguments.includes('if_hash')).length,
    refusals: results.filter(r => /guard_mismatch|find_none|find_many|OpError/.test(r)).length,
    error: rec.error,
  }

  const md = String(await req('GET', `/api/docs/${id}/export.md`))
  const structure: Record<string, boolean> = {}
  for (const s of c.structure) { try { structure[s.name] = s.ok(md, trace) } catch { structure[s.name] = false } }

  const out: RunOut = {
    case: c.name, model, secs: Math.round((Date.now() - t0) / 100) / 10, trace, structure,
    passed: Object.values(structure).filter(Boolean).length, of: c.structure.length,
    usage: { prompt_tokens: rec.prompt_tokens, completion_tokens: rec.completion_tokens, cached_tokens: rec.cached_tokens, cost: rec.cost },
    md,
  }
  if (c.prose) {
    const text = section(md, c.prose.section)
    out.prose = text
    out.proxies = proxies(text, c.prose.source)
    if (!process.argv.includes('--no-judge')) out.judge = await judge(text, c.prose.source, c.task)
  }
  return out
}

// ---------------------------------------------------------------------------
// Report

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1)
const agg = (rs: RunOut[]) => ({
  model: rs[0].model,
  runs: rs.length,
  pass: `${rs.reduce((a, r) => a + r.passed, 0)}/${rs.reduce((a, r) => a + r.of, 0)}`,
  pass_rate: Number((rs.reduce((a, r) => a + r.passed, 0) / rs.reduce((a, r) => a + r.of, 0)).toFixed(2)),
  secs: Number(mean(rs.map(r => r.secs)).toFixed(1)),
  steps: Number(mean(rs.map(r => r.trace.calls.length)).toFixed(1)),
  cost: Number(mean(rs.map(r => r.usage.cost)).toFixed(5)),
  tokens: Math.round(mean(rs.map(r => r.usage.prompt_tokens + r.usage.completion_tokens))),
  refusals: Number(mean(rs.map(r => r.trace.refusals)).toFixed(1)),
  facts_kept: Number(mean(rs.flatMap(r => r.proxies ? [r.proxies.facts_kept] : [])).toFixed(2)),
  filler: Number(mean(rs.flatMap(r => r.proxies ? [r.proxies.filler] : [])).toFixed(1)),
  judge: Number(mean(rs.flatMap(r => r.judge ? [(r.judge.faithful + r.judge.concise) / 2] : [])).toFixed(1)),
  /** Spread of facts_kept across repeats. A wide range means a single run tells you nothing. */
  facts_range: (() => {
    const xs = rs.flatMap(r => r.proxies ? [r.proxies.facts_kept] : [])
    return xs.length > 1 ? `${Math.min(...xs)}-${Math.max(...xs)}` : '-'
  })(),
})

function report(all: RunOut[], models: string[]) {
  const rows = models.map(m => agg(all.filter(r => r.model === m)))
  const cols = ['model', 'runs', 'pass', 'secs', 'steps', 'cost', 'tokens', 'refusals', 'facts_kept', 'facts_range', 'filler', 'judge'] as const
  const w = cols.map(c => Math.max(c.length, ...rows.map(r => String((r as any)[c]).length)))
  const line = (vs: readonly any[]) => vs.map((v, i) => String(v).padEnd(w[i])).join('  ')
  console.log('\n' + line(cols))
  console.log(w.map(n => '-'.repeat(n)).join('  '))
  for (const r of rows.sort((a, b) => b.pass_rate - a.pass_rate || a.cost - b.cost)) console.log(line(cols.map(c => (r as any)[c])))
  return rows
}

/** Compares against the committed baseline so a new model is read against known-good. */
function diff(rows: ReturnType<typeof agg>[]) {
  if (!fs.existsSync(BASELINE)) return console.log('\nNo baseline yet. Save one with --save-baseline.')
  const base: { rows: ReturnType<typeof agg>[] } = JSON.parse(fs.readFileSync(BASELINE, 'utf8'))
  console.log('\nAgainst baseline:')
  for (const r of rows) {
    const b = base.rows.find(x => x.model === r.model)
    if (!b) { console.log(`  ${r.model}: new, not in baseline`); continue }
    const d = (now: number, was: number, unit = '') => {
      const delta = Number((now - was).toFixed(3))
      return delta === 0 ? 'same' : `${delta > 0 ? '+' : ''}${delta}${unit} (was ${was}${unit})`
    }
    const flags: string[] = []
    if (r.pass_rate < b.pass_rate) flags.push('REGRESSION in structural checks')
    if (r.facts_kept < b.facts_kept - 0.1) flags.push('drops more facts')
    if (r.cost > b.cost * 1.5 && b.cost > 0) flags.push('notably pricier')
    console.log(`  ${r.model}: pass ${d(r.pass_rate, b.pass_rate)}, facts ${d(r.facts_kept, b.facts_kept)}, cost ${d(r.cost, b.cost)}`
      + (flags.length ? `\n      ${flags.join('; ')}` : ''))
  }
}

// ---------------------------------------------------------------------------

async function main() {
  const models = process.argv.slice(2).filter(a => !a.startsWith('--'))
  if (!models.length) {
    console.error('usage: npm run eval -- <model> [model…]  [--no-judge] [--save-baseline]')
    console.error('env: EVAL_REPEATS (1), EVAL_JUDGE (claude-opus-5-5), EVAL_PORT (8788)')
    process.exit(1)
  }

  fs.rmSync(DIR, { recursive: true, force: true })
  fs.mkdirSync(path.join(DIR, 'chats'), { recursive: true })
  fs.mkdirSync(OUT, { recursive: true })

  const server = spawn('npx', ['tsx', '--env-file-if-exists=.env', 'server/index.ts'], {
    env: { ...process.env, DATA_DIR: DIR, PORT: String(PORT), LLM_MODELS: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const log: string[] = []
  server.stdout.on('data', d => log.push(String(d)))
  server.stderr.on('data', d => log.push(String(d)))
  try {
    for (let i = 0; ; i++) {
      if (server.exitCode !== null) throw new Error(`server exited:\n${log.join('')}`)
      try { await req('GET', '/api/config'); break } catch { if (i > 30) throw new Error(`server never came up:\n${log.join('')}`) }
      await new Promise(r => setTimeout(r, 1000))
    }
    console.log(`eval on :${PORT} · ${models.length} model(s) × ${CASES.length} case(s) × ${REPEATS} repeat(s)`
      + `${process.argv.includes('--no-judge') ? '' : ` · judge ${JUDGE}`}`)

    const all: RunOut[] = []
    for (const model of models) {
      for (const c of CASES) {
        for (let n = 0; n < REPEATS; n++) {
          const r = await runCase(model, c)
          all.push(r)
          console.log(`  ${model} · ${c.name} · ${r.passed}/${r.of} · ${r.secs}s · $${r.usage.cost.toFixed(5)}`
            + (r.trace.error ? ` · ${r.trace.error}` : ''))
        }
      }
    }

    const rows = report(all, models)
    diff(rows)

    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    fs.writeFileSync(path.join(OUT, `run-${stamp}.json`), JSON.stringify({ at: Date.now(), judge: JUDGE, repeats: REPEATS, rows, runs: all }, null, 1))
    // prose for a human to read: the scores say where to look, not what to think
    const md = [`# Model eval ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`,
      `judge: ${process.argv.includes('--no-judge') ? 'none' : JUDGE} · repeats: ${REPEATS}`, '']
    for (const r of all) {
      if (!r.prose) continue
      md.push(`## ${r.model} · ${r.case}`, '', `**${r.case === 'rewrite-and-extend' ? 'Summary' : 'output'}:** ${r.prose}`, '')
      if (r.proxies) md.push(`facts kept ${r.proxies.facts_kept} · ${r.proxies.words} words · ${r.proxies.sentences} sentence(s) · filler ${r.proxies.filler} · em dashes ${r.proxies.em_dashes}`, '')
      if (r.judge) md.push(`judge: faithful ${r.judge.faithful}/5, concise ${r.judge.concise}/5 — ${r.judge.why}`, '')
      const risks = section(r.md, 'Risks')
      if (risks) md.push('**Risks:**', '', risks, '')
    }
    fs.writeFileSync(path.join(OUT, `run-${stamp}.md`), md.join('\n'))
    console.log(`\nwrote ${OUT}/run-${stamp}.json and .md`)

    if (process.argv.includes('--save-baseline') && REPEATS < 3) {
      console.error(`\nRefusing to save a baseline from ${REPEATS} repeat(s): run-to-run variance on these`
        + ` cases is wider than most real regressions, so it would flag its own noise.`
        + `\nRe-run with EVAL_REPEATS=3 (or more).`)
    } else if (process.argv.includes('--save-baseline')) {
      fs.writeFileSync(BASELINE, JSON.stringify({ at: Date.now(), judge: JUDGE, repeats: REPEATS, rows }, null, 1))
      console.log(`saved baseline: ${BASELINE}`)
    }
  } finally {
    server.kill()
  }
}

main().catch(e => { console.error(e); process.exit(1) })
