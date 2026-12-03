// A scripted OpenAI-compatible endpoint for testing the agent harness without a real model.
// It plays a realistic editing session: plan with pending blocks, fill sections one call at a
// time, draw a chart + diagram, check render, comment, and answer.
import http from 'node:http'

const PORT = Number(process.env.MOCK_PORT ?? 4999)

// Enough prefixes to exercise the picker's grouping, including a slash alias.
const MODELS = ['claude-mock-opus', 'gpt-mock-5', 'gemini-mock-3', 'flex/mock-team']

function sse(res: http.ServerResponse, msg: { content?: string; tool?: { name: string; args: unknown } }) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const send = (delta: any, finish: string | null = null) =>
    res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
  if (msg.content) for (const part of msg.content.match(/.{1,12}/gs) ?? []) send({ content: part })
  if (msg.tool) {
    const args = JSON.stringify(msg.tool.args)
    send({ tool_calls: [{ index: 0, id: 'call_' + Math.random().toString(36).slice(2), type: 'function', function: { name: msg.tool.name, arguments: '' } }] })
    for (const part of args.match(/.{1,40}/gs) ?? []) send({ tool_calls: [{ index: 0, function: { arguments: part } }] })
  }
  send({}, msg.tool ? 'tool_calls' : 'stop')
  res.write('data: [DONE]\n\n')
  res.end()
}

http.createServer((req, res) => {
  if (/\/models\/?$/.test(req.url ?? '')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    return void res.end(JSON.stringify({ object: 'list', data: MODELS.map(id => ({ id, object: 'model', owned_by: 'mock', mode: 'chat' })) }))
  }
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    const j = JSON.parse(body || '{}')
    const msgs: any[] = j.messages ?? []
    const lastUser = msgs.map(m => m.role).lastIndexOf('user')
    const turn = msgs.slice(lastUser)
    const full = String(turn[0]?.content ?? '')
    const user = full.split('</context>').pop() ?? ''
    const ctxText = full
    const results = turn.filter(m => m.role === 'tool').map(m => String(m.content))
    const last = results.at(-1) ?? ''
    const step = results.length
    const ids = (s: string) => [...s.matchAll(/\b(b[a-z0-9]{6}) h=([0-9a-f]{6})/g)].map(m => ({ id: m[1], h: m[2] }))
    const pendingIds = (s: string) => [...s.matchAll(/\b(b[a-z0-9]{6}) h=[0-9a-f]{6}\s+⧗ pending/g)].map(m => m[1])
    const tab = /viewer: on tab (\S+),/.exec(ctxText)?.[1]

    if (user.includes('[Comment thread')) {
      const tid = /thread (c\w+)/.exec(user)![1]
      if (step === 0) return sse(res, { tool: { name: 'edit', args: { tab, activity: 'Answering comment', ops: [{ op: 'replace', target: { find: 'by end of Q2' }, content: 'by May 30' }] } } })
      if (step === 1) return sse(res, { tool: { name: 'comments', args: { action: 'reply', thread: tid, body: 'Changed the date to May 30.' } } })
      return sse(res, { content: 'Replied in the thread.' })
    }

    if (/write|plan/i.test(user)) {
      // plan → fill → chart → diagram → check → comment → done
      const outlineIds = ids(ctxText)
      const title = outlineIds[0]
      if (step === 0) return sse(res, { content: 'Setting up the outline.', tool: { name: 'edit', args: { tab, activity: 'Outlining', ops: [
        { op: 'replace', target: { ids: [title.id] }, if_hash: { [title.id]: title.h }, content: '# Launch plan\n\nWe launch the connector to all workspaces by end of Q2, targeting 500 weekly active teams.' },
        { op: 'insert', at: { end: true }, pending: ['Goals: the outcomes we commit to', 'Adoption: weekly active teams by month (chart)', 'Rollout: how the stages connect (diagram)'] },
      ] } } })
      const pend = pendingIds(results[0])
      if (step === 1) return sse(res, { tool: { name: 'edit', args: { tab, activity: 'Filling Goals', ops: [{ op: 'replace', target: { ids: [pend[0]] }, content: '## Goals\n\n- Ship to every workspace\n- 500 weekly active teams by GA\n- [ ] Confirm legal review date' }] } } })
      if (step === 2) return sse(res, { tool: { name: 'edit', args: { tab, activity: 'Drawing adoption chart', ops: [{ op: 'replace', target: { ids: [pend[1]] }, content: '## Adoption\n\nWeekly active teams should pass 500 in June.\n\n```chart\n' + JSON.stringify({ title: 'Weekly active teams', data: { values: [{ m: 'Mar', v: 120 }, { m: 'Apr', v: 260 }, { m: 'May', v: 410 }, { m: 'Jun', v: 530 }] }, mark: 'line', encoding: { x: { field: 'm', type: 'ordinal', sort: null, title: 'Month' }, y: { field: 'v', type: 'quantitative', title: 'Teams' } } }) + '\n```' }] } } })
      if (step === 3) return sse(res, { tool: { name: 'edit', args: { tab, activity: 'Drawing rollout diagram', ops: [{ op: 'replace', target: { ids: [pend[2]] }, content: '## Rollout\n\n```mermaid\nflowchart LR\n  A[Internal] --> B[Beta: 20 teams] --> C{Legal OK?}\n  C -->|yes| D[GA]\n  C -->|no| B\n```\n\nGA waits on legal review.' }] } } })
      if (step === 4) {
        const visual = [...results[2].matchAll(/\b(b[a-z0-9]{6}) h=[0-9a-f]{6}\s+▥/g), ...results[3].matchAll(/\b(b[a-z0-9]{6}) h=[0-9a-f]{6}\s+◇/g)].map(m => m[1])
        return sse(res, { tool: { name: 'check_render', args: { tab, ids: visual } } })
      }
      if (step === 5) return sse(res, { tool: { name: 'comments', args: { action: 'add', tab, anchor: 'Confirm legal review date', body: 'Who owns this? I left it unassigned.' } } })
      return sse(res, { content: 'The plan is up with goals, an adoption chart and a rollout diagram. I left one question on the legal review owner.' })
    }
    if (/tighten|suggest/i.test(user)) {
      const t = /([^\n]*) {2}¶ We launch/.exec(user)
      if (step === 0) return sse(res, { tool: { name: 'edit', args: { tab, mode: 'suggest', ops: [{ op: 'replace', target: { find: 'targeting 500 weekly active teams' }, content: 'aiming for 500 weekly active teams' }] } } })
      void t
      return sse(res, { content: 'Suggested one wording change.' })
    }
    return sse(res, { content: `I can see the doc (model ${j.model}, cached system ${Array.isArray(j.messages?.[0]?.content)}). ${step}` })
  })
}).listen(PORT, () => console.log(`mock LLM on :${PORT}`))
