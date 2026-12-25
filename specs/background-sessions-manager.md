# Background sessions manager (row 2769)

One management model over background sessions, in two places. It owns no session state and adds no start,
stop or lease path: every action goes through the path that already exists.

## Pure model

`packages/shared/src/background-sessions.ts`: `filterBackgroundSessions` (case-insensitive, every word of the
query must occur in the name, id or task text) and `resolveBackgroundSession` (exact id or name, then prefix,
then name fragment; more than one candidate at the first level that matches is refused as `ambiguous`, none is
`none`). Used by the pane and the CLI.

## Desktop: Background tasks pane (`specs/background-tasks.md`)

- State and list: the existing Running/Finished sections.
- Filter: a search box (shown when there are rows) filters by title or command text; no match says so.
- Peek: expanding a row shows the output tail (existing) without opening the output tab. Attach: Open output
  / Open agent / Open workflow (existing).
- Stop: existing `cancelBackgroundWork` / `cancelRun`. Remove: hides a finished row from this view (like Clear
  finished); nothing stored is deleted.
- Row actions (Stop, Restart, Remove, Open output, Copy command) live in the row's expanded panel: the
  disclosure is the peek, and a collapsed row shows no buttons.
- Restart: environment actions and dev servers restart through `IEnvironmentService.runAction` /
  `restartDevServer` (a new run). Finished shell commands, agents and workflows have no Host start path (the runtime
  starts them only from the agent's tool calls, under tool approval), so Restart sends the task's agent a normal
  `sendText` follow-up naming the command, agent or workflow to start again. Admission, mode and tool approvals are
  the same as for any user message; the pane submits no runtime facts. Running rows show no Restart (Stop first).

## CLI: `orvlet sessions`

Sessions are the runs of a running `orvlet serve` (Unix socket, owner token). `orvlet sessions list` with a
terminal on standard input, or any extra argument, prints `name<TAB>state<TAB>id<TAB>task`; with piped input it
keeps the JSON catalog of `specs/sdk-host-control.md`.

| Command | Server method |
| --- | --- |
| `list [--filter text] [--all]` | `runs.list`, `runs.events` (task text = first user message) |
| `peek <name>` | `runs.events`, last 5 log lines |
| `logs <name>` | `runs.events`, rendered |
| `attach <name>` | `runs.events` (log so far, then only events after the last seen, polled), `runs.list` for state; ends when the session is no longer starting or running (finished, failed or idle: an idle run waits for input and prints nothing more); never changes it |
| `stop <name>` | `runs.grant` then `runs.cancel` (live sessions only) |
| `respawn <name>` | `runs.close` (if live) then `runs.start` with the same agent, task, cwd, mode, environment |
| `rm <name>` | `runs.close` (the server has no delete; closed sessions are hidden unless `--all`) |

`<name>` is a partial name (`<agent>-<last 6 of the run id>`, an id prefix or a fragment). An ambiguous partial
name changes nothing and lists the candidates (exit 2). Grants are issued by the owner token; permissions, owner
routing and run limits are the server's.

## Verification

Executed: see `docs/parity-workstreams/receipts/p9-forge-20261030/row2769/README.md` and the 2026-11-11
re-proof `docs/parity-workstreams/receipts/row2769-20261111-coord/` (QA: `qa1/verdict.json`): a real
`orvlet serve` with two live runs driven through every CLI subcommand (`sessions list|peek|logs|attach|
stop|respawn|rm` by partial name; attach follows the live run and ends when the run stops), a real-app
Background tasks pane Restart of an environment action as a new run and Restart of a finished shell command
as an agent follow-up with the same command line, and unit coverage of the attach idle-end, dev-server,
agent and workflow restart paths.
Not run: a real-app Restart of a dev server (unit-tested path only).

## Orvlet+ (row 2776)

Three Host-side additions sit on the same manager; none adds a second session store.

- **Meaning search.** The Background tasks pane asks `IBackgroundSessionSearchService.search` with
  the agent rows it already shows (child session ids and titles). The Host reads each child
  transcript through the same read-only `readSessionMessages` path the subagent pane uses, embeds
  the query (`purpose: "query"`) and each transcript (`purpose: "document"`) through the Knowledge
  encoder, and ranks by cosine similarity. An encoder that is not on this Mac is refused with the
  Knowledge encoder's own message; a changed encoder identity during one request is refused. The
  pane filters to the matched agent rows and shows the number of matches. Transcript text never
  reaches the renderer or a remote endpoint; only session ids, scores and the local summary do.
- **Local summary for peek.** `summarize` builds an extractive summary on this Mac: the first user
  task, the latest assistant answer, and the message counts. It is a pure function
  (`packages/shared/src/background-session-summary.ts`) with no model and no network call. The
  expanded agent row shows it and its "made on this Mac; no network call" note.
- **Routed results.** A finished background agent's result is already delivered by the runtime as
  a `backgroundResult` continuation in the task that started it (`specs/background-tasks.md`,
  `specs/background-result-rounds.md`); the project that asked for the work receives it without a
  new routing store. The pane keeps that path unchanged. The pane also remembers the last 20 agent
  rows it saw with a child session (key, title, state, tokens), so a finished agent remains listed
  and searchable after the runtime drops its work summary; nothing is persisted.

Verification: `packages/shared/test/backgroundSessionSummary.row2776.test.ts`,
`packages/services/test/backgroundSessionSearch.row2776.test.ts`, and the real-app fixture
`tests/fixtures/background-session-search-real-app.row2776.mjs` (bundled Orvlet Engine with the
all-MiniLM encoder, two agent sessions, a meaning query, the local summary and a finished agent
result delivered to the task).
