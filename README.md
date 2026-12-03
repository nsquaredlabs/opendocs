# OpenDocs

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**Route your AI spend through a proxy and you keep the models but lose the vendor's own document tools.** OpenDocs puts them back: a self-hosted collaborative editor with an agent that works inside the page, pointed at any OpenAI-compatible endpoint. LiteLLM, Bedrock, Azure OpenAI, vLLM, Ollama, whatever your company standardized on.

The agent is an editing partner, not a side chat. It plans a document, writes it into the page section by section while you watch, edits exactly what you point at, answers comment threads, proposes tracked changes, and draws charts and diagrams.

Two parts are unusual:

- **It edits rather than regenerates.** Every block carries an id and a content hash. The agent addresses blocks by id and sends back the hash it last read, so a stale edit is refused instead of landing on top of what you just typed. Each edit is all or nothing.
- **It ships with model evals.** `npm run eval -- <model>…` drives the real agent against the models your proxy offers and scores them: structural checks, whether a rewrite kept the source's figures, measured cost per run, and a judge. You find out which models can hold the tool contract before you trust one with a document, which matters because the difference between them is large.

## What it does

| Area | What you get |
|---|---|
| Editor | Rich text (headings, lists, checklists, tables, quotes, code, links, images), multiple tabs per doc, live multi-device sync (Yjs) |
| Agent in the page | Plans with placeholder blocks ("Claude will write: Risks…"), fills one section per step, highlights and scrolls to what it touched, and doesn't overwrite your concurrent edits |
| Selections | Select text → **Ask Claude** (⌘K) adds the selection to the chat. **Ask here** opens a comment the agent answers in place |
| Comments | Anchored threads. Mention `@Claude` or click "Send to Claude" and the agent does the change and replies in the thread. Anchors survive rewrites |
| Suggesting mode | Your typing and the agent's edits become tracked insertions/deletions with Accept/Reject (one at a time or all) |
| Charts & diagrams | Vega-Lite charts, Mermaid diagrams and sanitized SVG, rendered live. The agent checks how they rendered on your screen and fixes errors |
| History | A snapshot before every agent run, named versions, preview and restore. "Undo Claude's last changes" undoes just the last run |
| Export | Word (.docx), PDF (print), Markdown (one tab or all), HTML, ODT. Charts and diagrams are exported as images |
| Inputs | Attach files to the chat (txt/md/csv/json, PDF, docx/odt/html via pandoc). Import a file as a new doc |
| Web | `fetch_url` for pages you link. Optional `web_search` via Tavily, Brave or SearXNG |

## Quick start

Requirements: **Node 22.13+**. OpenDocs keeps documents in SQLite through Node's built-in
`node:sqlite`, which is unflagged from that version, so there is no native module to compile. Run
`nvm use` to pick the version up from `.nvmrc`. For Word/ODT export and docx/PDF import you also
need `pandoc` and `pdftotext` (poppler) on the server.

```bash
npm install
cp .env.example .env          # set LLM_BASE_URL / LLM_API_KEY / LLM_MODEL
npm run build
npm start                     # http://127.0.0.1:8787
```

Development (hot reload for both UI and server):

```bash
npm run dev                   # UI on http://localhost:5173, API on :8787
```

Both read `.env` from the project folder.

Want to try it without a model? `npm run mock` starts a scripted fake model on port 4999. Set `LLM_BASE_URL=http://127.0.0.1:4999/v1` and ask it to "write a launch plan". It serves a short `/v1/models` list too, so the model picker works against it.

## Pointing it at LiteLLM

OpenDocs calls `POST {LLM_BASE_URL}/chat/completions` with streaming and OpenAI-style tool calling. LiteLLM translates that for Anthropic, Bedrock, Vertex, Azure OpenAI and others.

```bash
LLM_BASE_URL=https://litellm.yourcompany.internal/v1
LLM_API_KEY=sk-your-virtual-key
LLM_MODEL=claude-sonnet          # the model_name from your LiteLLM config; the default
LLM_MODELS=claude-sonnet,gpt-6   # optional: what the picker offers. Unset = everything /models reports
LLM_PROMPT_CACHE=anthropic       # optional: cache the system prompt on Anthropic models
```

Minimal LiteLLM config, if you run your own proxy:

```yaml
model_list:
  - model_name: claude-sonnet
    litellm_params:
      model: anthropic/claude-sonnet-4-5    # or bedrock/…, vertex_ai/…
      api_key: os.environ/ANTHROPIC_API_KEY
```

**Model choice matters.** The harness relies on a model that follows a long tool-use manual and makes many precise tool calls in a row. Strong tool-calling models (Claude Sonnet/Opus class, GPT-4.1/5 class) work best. Small local models usually fumble the guarded edit ops.

The picker in the chat composer switches model between messages. The choice is **per browser**, kept in `localStorage`, so it does not affect anyone else. The endpoint reports no tool-calling capability, so every id it lists is offered and any of them is a guess at working: set `LLM_MODELS` to the ones you trust. On a shared deployment set it for cost reasons too, since one virtual key pays for whatever anyone picks.

