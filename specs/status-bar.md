# Task status bar, loaded models and the model request monitor

## Goal

A slim status bar under the open task shows live facts about the task's model use and the local
models held in memory, with items the user chooses. From it the user opens a monitor of every
model request of the task and unloads resident local models without going to Settings.

Design references: Hermes' desktop status bar (tokens/s, cache hit rate, customizable items),
Unsloth's loaded-models indicator and API monitor overlay. No code was copied.

## Ownership

- Data owners are unchanged: the agent owns request facts (`session/debug`, in memory,
  `specs/request-timing.md`) and the redacted request copies (`specs/request-inspector.md`);
  Main owns the Orvlet Engine; the Host's local runtime operations own probes and unloads
  (`specs/provider-neutral-models.md`). The bar only reads through existing services and sends the
  user's commands.
- The item choice is a per-profile UI preference in local storage (`orvlet.statusBar.v1`), one
  snapshot per window; other windows follow through the `storage` event (no broadcast loop).

## Bar

Shown at the bottom of the window's content column across every destination (conversation, code, full-page tools, Models, and Settings), below the conversation, the side pane, settings host, and the terminal drawer (council round 2 & 6: it never floats between the composer and the terminal; its `1px` top hairline is the only rule in the bottom band, since the sidebar footer beside it draws none). Per-task inference items (`speed`, `cache`, `requests`, task `cost`) scope to the active workspace task surface (Chat/Code); full-page tools (`Work chat`, `Studio`, `Rooms`, `Schedules`, `Plugins`) and `Settings`/`Models` show only global status (`Background`, loaded engine model with `RAM` footprint qualification, `Presentation mode`, and `Customize`). It is one quiet line: regular-weight `text-ui-sm` text (13px at the default size) in the subtle foreground, no per-item icons, with adjacent items separated by `12px` gaps (`gap-3`) and no vertical rules; the loaded model's `Engine` footprint follows its name after a small gap. Non-interactive metric readouts (`speed`, `cache`) remain static text without hover pills; interactive triggers (`background`, `requests`, `models`, `cost`, `Customize`) use hover surfaces.
Items, left to right, each on by default and each can be turned off:

| Item | Shows | Source |
| --- | --- | --- |
| `speed` | Output tokens per second of the task's latest main-turn request (`—` before one); the title adds time to first token | `session/debug` rounds |
| `cache` | Prompt cache hit rate over the task's main-turn requests (`—` when the provider reports none) | `session/debug` cache |
| `requests` | Number of model requests of the task since the agent started, and how many are running; opens the monitor | `session/debug` network entries |
| `models` | The Orvlet Engine's loaded chat model, or "No model loaded"; opens the loaded models popover | Main's engine state |
| `cost` | The task's recorded cost (`—` without a price, `specs/model-cost-and-budgets.md`) | task usage |
| `extensions` | Extension widgets (`specs/extensions.md`, "Widgets"); hidden when the workspace has none; a popover shows each widget | the workspace host, `extensions/widgets` |

- A metric without a value yet (`speed` before a measured request, `cache` without a reported
  rate, `cost` without a price) is left out of the bar instead of showing `—`; it appears when its
  value arrives. With no model loaded, `models` shows only its icon (accessible name and title "No
  model loaded") and still opens the popover. The item choice itself is unchanged.
- `session/debug` is read every 2 seconds while the bar shows `speed`, `cache` or `requests` and
  the window is visible; it asks only an agent that is already running and never starts one. It is
  also read at once when the open task's phase in the live sessions index changes (it starts, stops,
  finishes, fails or is interrupted), so a request the turn ended is not shown as running for up to
  another 2 seconds next to a Stopped or Interrupted turn. Tasks are matched by workspace identity
  (`workspaceIdentity?.trim() || workspacePath`) and task id; a remote and a local task never match
  because their paths do.
- The engine state is read when the bar mounts, when the task's completed request count changes,
  and when the popover opens. Reading Main's state never starts the engine.
- The cost is re-read when the task's completed request count changes.
- The **Customize** button at the end of the bar opens a menu with a checkbox per item and **Reset
  to default**. With every item off, only the Customize button remains.

## Loaded models popover

- Opening it is the user's request to look: it reads Main's engine state and probes the local
  runtimes on this Mac and the local network exactly like Settings → Local models (the default
  loopback ports plus the base URLs of saved local providers; `listLocalRuntimes`). Nothing is
  probed on a timer or at startup.
- Lists every model reported as loaded: the Orvlet Engine's chat model (with its memory and
  context), embedding model and image model, and each runtime model with `loaded: true` (with its
  memory and idle expiry when reported).
- **Unload** per row: the engine's chat model through Main's `unload`; a runtime model through
  `unloadLocalModel` when the runtime's driver supports unloading (Ollama `keep_alive: 0`, LM Studio,
  llama.cpp router), otherwise the row says the runtime unloads models itself. After an unload the
  list is read again. Failures are shown in the popover; nothing retries.
- **Local models settings** opens Settings → Local models.

## Model request monitor

A dialog over the workspace, "Model requests — <task title>", refreshed every second while open
(the same `session/debug` read):

- One row per model request id of the task (latest first, the last 100 status events of the task
  as kept by the agent): status (Running, Completed, Failed, Retrying, Stalled), purpose
  (`querySource`: agent step, title, compaction, …), provider and model, attempt `n/N`, HTTP status,
  duration, and for completed main-turn requests the tokens in/out, time to first token and
  tokens per second.
- Selecting a row shows its details: base URL, the last status message, response headers count
  and **Show request**, which reads the redacted request as sent from the agent's memory
  (`session/lastModelRequest` with `requestId`, below). A request that is no longer kept says "This
  request is no longer in the agent's memory."
- Nothing is written to disk or sent anywhere.

## Request history in the inspector

`specs/request-inspector.md` keeps, in addition to its two slots, the latest 20 captured requests
of each session keyed by the runner's request id (the attempt's id from the runner scope), within a
64 MiB budget of body text across all sessions (the oldest are dropped first). `session/lastModelRequest`
takes an optional `requestId`: with it, the answer is that request from the history or `null`;
without it, the answer is unchanged. Redaction is unchanged (it happens at capture).

## Verification

- `packages/ui/test/workspaceStatusBar.test.ts`: item preference parsing and defaults (unknown
  items dropped, reset), the item values from a `session/debug` snapshot (speed of the latest
  round, hit rate, request and running counts), the open task's phase key (workspace identity and
  task id, remote and local kept apart), the monitor rows grouped by request id with their
  status and the merged round numbers, and the loaded-model list (engine chat, embedding and
  image models; runtime models with `loaded`; which rows can be unloaded).
- `packages/ui/test/sessionDebugRefresh.test.tsx`: a changed refresh key re-reads `session/debug`
  at once instead of waiting for the next interval, and an unchanged one does not.
- `apps/orvlet-cli/packages/bootstrap/test/v4-interrupted-resume.test.ts`: after Stop, after a
  sleep stop, and after Stop during a stream that went silent, no request of the task is still
  counted as running by the bar's rule.
- `apps/orvlet-cli/packages/adapters/test/last-model-request.test.ts`: the history keeps the
  latest 20 per session with the runner's request id, the byte budget evicts the oldest, and a
  lookup by request id finds it.
- `apps/orvlet-cli/packages/bootstrap/test/v4-request-timing.test.ts`: after a real turn against
  the scripted model on 127.0.0.1, `session/lastModelRequest` with the round's `requestId` returns
  that request.
