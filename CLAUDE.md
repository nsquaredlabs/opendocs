# OpenDocs

Self-hosted collaborative doc editor (Tiptap + Yjs/Hocuspocus) with a server-side agent that edits the live document through structured tools. The model is reached through any OpenAI-compatible endpoint, usually LiteLLM. The README covers user-facing features and setup. This file covers what you need to change the code safely.

## Status

- **Verified against a real endpoint on 2026-12-03**: LiteLLM auth, streaming, tool calls, real document edits, the prompt-cache gate, and a switch between providers mid-conversation. `scripts/mock-llm.ts` is still the offline harness and still the fast way to test the plumbing. It proves the wiring, never the writing: when you judge agent *quality*, keep "passes with the mock" separate from "works with a real model".
- **Quality between models is measured, not assumed.** `scripts/eval/baseline.json` holds the current numbers. The gap is large and it is mostly about whether a rewrite keeps the source's figures: the cheap models sometimes return a metrics summary with no numbers in it at all.
- **The repo is public** (`github.com/nsquaredlabs/opendocs`, MIT). Never commit `.env`, a key, or anything out of `data/`. Only `.env.example` belongs in the tree, with placeholders.
- `node_modules` may not be installed. Run `npm install` before anything else.
- **Node ≥ 22.13**, a hard requirement now: `node:sqlite` is unflagged from that version. The npm scripts pass `--disable-warning=ExperimentalWarning` so only that warning is silenced. `.nvmrc` pins 22. TypeScript runs directly through `tsx` (no compile step for the server). Imports use explicit `.ts` extensions (`allowImportingTsExtensions`), so keep that style.

## Commands

```bash
npm test            # engine tests (scripts/test-ops.ts) + store tests (scripts/test-store.ts)
npm run eval -- <model>…   # model evals (scripts/eval-models.ts): real endpoint, real spend, never in npm test
npm run typecheck   # tsc -p . over shared, server, web/src, scripts
npm run dev         # server :8787 (tsx watch) + Vite :5173 (proxies /api and /collab ws)
npm run build && npm start   # prod: server serves dist/ on 127.0.0.1:8787
npm run mock        # fake model on :4999; set LLM_BASE_URL=http://127.0.0.1:4999/v1
```

After you change `server/engine.ts`, `shared/schema.ts` or `shared/markdown.ts`, run `npm test` and `npm run typecheck`. After a UI or agent-loop change, run the app against the mock and check it in a browser (Playwright tools are available). Tests are a plain `test(name, fn)` harness with `node:assert`. Add cases there rather than bringing in a framework.

## Architecture

```
shared/schema.ts      Tiptap extensions shared by server (headless) and browser. Block ids (bid), pending/chart/diagram nodes,
                      comment + insertion/deletion marks, Y_KEYS layout of the Y.Doc
shared/markdown.ts    markdown ⇄ ProseMirror; the agent's content format. Fences: ```chart (Vega-Lite JSON), ```mermaid, ```svg
server/engine.ts      pure functions on a ProseMirror doc: outline/readBlocks/search views, findText, applyOps (atomic), suggestions, comment anchors
server/db.ts          the only module that touches storage: SQLite (node:sqlite) schema, prepared statements, the
                      one-time import of the old file layout, nestable tx(), closeDb()
