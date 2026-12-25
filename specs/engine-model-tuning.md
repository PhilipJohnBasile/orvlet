# Engine model tuning and model-card defaults

Rows 2303 and 2304. The Orvlet Engine finds the fastest load settings for one model on one Mac, keeps them locally, and applies them at load; it also applies a checkpoint's own sampling defaults and shows where each value came from. Nothing is uploaded.

## Tuning job (2303)

- **Knobs (existing load settings only):** prefill chunk (`prefillChunk`, 32–2048 step 32), KV-cache precision (`kvPrecision`: fp16, int8, int4), same-target MTP depth (`mtpDepth` 1–3, only when the model loads with a head), batch size (`parallel` 2–8, only for models that support it). Flint resident-kernel worker counts are not a load setting yet (the 2040 lane owns the kernel); the grid has no entry for them until that lane exposes one.
- **Goals:** `fastest` (full grid), `balanced` (no int4 KV, depth ≤ 2, no batch), `longestContext` (adds int8/int4 KV, ranks by the 16K prompt rate), `bestQuality` (only fp16 KV and prefill chunk). A goal changes the grid and the ranking, not the guard.
- **Measure:** each candidate reloads the model with the candidate profile, then runs two fixed literal-token prompts (512 and about 16K tokens, 64 greedy output tokens, no chat template, no prompt cache) after a warm-up, three times each, and records the median prefill and decode tok/s and the output token ids. Greedy output that changes between identical runs makes the candidate unsupported. The default profile (no overrides) is measured first as the baseline.
- **Guard:** a candidate whose greedy token ids differ from the baseline's on either prompt is rejected, unless the profile carries a recorded tolerance (none do today: exact match). Candidates that fail to load are recorded as unsupported. A guard-failing KV precision is therefore never saved.
- **Pick:** the passing candidate with the best score for the goal (`fastest`/`balanced`/`bestQuality`: the smallest estimated time for a 16K prompt plus 256-token answer and a 512-token prompt plus 256-token answer; `longestContext`: the 16K part alone). The baseline is kept when nothing beats it by at least 3 %.
- **Profile file:** `<state dir>/tuning/<sha256 of key>.json`, key = model identity (path + manifest/file signature), chip, engine version, goal-independent. Contents: key fields, goal, chosen knobs, baseline and chosen measurements, every candidate with status, `createdAt`. A different chip, model revision or engine version does not match, so the profile is ignored (and shown as stale).
- **Apply at load:** a `load` without explicit profile fields uses the saved profile for that key; any field the caller or a preset sets wins. Reverting deletes the file; the next load uses defaults.
- **API (control channel):** `tuneModel {model, goal}` starts one job (refused while another runs), `tuneStatus` returns phase, progress `i/n`, the candidate being measured and the partial table, `tuneResult {model}` returns the saved profile, `tuneRevert {model}` deletes it and reloads defaults. One job at a time, cancellable with `tuneCancel`.

## Tuner v2: tune space and staged search (tv2-engine)

### Engine knob inventory

Every setting the engine exposes per load, with the tuner's treatment. *Exact* = expected to leave greedy tokens unchanged; *numeric* = may change low-order numerics, so the token guard decides; *quality* = changes output by design and is never searched for speed.

