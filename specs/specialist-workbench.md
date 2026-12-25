# Specialist workbench (rows 2727-2744)

Settings → Model library → **Specialists** gives the pure quality-gate libraries a reachable surface:

- **Quality gates** (2727-2744): fail-closed identification, number guard and number trace, judged scoreboard, judge agreement, anchors, pooled operating point, three-arm blind panel, checkpoint guard, completion-length gate, source ledger, cost cap, deterministic-first routing, resident pool and time budget, rejection-sampling SFT, windowed extraction, paired-draw discipline.

Each tool is a registry entry in `packages/shared/src/specialist-workbench.ts`: editable JSON in, the library's result out. Nothing calls a model or the network. Limits and records are user data; samples are illustrative. The last input per tool is remembered in the renderer profile only.

Row 2741 is also written by the Local Host itself: for every finished turn of a local project (`turn.completed` or `turn.failed`, remote tasks skipped) `createTurnRoutingLog` appends one line to the same file, with `path` `error` for a failed turn, `tool-agent-loop` when the reply used a tool, `model` when it answered in text and `deterministic` when no model text was produced, the user prompt truncated to 200 characters, the latency from the prompt to the turn's end, `sessionId` and the final phase; no full prompt or credential is stored and a failure to read or write never affects the turn. The Specialists tab shows the same file. It is also the one stateful surface of the tab: each run of the routing tool appends one line to `<data root>/logs/routing-log.jsonl` through Main (`PlatformChannels.SpecialistRouting`, validated: known path, string query, finite latency) and the tab reads the newest lines back. The log is local, rotating, never breaks a reply, and stores a truncated query only.

Row 2738 gains an optional `confirmAmount`: a call above the cap runs only when the confirmation is at least the estimate.

Simulated stand-ins (stated in each tool's help): the routing model, the extraction generator and the SFT sampler are deterministic stubs; the libraries they exercise are the real ones. Wiring these gates into the chat answer path is not part of this change.

## Factory tools (rows 2718-2724)

Settings → Model library → **Specialists** → **Quality gates** also carries the verified-specialist factory
(`packages/shared/src/specialist-factory-tools.ts`), each entry running the real library on editable JSON:

- **Audited gate (2718)**: runs the gate on the gold good/bad set, records the false-positive and false-negative
  rates, then keeps training examples and picks a best-of-N answer with the audited gate. A second, leaky gold set
  shows both calls refused with the library's reason.
- **Difficulty band (2719)**: runs the verifier on k supplied base-model answers per question, keeps the questions
  whose pass rate is inside the chosen band and shows the band receipt (total, kept, too easy, too hard). The result
  names the answer source; the tool does not sample the model itself.
- **Composite verifier (2720)**: fits one weight per gate on the gold set, reports the composite against every single
  gate, exports the judge as plain JSON and reloads it to score the sample answers.
- **Round guard (2721)**: runs the round ledger; rounds 1-3 start, round 4 is refused when the previous round added no
  external information, and a second ledger shows round 4 starting after rounds that added real data, teacher answers
  and tool results.
- **Answer status (2723)**: labels a domain answer with its canon gate and shows the text a user sees; a failed or
  unverifiable answer never carries `Status: verified`.
- **Domain canon packs (2724)**: lists the nine built-in packs with the gold-set audit of every gate and enables one,
  showing its heritage prompt, audit result and fixed task set.

The measured before/after for the canon packs and the steering direction remain the recorded engine/MLX runs; the
workbench exposes the factory primitives, not a new training loop.

## Executed
- `node --import tsx --test test/specialist-workbench.rows2727-2744.test.ts` (packages/shared): every row has a tool, samples run, key claims hold.
- Real-app fixture `tests/fixtures/specialists-real-app.rows2727-2744.mjs` (see receipt).

## Not run
- A real local model behind the routing, extraction or SFT tools; chat-time number guard.

## Tools that consult the configured model (rows 2739, 2743)

The tab passes each tool a context whose `askModel` sends one prompt through `IOrvletAgentService.generateWorkspaceText` with the project's configured model (a selector in the tab lists the configured models, the preferred one first, each with its reasoning level; no project or no model means no `askModel`). The routing tool (`useConfiguredModel: true`) consults it only for an ambiguous request, under `budgetMs`, falling back to the deterministic answer on timeout, failure or the kill switch; the extraction tool generates each window's records with it. Without `useConfiguredModel` both keep their offline stand-ins, and every result names its `modelSource`. A request for the configured model without a project or model is refused with a message.