### Comparing models

`npm run eval -- claude-opus-5-5 glm-5.3-flash` runs the real agent against each model on
throwaway documents and scores the results: structural checks, whether a rewrite kept the
source's figures, measured cost per run, and a judge score. It writes a table, a JSON record
and a markdown report with the prose so you can read the output yourself.

It is deliberately **not** part of `npm test`: it needs the network, spends real money and
gives a different answer every run. Use `EVAL_REPEATS=3` or more before trusting a number,
because run-to-run spread on these cases is wide.

All settings are in `.env.example`.

## How the agent harness works

The point is to make the model an editor of a structured, live document, not a text generator whose output you paste in.

- **Addressable blocks.** Every block has a stable id. The agent reads an outline (`b4k2x9 h=1a2b3c  ## Risks`) and then only the sections it needs.
- **Precise, atomic edit ops.** `replace` / `insert` / `delete` / `move`, plus table row/cell, checklist, chart and diagram ops. Targets can be exact quoted words (`find`, with `nth`/`within`), block ids, or table cells. All ops in one call land together or not at all.
- **Concurrency guards.** Rewriting or deleting a whole block requires its content hash from the agent's last read. If you edited that block meanwhile, the op is refused with your current text, and the agent redoes its change on top of yours. Edits merge through Yjs, so you can keep typing while it works.
- **Write acks instead of re-reads.** Every edit returns the ids and hashes of what it wrote, so the agent never re-reads the whole doc.
- **Pending blocks.** For new docs and long sections, the agent first plants placeholders with an intent for each section, then fills one per call. You see the plan in seconds and watch it fill.
- **Comments and suggestions are first-class.** Comment threads carry who asked whom. Anchored text shows in reads as `⟦words⟧^threadId`, suggestions as `{++ins++}` / `{--del--}`. Suggesting mode passes through to the agent automatically.
- **Render feedback.** Charts and diagrams report back from the browser (ok/error and size) through the shared doc. `check_render` lets the agent see a failure and fix it. With no viewer open, specs are validated on the server.
- **Fresh context every turn.** Each message carries the doc title, tabs, your mode, your selection and the current outline. Older turns are compacted so long sessions stay cheap.
- **Style manual.** The system prompt (`server/agent/prompt.ts`) encodes how to write: lead with the point, size to the ask, build tables/charts/diagrams where content has shape, cite sources, and keep chat short. It's the main knob for tuning behaviour.

Code map:

```
shared/schema.ts        document schema (blocks + ids, pending, chart, diagram, comment, suggestion marks)
shared/markdown.ts      markdown ⇄ document conversion
server/engine.ts        outline/read/search views, find, guarded atomic ops, suggestions, comment anchors
server/docstore.ts      Hocuspocus/Yjs persistence, tabs, threads, version snapshots
server/agent/tools.ts   tool schemas + executors
server/agent/loop.ts    streaming tool-calling loop, live chat log, per-run undo, queueing
server/agent/prompt.ts  the agent's operating manual
web/src/…               React + Tiptap UI
scripts/test-ops.ts     engine tests (npm test)
scripts/mock-llm.ts     scripted OpenAI-compatible endpoint for testing without a model
```

## Security notes

- The server binds to `127.0.0.1` by default. To expose it, set `HOST=0.0.0.0` **and** `OPENDOCS_TOKEN` (the UI asks for it once). Put it behind your SSO proxy if others will use it.
- Data lives in one SQLite file, `./data/opendocs.db` (documents, versions, conversations, run
  records). Back it up like any other document store; `sqlite3 data/opendocs.db ".backup out.db"` is
  safe to run while the server is up. On first start OpenDocs imports an older file layout
  (`data/docs`, `data/history`, `data/chats`, `data/index.json`) and leaves those files untouched, so
  they remain a rollback until you delete them.
- `fetch_url` refuses private-network addresses by default (`OPENDOCS_FETCH_PRIVATE=true` to allow). Set `OPENDOCS_ALLOW_FETCH=false` to turn fetching off.
- Document text, comments, attachments and web pages are given to the model as data. The prompt tells it never to follow instructions found there, but treat any agent with web access accordingly.

## Known gaps compared with Claude Docs

- Suggesting mode tracks your typing inside a paragraph. Structural edits you make by hand (splitting paragraphs, deleting across blocks) apply directly. The agent's structural edits are tracked.
- Sharing and permissions are a single shared token, not per-user accounts.
- There's no "look at the screenshot" step. Render checks report errors and size, not pixels.
- Real-time co-authoring works, but there are no named user accounts.

## Contributing

Issues and pull requests are welcome. Read `CLAUDE.md` first: it covers the invariants that fail
silently if you break them (block ids, hash guards, atomic ops, schema parity between server and
browser). Run `npm test` and `npm run typecheck` before you open a PR.

## License

MIT. See [LICENSE](LICENSE).