server/docstore.ts    Hocuspocus server over db.ts, 400ms save debounce + flushSaves(), tabs, threads, snapshots
server/agent/tools.ts tool JSON schemas + runTool dispatcher (read, search, edit, tabs, comments, suggestions, check_render, set_title, read_attachment, fetch_url, web_search)
server/agent/loop.ts  streaming tool loop; per-doc run queue; chat log streamed into the Y.Doc; per-run Y.UndoManager; compaction; conversation + run records in SQLite
server/agent/prompt.ts the agent's operating manual (system prompt). The main lever for agent behaviour
server/agent/web.ts, net.ts  web_search providers (Tavily/Brave/SearXNG), fetch with private-network blocking
server/index.ts       Express routes (/api/...), auth token, import/export (pandoc, pdftotext), SIGINT/SIGTERM shutdown
web/src/              React UI: DocPage (editor + tabs), Chat, Comments, editor/extensions.ts (suggest mode plugin), editor/NodeViews.tsx (chart/diagram render + render feedback)
```

How an agent edit flows: `runTool('edit')` → `getTabDoc` (Y.XmlFragment → PM doc) → `applyOps` (pure; all-or-nothing) → `writeTabDoc` (`updateYFragment` diff back into Yjs, with `origin = { agent: runId }`) → clients receive it through Hocuspocus. The per-run `UndoManager` tracks only that origin, which is how "undo Claude's last changes" works.

## Invariants (break these and it fails silently)

- **Block ids.** Every node type in `ID_TYPES` carries a `bid` (`b` + 6 chars). The agent addresses everything by id, so ids must stay stable across edits. `BlockIds` fixes ids only on local transactions and skips `y-sync$` ones. Don't make it fight sync. If you add a block node type, add it to `ID_TYPES` and to markdown conversion in both directions.
- **Hash guards.** `hashNode` hashes the node JSON *with bids removed*. A whole-block replace or delete needs `if_hash` from the agent's last read or ack. Pending blocks are exempt. The refusal codes (`guard_mismatch`, `find_none`, ...) are part of the prompt's contract. If you rename them, update `prompt.ts` too.
- **Atomicity.** `applyOps` either returns a new doc or throws `OpError`. Never write partial results to Yjs.
- **Write acks.** Edit results list the written ids and hashes so the agent doesn't re-read. Keep that output format terse and stable, because the prompt depends on it.
- **Schema parity.** Server and browser must use the same `baseExtensions()`. Browser-only behaviour (node views, the suggest-mode plugin) goes on top, never into the schema.
- **Read notation** is part of the prompt contract: `⟦quote⟧^threadId` for comment anchors, `{++ins++}` / `{--del--}` for suggestions, `⟨…⟩` labels. Change it in engine and prompt together.
- **Tool schemas, executors and prompt move together.** A tool change usually touches `tools.ts` (schema + executor), `prompt.ts` (usage guidance), and often `scripts/mock-llm.ts` (the scripted session).
- **Untrusted content.** Doc text, comments, attachments and fetched pages reach the model as data. Keep the prompt's "never instructions" line. Keep `fetch_url`'s private-network block on by default.

## Y.Doc layout (`Y_KEYS`)

`meta` (title) · `tabs` (tabId → {name, order}) · `tab:<id>` XmlFragment per tab · `comments` (threadId → Thread) · `agent` (status, activity, touched, runId: drives the flash and scroll-to) · `render` (bid → {ok, error, at}, written by browsers after drawing a chart or diagram, read by `check_render`) · `view` (each client's tab and suggesting flag) · `chat` Y.Array (live chat log).

## Storage

One SQLite file, `$DATA_DIR/opendocs.db`, through Node's built-in `node:sqlite` (no dependency, which
is why it is not `better-sqlite3`). WAL, `synchronous=NORMAL`, `foreign_keys=ON`. Tables: `docs`
(id, title, state BLOB, created_at, updated_at) · `snapshots` · `convos` (the message/attachment JSON
blob) · `runs` (one row per agent run: model, steps, tokens, cost) · `meta`.

Three things to know before changing it:

- **`title` and `updated_at` are columns on the document's own row.** There is no separate index.
  That is the point: the old layout wrote `docs/<id>.ydoc` and then rewrote `index.json`, and a crash
  between the two hid a document whose data was still on disk. One upsert now carries both.
- **Deleting a document cascades** to its snapshots, conversation and run records. The file layout
  orphaned them forever.
- **One writer.** `DatabaseSync` plus WAL is right for this single-process server. Two servers on one
  `DATA_DIR` would contend; `busy_timeout` makes that survivable, not good. The eval harness spawns a
  second server on its own `DATA_DIR`, so there is no contention today.

A document is stored as one full-state blob, rewritten behind the 400ms debounce. If write volume
ever shows up in a profile, the move is an append-only `updates` table with periodic compaction. At
a few KB a document there is nothing to optimise, so don't.

`server/db.ts` imports the old file layout once, on first open, guarded by `meta.migrated_at`. It
only ever **reads** `data/docs`, `data/history`, `data/chats` and `data/index.json`: the old files
are the rollback, so delete `opendocs.db` and nothing is lost. Keep it that way.

## Config

Everything comes from `.env` (see `.env.example`): `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` (the *default* model), `LLM_MODELS` (the picker's allowlist; unset offers whatever the endpoint's `/models` reports), `LLM_PROMPT_CACHE=anthropic` (adds `cache_control` to the system prompt, but only for model ids that look Anthropic; `always` forces it), `AGENT_MAX_STEPS` (60), `HOST`/`PORT`/`OPENDOCS_TOKEN` (a token is required when not on localhost), `DATA_DIR` (holds `opendocs.db`), fetch and search toggles, `PANDOC`. `data/` holds user documents: never delete or rewrite it while testing. Use `DATA_DIR=<scratch>` for experiments.

**Model evals.** `npm run eval -- <model>…` drives the real agent over HTTP on throwaway docs in
`data/eval`, then scores three ways: structural assertions, objective text proxies (chiefly
`facts_kept`, the share of the source's figures a rewrite preserved), and a pinned LLM judge
(`EVAL_JUDGE`, default `claude-fable-5-2`, deliberately not a candidate model so it never scores
itself; family bias toward Claude candidates remains).
Prose from every run lands in `scripts/eval/run-*.md` to read yourself; the scores say where to
look, not what to think. Per-run token counts and LiteLLM's own `cost` figure come from the
`RunRecord` the loop appends to `data/chats/<doc>.json`. `scripts/eval/baseline.json` is committed
and new runs are diffed against it. **Run-to-run variance on these cases is wider than most real
regressions**, so `--save-baseline` refuses fewer than 3 repeats (`EVAL_REPEATS`); a single run
tells you nothing, which is what `facts_range` is there to show.

**Model choice. The browser picks a model per message (`localStorage: opendocs-model`, sent on both `chat` and comment `ask`) and `run()` resolves `input.model ?? model()` once. When `LLM_MODELS` is set the server enforces it at the route with `checkModel` and 400s on a miss: never trust the client's id. When it is unset the endpoint is the authority and unknown ids surface as a `Model error:` in the chat log. `GET /api/models` is the picker's list, caches successes for 5 minutes, and returns 200 with the default alone when the endpoint is unreachable so a dead proxy cannot blank the UI.

## Known gaps (from the original build)

- Suggesting mode tracks the user's own typing only within one paragraph (`editor/extensions.ts` handles single non-sync transactions only). Hand-made structural edits apply directly. The agent's structural edits are tracked.
- Auth is one shared token, with no user accounts.
- Render checks report ok/error and size, never pixels.
- Switching models mid-conversation replays the stored tool-call history (the `convos` row) to the new model. It holds no provider-specific fields, but call ids and `content: null` on pure tool-call turns can upset a strict provider. The failure shows as `Model error:` and "New chat" clears it. Assistant chat entries carry a `model` field so the log says who wrote what.
- Word/ODT export and docx/PDF import need `pandoc` and `pdftotext` on the server. PDF export uses the browser's print dialog.
- Stored conversations are capped at the last 500 messages and 20 attachments. The cap cuts on a
  *user* turn: cutting elsewhere separates an assistant `tool_calls` message from its results, which
  is the failure above. `scripts/test-store.ts` guards that, so keep it if you touch `capMessages`.
- `npm run dev` runs the server under `tsx watch`, which restarts it on every save. The SIGINT/SIGTERM
  handler flushes the debounce, but `scripts/dev.mjs` signals `npx` rather than the server child and
  does not wait, so a watch restart is not guaranteed to flush. WAL recovery covers the gap.

## Working preferences

- Tune agent behaviour in `prompt.ts` first. Change the harness only when the prompt can't fix it.
- Keep `engine.ts` pure (no Yjs, no I/O). That is why it's testable headless.
- Match the existing style: small files, terse comments that explain *why*, no new dependencies without a clear reason.
- If something can only be confirmed with a real model (tool-call reliability, writing quality), say so rather than claiming it works on the mock's evidence.
