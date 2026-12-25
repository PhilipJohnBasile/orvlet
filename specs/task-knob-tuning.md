# Tune every generation and context knob per model and task (row 2927)

Goal: for one model on one Mac, find the best value of every generation and context knob for each kind of work, save it as a preset, and have the composer apply the right preset automatically. Everything runs locally; nothing is uploaded (`specs/standalone-desktop.md`).

## Tasks and how they are scored

Five task kinds: **coding**, **chat**, **reasoning**, **tools**, **long documents**. Each is scored on the matching categories of the 40-task quality suite (`specs/engine-model-tuning.md`, "Quality suite", row 2307): coding = `code`, chat = `instruction`, reasoning = `math`, tools = `toolJSON`, long documents = `needle`. A candidate's score has three parts: the pass rate on those tasks, decode speed (tokens per second at the task's typical context) and peak memory.

## Knobs

| Knob | Values searched | Applies to | Safety |
|---|---|---|---|
| temperature, top_p, top_k, min_p | ladders around the model-card value (card value first) | all | quality |
| repetition and presence penalty | 1.0 to 1.2 and 0 to 1.0 | all | quality |
| max tokens | 512, 1024, 4096, 16000 (never above the context window) | all | quality |
| thinking on/off and thinking budget | off, 512, 2048, 8192 tokens | models that support thinking | quality |
| context length | 8K, 32K, the model's window (never above it) | long documents, coding | memory |
| KV precision and KV size | fp16, int8, int4; window sizes | MLX without attention sinks | numeric |
| prompt-cache retention | 5 min, 1 h | all | exact |
| draft depth and width | depth 1 to 3, width 1 to 2 (only when a draft or MTP head exists) | speed | exact for greedy |

Candidates are filtered by what the model supports before anything runs. A value the model rejects is recorded as `unsupported` and not retried.

## Search and acceptance

Per model and task, within a time budget (default 15 minutes, the user can lower it): measure the model-card defaults several times for the noise band; sweep each knob alone; merge the best compatible winners; confirm the merged preset with repeats. A preset is accepted only if its pass rate is not below the card defaults' by more than the noise band, and it uses at most 10 % more peak memory than the defaults. Among accepted candidates the choice is: highest pass rate beyond noise, otherwise the fastest at equal quality, otherwise the card defaults (nothing saved). A speed gain never costs quality.

## Presets and automatic application

A preset is saved per (model identity, task kind) in the Host's local store with the measured scores, the card-default scores it beat, the budget used, the engine version, and, when the search recorded them, one measured effect for each knob the preset changed. It goes stale when the engine version or the stored model signature changes. When the composer sends a request it classifies the task from what is being sent (agent mode with code tools or code files → coding; tools offered → tools; long attachments or context over 24K tokens → long documents; thinking on → reasoning; otherwise chat), picks that named preset, and the agent's adapter fills only the fields the request, the conversation settings and the user's per-model overrides leave empty. Precedence: explicit request value > user per-model override > task preset > model card > engine default. The composer does not copy preset knobs into the request itself: an explicit request value would hide the preset under request precedence. The adapter is the only applier, and it applies the composer's decision.

The composer shows the active named preset for the draft's classified task, every knob that preset changes, and that knob's measured effect (its own sweep when the search saved one, otherwise the confirmed preset's combined suite pass rate and tokens per second, labeled as the combined measurement). "Use model defaults" applies the model card for that message only and does not delete the saved preset. "Use tuned preset" restores automatic application. The choice resets after the message is sent, so the next message uses the preset again. The flag travels with the message (`useModelCardDefaults` on the send and on the queued input intent). When it is absent, the preset applies. Settings → Tune still owns saving and deleting presets; its "Use model defaults" removes the saved file.

## Pieces

- `packages/shared/src/task-tuning.ts`: task kinds, knob spaces, candidate generation, scoring and acceptance, preset schema, task classification and request merge (pure).
- Measurement: the engine's `qualitySearch` control op runs the staged search per suite category and answers every candidate's pass rate, decode speed and peak memory; `scripts/task-tune-row2927.ts` applies the per-task acceptance rule and writes the presets and a report on a real model.
- Wiring the runner to Settings and the composer is separate from the pure module.

## Storage and delivery (built and not built)

Built: `packages/services/src/task-tuning/taskPresetStore.ts` keeps one validated JSON file per (model key, task) under a Host state folder (0700 folder, 0600 files, atomic rename), drops corrupt files, and `resolve` returns a preset only when the engine version and model signature still match and at least one knob is set (`packages/services/test/taskPresetStore.row2927.test.ts`).

Built (2026-11-09):
- Settings → Local models → Orvlet Engine → Tune → "Task presets": per task kind, Tune runs the engine's
  `qualitySearch` on the loaded model (control action `taskSearch`, 15-minute budget, a warm-up suite run
  first), the Host applies the acceptance rule (`packages/shared/src/task-tuning-search.ts`, the same rule as
  the runner script) and saves the preset in `<Orvlet data root>/task-presets` keyed by the engine model id.
  The panel lists each saved preset with its knobs and measured effect (suite pass rate and tokens per second,
  model card versus preset), every measured candidate of the last run, and "Use model defaults" to remove it.
- Delivery: for each model request to the Orvlet Engine, the Host's runtime-headers reply carries the
  model's fresh presets (`requestAuth.taskPresets`, Orvlet Engine only; a preset saved by another engine
  version is stale and not sent). Every knob the preset stores is included: temperature, top-p, top-k, min-p,
  repetition and presence penalties, max output tokens, thinking on/off and thinking budget, context length,
  KV-cache size and precision, prompt-cache retention, speculative draft depth and tree width. The agent's
  adapter classifies the request (`task-preset-request.ts`: code-editing tools → coding, other tools → tools,
  thinking requested → reasoning, about 24K prompt tokens → long documents, otherwise chat) and fills only
  knobs the request leaves unset. Temperature, top-p, top-k, presence penalty and max output tokens go on the
  request object. The same call records the remaining applied knobs on the current model-invocation context.
  A fetch that already runs for that request copies only the fields the JSON body does not already set:
  `min_p`, `repetition_penalty`, `presence_penalty`, `thinking_budget`, `enable_thinking` and
  `reasoning_effort` when thinking is set and the request did not set reasoning effort, `context_length`,
  `kv_precision`, `kv_size_tokens`, `prompt_cache_retention`, `draft_depth` and `draft_width`. Prompt-cache
  retention also sets `ttl` (5 minutes → 300 seconds, 1 hour → 3600 seconds) when the body has no `ttl`.
  When the message set `useModelCardDefaults`, the adapter leaves the request unchanged. Precedence stays
  request (which already carries the user's and agent profile's choices) > task preset > model card >
  engine default.
