# Orvlet Engine: load progress and load cancellation

Status: implemented 2026-10-06 (`docs/research/bionic-feature-opportunities.md`, item 2).

Clean-room: this feature was designed from observed behaviour only (a JIT load reports that it started, that
another model was unloaded to make room, a 0–1 progress value and success or failure, and it can be
cancelled). No code, schema text or wording was taken from the researched application.

## Goal

A chat model load can take seconds to minutes. Before this change a just-in-time (JIT) load simply blocked the
request that caused it, and the desktop showed only "Loading <model>…". The engine now reports each load as a
sequence of typed events to Main (and from there to Settings → Local models and the menu bar extra), and,
when a streaming chat request opts in, to the waiting request itself. A load can be cancelled.

## Load events

Every chat-model load that `EngineModelHost` starts (control `load`, a JIT load by a loopback request, a
preset or adapter reload, a chat-template reload) has a random `loadId` and emits, in order:

| `phase` | When | Extra fields |
| --- | --- | --- |
| `started` | after the model is admitted (found, signature trusted, kind `chat`) and before any weights are read | `format` (`mlx` or `gguf`), `weightsBytes` |
| `evicting` | each time the memory governor refuses the load and the least-recently-used idle resident slot is unloaded to make room | `evictedModel` |
| `progress` | while weights load; at most 4 times a second and only when the value rose by at least 0.01 | `fraction` (0–1), `estimated` |
| `succeeded` | the slot is resident and selected | `seconds` |
| `failed` | the load threw | `error {code, message}` |
| `cancelled` | the load was cancelled (below) | `error {code: "load_cancelled", message}` |

Exactly one terminal event (`succeeded`, `failed` or `cancelled`) ends every `loadId`. Loads that change nothing
(the model is already resident with the same settings) emit nothing. In-place adapter swaps emit nothing.

`fraction` sources, never fabricated:

- **GGUF**: llama.cpp's own model-load progress callback (`llama_model_params.progress_callback`), which reports
  the share of tensor data loaded. `estimated: false`.
- **MLX**: the growth of the engine's physical footprint (`task_vm_info.phys_footprint`, sampled every 250 ms)
  over the model's weight bytes, capped at 0.99 until the load returns. MLX reads safetensors itself and has no
  per-byte callback, so this is an estimate and is labelled `estimated: true`. When the footprint cannot be read
  no `progress` event is sent and the UI shows an indeterminate bar.

`succeeded` implies 1.0; no synthetic `progress 1.0` is sent.

## Control channel

- engine → Main: `event` `loadProgress` `{loadProgress: {loadId, model, phase, at, format?, weightsBytes?,
  evictedModel?, fraction?, estimated?, seconds?, error?}}`. `at` is milliseconds since 1970. Validated by
  `orvletEngineLoadProgressSchema` (`packages/shared/src/orvlet-engine.ts`) and `EngineLoadProgress`
  (Swift, `Codable`).
- Main → engine: request `cancelLoad {model?}` → `{cancelled: boolean, model?: string}`. Without `model` it
  cancels the load in progress; with `model` only when that model is loading. It is answered at once and never
  waits for a turn (the load holds the exclusive turn). `cancelled: false` when nothing matched.
- `ready` lists the capability `load-progress`. Main sends `cancelLoad` only to an engine that lists it, and
  otherwise answers "This engine cannot cancel a load." without contacting the engine.

## Cancellation

- `cancelLoad` cancels the Swift task that runs the load. GGUF cancels inside llama.cpp through the existing
  `lab_gguf_control` flag (the progress callback returns false). MLX cannot interrupt a safetensors read: the
  load is dropped at its next cancellation checkpoint (after the weights are read, before the slot is
  admitted), its memory is released and nothing becomes resident.
- The request that owned the load (a control `load`, or the loopback request that triggered the JIT load) fails
  with `load_cancelled` ("The model load was cancelled."); the loopback API answers HTTP 409. Requests queued
  behind it are not failed: when their turn comes they load again (or find the model resident).
- A loopback request whose own task is cancelled while it is loading (an explicit
  `/v1/mtplx/cancel/{id}`, or a write to a streaming client that opted into load progress fails because the
  client disconnected) cancels its own load the same way. Other disconnects are observed only when the engine
  next writes to the client, as before.

## Main and the desktop

- `OrvletEngineSupervisorState.loadProgress` holds the latest event of the current engine generation. A
  `started`, `evicting` or terminal event is published to listeners at once; `progress` is coalesced to at most
  one notification a second (as downloads are); `state()` is always current. It is cleared when the engine
  process changes.