| Knob (`TuneSpace` id) | Applies to | Values searched | Safety | Notes |
|---|---|---|---|---|
| `prefillChunk` | MLX, GGUF | 128, 256, 512, 1024, 2048 (multiple of 32, 32–2048) | numeric | Flint changed greedy tokens at 1024, so the guard is mandatory. |
| `kvPrecision` | MLX without attention sinks | int8, int4 | numeric | Refused by Flint (attention sinks) and recorded unsupported. |
| `turboQuant` (`kvCacheMode`) | MLX text | on | numeric | Cannot combine with a separate KV precision. |
| `compiledGraphs` | MLX text | on | exact | Compiled sampling graphs. |
| `pagedKV` | MLX text | on | numeric | Paged KV cache. |
| `mtpDepth` | models with an MTP head | 1, 2, 3 | exact (greedy) | Speculative modes belong to the tv2-spec lane. |
| `parallel` | batching-capable models | 2 | exact | Continuous batching slots; needs the serial literal path off, so v2 only records it as unsupported. |
| `flashAttention` | GGUF | on, off | numeric | llama.cpp flash attention. |
| `cpuThreads` | GGUF | half and all logical cores | exact | llama.cpp worker threads. |
| `mmap`, `mlock` | GGUF | off/on, on | exact | Memory mapping and locking. |
| `fusedDecode`, Flint resident-kernel worker counts, `ORVLET_ENGINE_FLINT_MEGAKERNEL` | Flint | not searched | — | Kernel tuning is owned by the 2040 lane; the megakernel switch is process-wide, not per load. |
| `expertShare`, `isq`, `weightBits`, `adapter(s)`, `draftModel` | various | not searched | quality | Change the model's output by design. |
| Memory pool limits, wired limit, expert streaming | engine-wide | not searched | — | Set in Settings → Engine memory; changing them mid-search would invalidate the comparison. |
| Sampler pipeline order, temperature, top-p/k | request | not searched here | quality | The tv2-quality lane owns sampling knobs. |

Never tried: a value the model or hardware rejects. The space is filtered by capabilities (format, MTP head, batching) before the search, and a load that refuses a value is recorded as `unsupported` and not retried.

### Staged search

1. **Coarse:** the default is measured, then every knob alone (one value at a time, most valuable knobs first).
2. **Descent:** the three knobs with the best passing single gain are combined greedily (a combination is kept only if it passes the guard and improves the score by at least 1 %); the neighbouring `prefillChunk` values of the best chunk are tried.
3. **Confirmation:** default and chosen are each measured three more times, interleaved A B A B A B so slow drift hits both. The chosen profile wins only if its median score beats the default by more than the larger noise band (relative range of the three scores) and at least 3 %; otherwise the default is kept and the result says so.

Time budget (the user picks): **quick** 2 min, **standard** 10 min, **deep** 30 min. No new candidate starts when the time used plus the estimated cost of the confirmation would pass the budget; the result records `budgetExhausted`.

### Measurements