- Composer: for an Orvlet Engine model, the composer resolves the active provider and model from the draft's or
  session's explicit selection with fallback to `modelSelectionView.effectiveSelection` (so clean drafts inheriting
  the default Orvlet Engine model resolve immediately), reads that model's saved presets through the existing
  Tune settings action (`taskPresets`) and re-reads them whenever Settings → Task presets tunes or removes a
  preset for that model. It classifies the draft the same way (agent mode with code tools →
  coding; tools offered → tools; prompt plus attachment tokens over 24K → long documents; explicit thinking
  level on, excluding `default`, `disabled`, `none`, and `off` so it matches `thinkingRequested` on the wire →
  reasoning; otherwise chat) and shows the named preset for that task (`Coding preset`, `Chat preset`,
  `Reasoning preset`, `Tool use preset`, `Long documents preset`). Each changed knob is listed with its
  measured effect. "Use model defaults" sets `useModelCardDefaults` on that message's send payload and on
  its queued input intent; it does not call `taskPresetRemove`. "Use tuned preset" clears the flag. The
  choice is local composer state and resets when the message is admitted, so the next draft applies the
  preset again. The Host store remains the only owner of saved presets. The adapter remains the only
  applier. A non-engine provider shows no preset note.
- Engine chat body and search diffing: `knownChatFields` accepts `context_length`, `kv_precision`,
  `kv_size_tokens`, `prompt_cache_retention`, `draft_depth` and `draft_width`, so a request that carries them
  is not warned and dropped. `prompt_cache_retention` is applied as the existing slot `ttl` when the request
  did not set `ttl` and the slot is not already resident. Context length, KV precision, KV size, draft depth
  and draft width travel on the request. A model that is already loaded keeps the profile it was loaded with;
  changing that profile is the engine-setting tuner (row 2306), which reloads the model. `qualitySearch`
  warms up both `baselineConfig` and the greedy (`temperature: 0`) sampler/prefix-cache path on two category
  tasks before starting timed baseline repeats so one-time Metal kernel compilation never biases baseline
  versus candidates, enables thinking/budget candidates automatically when the resident model reports
  `supportsThinking` (unless overridden by the request), skips sweep variants identical to `baselineConfig`,
  merges compatible generation winners relative to `baselineConfig`, confirms the merged candidate with
  `repeats` runs, and when a multi-knob merge loses a single-knob quality win or fails acceptance/speed in
  confirmation within the remaining budget, confirms the top single-knob winner with `repeats` runs and
  retains whichever confirmed candidate ranks higher under the preset rule. Host and CLI preset extraction
  (`changedKnobsOfEngineConfig`) diffs each sweep and confirmed config against `baselineConfig` (omitting
  suite-internal prompt-profile sweeps that change zero request knobs) so unchanged model-card defaults are
  never saved or listed as preset knobs and each single-knob sweep supplies that knob's own pass rate and
  speed (`measurement: "knob"`), falling back to `"combined"` only when no single-knob sweep row exists for a
  changed knob. When the model card remains best, the CLI runner removes any prior `<family>-<task>.preset.json`
  in the target directory so stale files from earlier runs are never read as fresh presets.

Not built: model-file staleness. Presets are keyed by the engine model id and go stale on an engine version
or stored model-signature change only. A file-hash signature is not computed.

- **Task-preset sweep visualization (`TaskTuneSweepChart`):** when a `taskTune` run finishes (in either Local models' `TaskPresetsSection` or the **Auto-tune** workbench's **Task & sampling levers** tab), an interactive SVG scatter chart plots `Quality Suite Pass Rate (%)` against `Decode Speed (tok/s)` for the model-card baseline, every tested candidate, and the confirmed winner, overlaid with a shaded `noiseBand` tolerance zone around the baseline pass rate and a clear decision callout explaining why the preset was saved (`quality` or `speed`) or why model-card defaults were kept (`defaults`).

## Ownership

The Host task-preset store owns the saved files. The composer reads them and owns only the per-message
"use model defaults" choice, which travels with that message and is not a second copy of the preset.
`applySubmissionExecutionState` copies the flag onto the agent runtime for the turn that starts from that
intent and clears it when the next intent does not set it. The runtime model layer copies it onto the
model-invocation context for that call. `withTaskPreset` reads the context and, unless the flag is set,
fills unset knobs and records the body fields on that same context object. The Orvlet Engine fetch reads
those fields later in the same call and assigns only missing body keys. Concurrent requests do not share
the patch: each call has its own invocation context.