- Host operation `cancelLoad` (`orvletEngineOperationSchema`), port method `OrvletEnginePort.cancelLoad`, settings
  operation `cancelOrvletEngineLoad`.
- Settings → Local models, Orvlet Engine card: while a load runs it shows "Loading <model>", a `Progress` bar
  (determinate with the percentage, "about" when `estimated`; indeterminate before the first value), the last
  eviction ("Unloaded <model> to make room"), and **Cancel load**, which names the model it shows so a view
  read before a newer load never cancels that newer load. The card reads the engine state every 500 ms
  only while a load is in progress. A failed or cancelled load shows its message until the next load.
- The shared progress bar forwards its value to the accessible progress root: a determinate load
  reports `aria-valuenow` and its actual state, while an unknown load passes `null`, has no
  `aria-valuenow`, and keeps its full-width pulsing indicator. Visual fill and accessibility agree.
- Menu bar extra: the status line reads "Orvlet Engine: loading <model> (42%)" while a load reports a value.

## Waiting requests (loopback API)

- `POST /v1/chat/completions` with `stream: true` accepts the Orvlet extension `return_load_progress: true`
  (a boolean; without `stream: true` it is refused with 400). When the request must load its model, the event
  stream begins as soon as the load starts and carries chunks with an empty `choices` array and a `model_load`
  object `{phase, model, fraction?, estimated?, evicted_model?}` (snake case on the HTTP wire), before any text.
  A load failure after the stream began is reported as the stream's error frame, without `[DONE]`.
- When no load is needed nothing extra is sent and the response is byte-identical to one without the field.
- Other routes (Anthropic `/v1/messages`, the Ollama routes, `/api/v1/chat`) do not report load progress; the
  Ollama routes never load. `specs/lmstudio-stateful-chat.md` keeps its "model-load progress not exposed" note.

## Log

`model.loading` and `model.loaded`/`model.load_failed` stay. A cancelled load logs `model.load_cancelled`;
an eviction logs `model.evicted`. Progress values are not logged.

## Phase trace

`ORVLET_ENGINE_LOAD_TRACE=1` in the engine's environment writes one stderr line per load phase,
`orvlet-engine: load-trace <seconds> <phase> footprint=<bytes>`, with monotonic seconds since the
first mark of the process and the process's physical footprint (`phys_footprint`) at that mark: the catalog scan (`catalog.*`, including each catalog entry whose assessment took more than
20 ms), the host steps (`host.*`: catalog entry, signature admission, inspection, chat template,
engine load, signature re-admission) and the MLX steps (`mlx.*`: admission, residency tickets,
factory load, validation, cache status, phase pricing, context fit, adoption, pipeline warm). It is
off by default, local only, and names no prompt or credential; only model ids and local model paths
appear. It exists to measure where a load spends its time
(docs/parity-workstreams/receipts/engine-perf-20261024/load/).

## Not done

- A Main attached to a provider-host keeper or `orvlet engine up` daemon gets the events and can cancel,
  because the keeper relays its requests and events. The CLI's control connections
  (`specs/persistent-provider-hosts.md`) keep their method allowlist: `orvlet engine load` neither shows
  progress nor cancels.
- Embedding, image and speech model loads do not report progress.

## A load that never finishes is stopped (row 2469)

One model load has a limit (15 minutes). When the engine has not answered `load` by then, Main asks it to `cancelLoad` (5 second limit); when that is not acknowledged, Main stops the engine process, so a stuck load never stalls the engine or the loads queued behind it. The caller gets "Loading <model> took longer than N minutes and was stopped…" (ready for another try, or restarting). The failure is the load of that model on this engine; Orvlet does not blame another device. Tested with a fake engine process whose `load` times out (`tests/orvlet-engine-stuck-load-row2469.test.ts`), and with the real engine: Qwen3-8B-4bit was frozen with SIGSTOP after its load started, the 60 s fixture limit expired, Main called `cancelLoad` for `library/row2469/_root`, the stopped process did not answer, Main stopped it, and the caller got "Loading library/row2469/_root took longer than 1 minutes and was stopped. The engine is restarting; check that the model files are complete." (`docs/parity-workstreams/receipts/w162-20261102/row2469/receipt.json`).

## One load per request (row 2740)

The supervisor's `load` shares one in-flight load between callers that ask for the same model with the same context size and load options: the second caller gets the first one's result and the engine receives a single `load` request. A different model, context size or option is a different load, and a load asked for after the first one finished is a new request. Proven by `tests/orvlet-engine-load-coalesce-row2740.test.ts` (fake process) and `tests/fixtures/engine-load-coalesce-real-engine.row2740.mjs` (real Engine and Qwen3-8B-4bit; the counter wraps the real process and reads 1).