Per candidate: prefill tok/s, decode tok/s and first-token ms at each probe context (1K, 16K and, for *deep* when the loaded context allows, 64K), and peak memory (MLX peak, reset before the candidate's runs). 1K and 16K use literal token ids (no template, no cache; guarded by greedy token equality). The 64K probe uses a text prompt with a unique line so no cache is reused; it is not token-guarded (the literal path stops at 32K ids). A probe larger than the loaded context is skipped and listed as skipped. The deepest probe is limited by the model's loaded context window.

### Pareto front and goals

The candidates that pass (and the default) are reduced to a Pareto front over (decode tok/s at 16K, prefill tok/s at 16K, peak memory, first-token ms). The profile stores every candidate, the front, and one chosen setting per goal: `fastest` (best score), `balanced` (best score using at most 10 % more peak memory than the default), `longestContext` (best deepest-probe score), `bestQuality` (the default unless the quality lane scores a candidate higher).

## Settings (App)

Settings → Local models → Orvlet Engine → the model's row: a **Tune for this Mac** button with a goal picker, progress, a before/after table (prefill/decode tok/s), **Revert**, and the applied profile and its source shown on the model: a **Tuned for this Mac** badge beside Revert (tooltip lists the applied knobs) that appears only while a saved profile exists and disappears on Revert. The loaded-model action bar also exposes a direct **Auto-tune** button and a summary hint inside `orvlet-engine-tuning-disclosure` that jump straight to the dedicated **Auto-tune** destination.

## Auto-tune Lab & Interactive Explainability Suite

Settings → Models → Engine & lab → **Auto-tune** (`autoTune`, desktop-only) provides a dedicated full-page workbench for automated model tuning so users do not need to hunt for tuning under a loaded model row:

- **Model Selector & Engine Status Header:** displays the Mac's chip name, unified RAM, and Orvlet Engine version/process state, plus the currently loaded model or a model selector over all installed MLX/GGUF chat models with a one-click **Load & prepare for tuning** action (`loadOrvletEngineModel`) so unloaded states are never a dead end.
- **Engine & hardware levers (`Tune for this Mac`) tab:** Goal picker (`fastest`, `balanced`, `longestContext`, `bestQuality`), Time budget (`quick`, `standard`, `deep`), primary **Start auto-tune** / **Cancel** action, **Tuned for this Mac** badge + **Revert**, live **Stage Progress & Candidate Feed** (`Coarse → Descent → Confirm` with real-time candidate status chips as candidates complete), **Safe Frozen-State A/B** & **Re-check adopted setting (Canary)**, **Tuning History**, and the 6-part explainability suite:
  1. **Outcome Decision Waterfall** (`TuningGainWaterfallChart`): baseline tok/s → per-lever gain bars → final confirmed tok/s, with noise-band and significance callout (`significant`, `noiseBand`).
  2. **Interactive Pareto Frontier** (`TuningParetoFrontierChart`, also backing `TuningParetoChart`): full-width responsive SVG with gridlines, ticks, status series (`Baseline`, `Pareto Front`, `Passed`, `Rejected — output drift`, `Unsupported`), goal badges, click/keyboard candidate inspection, and per-goal one-click **Apply** actions.
  3. **Before vs. After Speed & Latency Comparison** (`TuningBeforeAfterChart`): grouped comparison across measured workloads (`512/1K Prompt`, `512/1K Decode`, `16K Prompt`, `16K Decode`, and `Edit`/`Chat` decode when present) with exact tok/s, percent delta, and speedup multiplier.
  4. **Context Scaling & TTFT Curve** (`TuningContextScalingChart`): baseline vs. tuned decode tok/s and first-token latency (`firstTokenMs`) across `points` (`1K → 16K → 64K`, or 2-point `512 → 16K` fallback on v1 profiles).
  5. **Memory vs. Throughput Trade-off** (`TuningMemorySpeedChart`): plots `peakMemoryBytes` (GiB) against decode speed (`tok/s`) across candidates when memory telemetry is present, with an informative note when absent on v1 profiles.
  6. **Search Funnel, Guard Audit & Candidate Ledger** (`TuningDecisionAuditPanel`): stacked status distribution across stages (`Coarse`, `Descent`, `Confirm`), plain-language **"How Orvlet chose these settings"** narrative and changed-settings table, plus a filterable (`All | Passed | Rejected | Unsupported`) table of every tested candidate.
- **Task & sampling levers (`Task presets & model card`) tab:** hosts per-task automated sweeps (`TaskPresetsSection` with `TaskTuneSweepChart`) plus **Model-Card Conformance & Manual Sampling Overrides** (`temperature`, `topP`, `topK`, Save / Reset to model card).
- **Pure view-models & graceful fallback:** all chart view-models are pure functions over `OrvletEngineTuningProfile` and `taskTune` data (`tuningChartsModel.ts`, `taskTuneChartModel.ts`) that render gracefully for both rich v2 profiles and sparse v1 profiles without fabricating measurements, and preserve all existing `orvlet-engine-tuning*` `data-testid` contracts.

## Model-card defaults (2304)

- At load the engine reads `generation_config.json` (temperature, top_p, top_k, repetition_penalty, max_new_tokens, do_sample) of any MLX checkpoint, not only Flint. Out-of-range values are ignored. The Flint output budget keeps its rule.
- Precedence per field: request value > per-model override (preset) > model card > engine default. The engine reports each value with its source (`request`, `override`, `model card`, `default`).
- A per-model override is an existing preset field; "Reset to model card" removes it.
- Nothing is written to the checkpoint folder.
- GGUF (row 2459): a GGUF file's model card is its own metadata. `general.sampling.temp`, `top_p`, `top_k`, `min_p` and
  `penalty_repeat` are read from the file's metadata section (`GGUFSamplingDefaults`, no weights read) with the same
  ranges and the same precedence, and are reported with the source `model card` (`min_p` is listed only when the file
  has one). This is what llama.cpp does with the same keys (`common_init_sampler_from_model`), so a request that omits
  a field means the same thing on both. As for MLX, a raw completion (`/v1/completions`) gets no model-card value.
  `general.sampling.sequence`, `xtc_*`, `penalty_last_n` and `mirostat*` have no engine request field and are not
  applied (llama.cpp's own default window of 64 tokens is used for the penalty).

## Tuner v2 UI

Contract fields are all optional on the wire (`packages/shared/src/orvlet-engine-tuning.ts`), so a v1 Engine still renders; tv2-engine fills them.
- Request: `start` takes `budget` (`quick` about 2 min, `standard` about 10, `deep` 30+); new action `apply {model, goal}` switches the saved profile to that goal's pick (Host method `tuneApply`, implemented by tv2-engine; a v1 Engine answers with an unknown-method error that Settings shows).
- Progress: `stage`, `stageIndex`, `stageTotal`, `elapsedSeconds`, `budgetSeconds` drive the live stage line and time bar.
- Profile: `pareto` (candidate indexes), `perGoal` (goal → candidate index), `changes` (knob, from, to, reason, gainPercent), `budget`, `stale`. Candidates may carry `stage`, `peakMemoryBytes`, `firstTokenMs`, `qualityScore`.
- UI (Settings → Local models → model row): budget picker beside the goal picker; staged progress; speed-vs-quality SVG chart (decode tok/s at 16K, else short, against `qualityScore`, default 1; the Pareto front is joined and each goal's pick is ringed and labelled; computed from the candidates when `pareto` is absent); changed-settings table (setting, default, tuned, gain, why; derived from `chosen` vs the baseline when `changes` is absent); per-goal **Apply** buttons when goals pick different points; **Re-tune now** when `stale`; **Explain my settings** plain-language panel; existing Revert and the **Tuned for this Mac** badge.
- "Re-tune after updates" is the `stale` flag plus the Re-tune button; the Engine marks a profile stale when its engine version or model files no longer match. No automatic background tuning.

### Tuner v2 UI — executed
- `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test --experimental-test-module-mocks packages/ui/test/tuningV2.row2303.test.tsx packages/ui/test/modelTuningPanel.row2303.test.tsx`: 3 passed.
- `pnpm typecheck` 0, `pnpm lint` 0 warnings/0 errors, `pnpm architecture:check` OK, `pnpm check:english` clean.
## Speculative modes (tv2-spec)

The tuner measures speculative decoding as part of the search; greedy output must stay identical to plain decoding, so the existing guard (exact greedy token match against the default setting) applies unchanged.

- **New load settings (a load setting only; nothing in a request changes):** `promptLookupTokens` (0 off, 1 to 8 tokens proposed per verification round; absent keeps the built-in 4) and `flintKernel` (Flint only; `false` decodes on the native path instead of the resident kernel). Both are accepted by the control `load` (`promptLookupTokens` outside 0 to 8 is `invalid_input`), saved in `NativeLoadProfile`, and refused beside a preset like every other load setting.
- **Why Flint needs the second setting:** the resident kernel (row 2040) decodes single tokens on its own bank storage and does not update the model's cache objects, so a multi-token verification step cannot run beside it. While the kernel serves a load, prompt lookup is therefore off for that load; `flintKernel: false` hands decoding back to the native path, where prompt lookup runs. The tuner measures both and keeps the faster pair.
- **Modes in the grid:** prompt lookup at depths 0, 2, 8 against the built-in 4 (balanced: 0 and 8) for a plain MLX text model; on Flint with the kernel verified, kernel-off with depths 2, 4, 8 against the kernel baseline. Same-target MTP depth (`mtpDepth`) was already a knob. A draft model and tree versus chain drafting are not in the grid: no load setting selects them per candidate today, and a drafter must already be on disk and compatible, so they stay explicit load settings.
- **Measurement:** besides the two literal-token prompts, two real chat prompts run greedy, three times each (median decode tok/s): an edit prompt asking for a near-copy of the code in the prompt (prompt lookup's best case) and an open question (its worst). Their rates enter the ranking (256 output tokens each) for every goal except `longestContext`, so a depth that only helps copy-heavy answers must also not hurt open ones. Their token ids join the guard.
- **Capabilities:** prompt lookup is offered only for a plain MLX text model (no MTP head, no draft model).

## Executed / Not run

See the receipts under `docs/parity-workstreams/receipts/tuner-20261026/`.

### tunerui lane (UI) — executed
- `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/modelTuningPanel.row2303.test.tsx`: 1 passed (mount reads result + sampling only; Start sends the chosen goal; badge + table after a saved profile; Revert clears badge).
- `pnpm typecheck` 0, `pnpm lint` 0 warnings/0 errors, `pnpm architecture:check` OK, `pnpm check:english` no findings.
### tunerui lane (UI) — not run
- `tests/fixtures/model-tuning-real-app.mjs` (real Electron, goal picker, badge, Revert) was syntax-checked only: it needs the release Orvlet Engine in `packages/desktop/resources/orvlet-engine`, which no worktree has built, and a release build would drop free disk below the 40 GB floor.

## Quality suite (tuner v2)

The tuner measures intelligence as well as speed. Everything runs locally: no network, no second model.

- **Suite** (`EngineQualitySuite`): 40 fixed tasks. 12 exact-answer math (the answer must end with the number), 10
  instruction rules (lowercase, exact bullet count, required word, exact text, word limit, prefix/suffix, line format),
  6 JSON answers checked against a JSON schema (types, required keys, enums), 8 Python code tasks checked by running
  their unit tests in a temporary directory with a 10 s limit, and a long-context needle at 16K and 64K tokens at two
  depths (64K tasks are left out when the model's window is smaller). Reasoning text before `</think>` is ignored.
- **Knobs** (`EngineQualityConfig`): temperature, top_p, top_k, min_p, repetition and presence penalties, reasoning on/off
  and reasoning budget (only when the model supports them), and the system-prompt profile (full or compact). KV precision
  and quantized builds on disk stay in the speed search; the quality gate re-scores any of them.
- **Noise**: the baseline runs several times at the model card's recommended defaults (the checkpoint's `generation_config.json`; engine defaults when the card publishes none); the noise band is the spread of its pass rates, never less than one task.
  A quality win counts only beyond noise; a setting is accepted only when its pass rate is not below the baseline's by
  more than the noise plus the user's tolerance (default 0).
- **Search** (`EngineQualitySearch`): baseline repeats, one-knob sweep, merge of the best three compatible winners,
  confirmation with repeats, all under the user's time budget (new candidates stop when it is spent).
- **Goals**: `bestQuality` takes the highest pass rate beyond noise, else the model's defaults; `balanced` takes the
  setting that generates fewer tokens at no quality loss, else the quality choice; `fastest` and `longestContext` take
  the quickest accepted setting if it is at least 3 % faster, else the defaults. A speed win never costs quality.
- **Nothing is applied by the suite itself**; the chosen config is shown with its measured score and gain.

Executed: EngineQualitySuiteTests (8, synthetic responder) and EngineQualitySuiteRealModelTests on Qwen3-8B-4bit and
Flint (receipts under docs/parity-workstreams/receipts/tuner-v2-20261026/).

## Quality suite on real Flint (tv2-quality2)
`EngineQualityFlintRealModelTests` runs the 40-task suite on `RecursiveSI--flint-int4` across the quality knobs that exist for it. A candidate the model or engine refuses outright (every request failed) is `rejected` and never scored or chosen (`EngineQualityScore.rejected`, `Report.rejected`): Flint always reasons, so "reasoning off" is a typed refusal, not 0 percent quality. 8-bit and 4-bit KV settings are refused with the attention-sink reason. Results and numbers: `docs/parity-workstreams/receipts/tuner-v2-20261026/quality-flint/README.md`.
### Apply and stale detection (tuner v2)
- `tuneApply {model, tuningGoal}` (UI action `apply`): switches the saved profile to that goal's pick from `byGoal`. The pick must be the default or a candidate that passed the guard and was measured (never an unmeasured setting); the profile is re-saved with that goal, chosen knobs and measurement, and the model reloads with it. Refused while a job runs or when there is no saved profile.
- Stale detection: profiles record `modelID` and `osVersion`. On `tuneResult`, a profile whose engine version, model files (revision hash) or macOS version differs from now is returned with `stale: true` and `staleReasons` ("The Orvlet Engine was updated.", "The model files changed.", "macOS was updated."). A profile whose key no longer matches (engine or model changed) is not applied at load, but the newest one for that model and chip is shown stale so the user can Re-tune; a macOS-only change keeps applying and only warns. Older profiles without `osVersion` are never called stale for macOS.
- Executed: `run-orvlet-engine-swift.mjs test --filter "EngineModelTunerApplyTests|EngineModelTunerTests"`: 16 passed (4 new). UI tests 4 passed. Not run: real-engine apply/stale (tv2-ui2's Electron check).
## Speculative modes on the v2 space (tv2-spec2)

- **Knobs:** `promptLookup` (depths 0, 2, 8 against the built-in 4; on Flint, kernel off with depths 2, 4, 8), `draftModel` (each compatible smaller MLX chat model of the same architecture on disk, at 2 and 4 tokens) and `mtpDepth` come first in the search, ahead of the prefill chunk, so a short budget still reaches them. At most one speculative mode is combined at a time.
- **Measurement:** besides the context probes, an edit prompt (near-copy of code) and an open question run greedy with a fresh cache partition per run (a kept prefix switches prompt lookup off) and thinking off when the model allows it; their decode rates enter the score and their output text (as Unicode scalars) joins the guard, so a draft route that gives no token ids is still checked.
- **Draft models:** a probe above 4K tokens is not run with a draft model loaded: the engine stops without a report on a 16K prompt after two shorter requests (reproduced by `EngineDraftLongPromptProbeTests`). Such candidates are recorded as unsupported with that reason. Measured at 1K on Qwen3-8B with a Qwen3-1.7B drafter the draft route gave 16-23 tok/s against about 85 plain (36-39 % of drafted tokens accepted), so it is not a win for that pair.

## Instruct-mode card defaults (Qwen3.8-27B)

The Qwen3.8-27B card gives two sampling sets. Thinking values (temperature 1.0, top-p 0.95, top-k 20) are in `generation_config.json` and keep applying as before. The non-thinking set (temperature 0.7, top-p 0.8, top-k 20, min-p 0, presence penalty 1.5) is card prose, so the engine recognises the checkpoint by shape (`model_type` `qwen3_5`, hidden size 5120, 64 layers) and applies it when a request sets thinking to false. Precedence is unchanged: request > per-model override > model card > engine default. The sampling line in Settings → Local models lists the five values as `reasoning off: <name>` with source `model card`. Other checkpoints are unaffected. Nothing is written to the checkpoint folder.

## Model-card conformance check (row 1989)

Product rule: Settings → Local models → loaded model compares the model's effective temperature, top-p, top-k and chat template with the defaults in its local model folder, warns about mismatches known to hurt, and offers one click to apply the card's sampling defaults.

- **Card source:** the Desktop main process reads, read-only and asynchronously, `generation_config.json` (`temperature`, `top_p`, `top_k`), `config.json` (`model_type`), and the chat template from `chat_template.jinja` or `tokenizer_config.json`, from the loaded model's folder (`path` of the Engine model list). Missing, oversized, malformed or out-of-range values are dropped. Nothing is written to the folder and nothing is sent anywhere. The Engine's `sampling` tuning view carries the result as `card`.
- **Effective values:** the Engine's sourced sampling values (request, override, model card, default), and the template in use (the user's override, else the installed one) from the existing chat template view.
- **Warnings (known to hurt):** a thinking family model (Qwen3, QwQ, DeepSeek-R1, names with "thinking") with a temperature below 0.5 that differs from the card (low temperature makes the reasoning repeat in a loop), and a thinking model whose top-k was set to 0 while the card sets one. Every other difference (temperature, top-p, top-k, template text, compared with whitespace normalized) is information, not a warning.
- **One-click apply:** **Apply model card defaults** writes the card's differing temperature, top-p and top-k into the model's own preset (the existing per-model override owned by app settings `orvletEnginePresets`), keeping its other fields. **Reset to model card** keeps working. The template is never changed by this action; the notice points to the template editor.
- **Acceptance:** with a Qwen3 fixture folder (card temperature 0.6) and an effective temperature 0.1, the panel shows a warning and Apply writes temperature 0.6; with matching values it shows nothing; a folder without `generation_config.json` shows nothing.
- **Verification:** `tests/model-card-conformance-row1989.test.ts` (fixture folders, pure check and folder reader) and `packages/ui/test/modelCardConformanceRow1989.test.tsx` (panel warning and apply).
- **Executed (2026-10-30, installed app):** `tests/fixtures/modelCardConformance-real-app.row1989.mjs` loaded the real Qwen3.8-27B 4-bit MLX folder in the app's bundled Engine (9.4 s,
  14.1 GB, 256K context); the panel showed `temperature 1 (model card)`, `top_p 0.95 (model card)`,
  `top_k 20 (model card)`. An override of 0.2 produced the thinking-model warning, and Apply model card
  defaults reloaded the model, cleared the notice and restored temperature 1. Screenshots and
  `report.json` are under `docs/parity-workstreams/receipts/w28-20261030/1989/`.
- **Still not proven:** a second model family and the chat-template warning path.

## Per-category quality runs (row 2927, specs/task-knob-tuning.md)

Control op `qualityRun {model, qualityCategory, qualityConfig?, runs?}` scores one category of the 40-task quality suite (`math`, `instruction`, `toolJSON`, `code`, `needle`) on a loaded model with the knobs in `qualityConfig` (JSON of `EngineQualityConfig`; at most 4096 bytes). `runs` is the max-tokens scale (1 to 8, for models that think first). The reply is the pass rate, passed and total counts, seconds, output tokens, tokens per second, MLX peak memory (reset before the run, 0 for GGUF), whether every request was rejected, and one entry per task. Nothing is saved or applied; the task tuner (`packages/shared/src/task-tuning.ts`) drives candidates through this op. Needle tasks that do not fit the loaded context window are left out; a category with no task left is refused.

Control op `qualitySearch {model, qualityCategory, qualityBudgetSeconds?, qualityRepeats?, qualityTolerance?, qualityThinking?, qualityThinkingBudget?, runs?}` runs the staged search itself (row 2927): baseline repeats, a one-knob sweep, a merge of the best compatible candidates and a confirmation, all inside the budget (30 to 900 seconds). Each entry carries the candidate config, every repeat's pass rate, seconds, output tokens and peak memory. The reply is `{model, category, total, report}`, where `report` is `EngineQualitySearch.Report` (baseline, noise band, tolerance, entries, combined, rejected, timedOut). A candidate the model refuses is listed in `rejected` and never scored. `qualityThinking`/`qualityThinkingBudget` declare whether this model can turn reasoning off or take a reasoning budget; both default to false, so a model is never offered a knob it cannot take.

## Auto-tune hydration & canary eligibility (parity pass 4B)

- On mount/refresh, `useModelTuningController` queries live `status` (`tuneStatus`) alongside `result` and `taskPresets`. If an auto-tune job is actively running (`phase === "running"`), the lab rehydrates its progress and resumes status polling cleanly.
- `Re-check adopted setting` (canary) is enabled only when tuning history has an active, unrolled-back A/B adoption (`adopted` stack > 0 after accounting for `rolledBack` entries), matching `EngineSelfTuningRow2763`, rather than showing for ordinary sweep profiles.

