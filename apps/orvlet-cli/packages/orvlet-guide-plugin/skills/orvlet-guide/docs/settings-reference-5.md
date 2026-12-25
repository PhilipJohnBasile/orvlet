# Orvlet settings, commands and shortcuts reference (part 5)

## Orvlet Engine: LAN model sharing and port selection — Bonjour

Source: specs/orvlet-engine-lan-sharing.md § Bonjour

**Registration results (ledger row 559).** A DNS-SD registration can be accepted at once and fail
later: macOS answers `kDNSServiceErr_PolicyDenied` (-65570) through the registration's callback
while Orvlet is not allowed on the local network (the user denied the Local Network prompt, or has
not answered it yet), and other DNS-SD errors arrive the same way. The engine follows each
registration's latest result. A type whose latest result is an error is left out of `advertised`
and listed in the status's `advertiseErrors: [{type, code}]`, and the engine logs
`lan.advertise_failed` with the type, the code and, for -65570, `reason: local_network_denied`
(also for a registration refused at once, which is never listed in `advertised`). When macOS later
allows it, the same registration succeeds, the type returns to `advertised` and the error is
cleared. Withdrawing the registrations clears both. While sharing, Settings shows under the
switch, for -65570: "macOS has not allowed Orvlet on the local network, so other devices cannot
find this share with Bonjour. Allow Orvlet in System Settings → Privacy & Security → Local
Network. Devices that know the address and port can still connect." and for any other code:
"Bonjour could not advertise this share (DNS-SD error N). Devices that know the address and port
can still connect." Accepting incoming connections needs no Local Network permission, which is why
the address and port keep working.

## Orvlet Engine: LAN model sharing and port selection — Control and settings

Source: specs/orvlet-engine-lan-sharing.md § Control and settings

- Control channel (Main → engine): `lanSharingStart {lan: {address, port, key, advertise,
  advertiseOpenAI, serviceName, tls?: {p12Path, passphrase}}}` (replaces a running share),
  `lanSharingStop`, `lanSharingStatus`. Each answers the sharing status: `{enabled, address?, port?,
  preferredPort?, scheme?: "http" | "https", advertised: [service types], advertiseErrors?: [{type,
  code}], startedAt?, clients:
  [{address, firstSeen, lastSeen, requests, refused, active, limitedUntil?}]}`. `lanSharingStatus`
  never starts the engine.
- Main (`packages/desktop/src/main/orvletEngineLanSharing.ts`) owns the settings file, the key and
  the address check (the address must be one this Mac has now, classified like remote control's
  addresses). Turning sharing on starts the engine when needed. Sharing is not restored after the
  engine exits or Orvlet restarts: the switch shows off and the user turns it on again.
- Settings → Model library → **Engine** has a **Share on the local network** card: the switch (off
  by default) with the warning above, the address and preferred port, the two advertising choices,
  **Use HTTPS** with the certificate's fingerprint and dates, **Export certificate** and
  **Regenerate certificate**, and, while on: the address and port devices use
  (`http://` or `https://<address>:<port>/v1`), **Copy key**,
  **Regenerate key**, the clients seen during this share (address, last seen, requests, refused,
  active connections, rate-limited) and **Stop sharing** …

## Orvlet Engine: LAN model sharing and port selection — Several named LAN keys (ledger row 2369)

Source: specs/orvlet-engine-lan-sharing.md § Several named LAN keys (ledger row 2369)

Main keeps the named keys beside the primary key in `{home}/.orvlet/v2/engine-lan-sharing.json` as `namedKeys: [{ name, prefix, sealedKey, scopes }]`, each sealed with the OS credential encryption exactly like `sealedKey`; a record that cannot be decrypted (or whose prefix does not match the recovered key) fails the start closed. `lanSharingAddNamedKey` makes one (256 random bits, sealed and read back before it is handed out; its text appears only in that answer) and `lanSharingRevokeNamedKey` removes one; both rewrite the file and, while a share runs, send the new `extraKeys` set with `lanSharingStart`, so the revoked key stops working at once and the others keep working. Settings → Model library → Engine → Share on the local network lists each named key by name, prefix and scopes, adds one with a name and at least one scope, and revokes one on its own; no view carries a key or its hash. The engine enforces the scopes as described below, and the log names the key.

## LFM3 text and vision GGUF admission (row 2459) — Parity measurement

Source: specs/orvlet-engine-lfm3-gguf-row2459.md § Parity measurement

- `scripts/family-eval/raw-parity.mjs`: the same rendered prompt string to `llama-server /completion` and the engine's
  `/v1/completions`, temperature 0, the same explicit repetition penalty on both arms (default 1, plain greedy), with
  token log-probabilities from both. A prompt counts only when the text and every token match; the receipt keeps the
  largest log-probability difference and both arms' alternatives at a first divergence.
  `--engine-repeat-penalty <n>` gives the engine arm a different penalty, for diagnosis only:
  `--repeat-penalty 1.1 --engine-repeat-penalty 1` is what the two arms did before the engine applied the file's
  penalty, and shows the first token where that alone parts them.
- `scripts/family-eval/run.mjs --steps parity`: the chat route with both arms' own defaults, which exercises the
  model-card step above. The receipt records the reference server's effective defaults (`/props`) and the engine's
  sampling sources (`samplingDefaults`).
- Both arms must load the same file. A GGUF folder can hold several quantizations and the engine lists each one; the
  harness selects the engine model by the configured file name and fails when it is not listed exactly once
  (`selectListedModel`, `tests/family-eval-parity.test.mjs`). The reference is a `llama-server` built from the
  engine's pinned llama.cpp source archive.
- Template step: the engine's `/apply-template` renders the prompt with thinking off and takes no template options
  (`specs/orvlet-engi …

## Orvlet Engine: load progress and load cancellation — Goal

Source: specs/orvlet-engine-load-progress.md § Goal

A chat model load can take seconds to minutes. Before this change a just-in-time (JIT) load simply blocked the
request that caused it, and the desktop showed only "Loading <model>…". The engine now reports each load as a
sequence of typed events to Main (and from there to Settings → Local models and the menu bar extra), and,
when a streaming chat request opts in, to the waiting request itself. A load can be cancelled.

## Orvlet Engine: load progress and load cancellation — Main and the desktop

Source: specs/orvlet-engine-load-progress.md § Main and the desktop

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

## In-place LoRA adapter changes in the Orvlet Engine — Caller and ownership

Source: specs/orvlet-engine-lora-hot-swap-v153-row-1107.md § Caller and ownership

- The existing Settings → Local models **Load** action already sends the model and adapter load
  profile through Main's control channel. Reuse that command; do not add a second adapter selector,
  process owner, or model-state store.
- In Train → Adapters, **Try in engine** chooses the selected trained adapter and **Use base model**
  submits the same model without an adapter. On the active base model, the latter detaches its adapter
  layers in place; the user can attach a different adapter by pressing **Try in engine** on its row.
- `EngineModelHost` owns the accepted profile and admission order. It holds its exclusive model turn
  while the resident slot changes adapters. `NativeMLXEngine` owns the model container and the
  currently applied adapter container. Main continues to own only the engine process.
- A request that changes adapter profile waits behind active inference. It resolves the local
  adapter record, checksum and base-model association, then swaps the adapter while the same model
  slot remains selected. No model weights are read again. Clearing the adapter in the requested
  profile detaches the current adapter.

## Maximum memory when loading a model (row 2483)

Source: specs/orvlet-engine-memory-budget-row2483.md § Maximum memory when loading a model (row 2483)

Settings → Local models → Load options has **Maximum memory (GB)**. Empty means no limit. With a limit, Load estimates the model's
memory the way the model-fit badge does (weights, the KV cache at the context in 16-bit or the chosen precision, and the engine's
runtime overhead, `ORVLET_ENGINE_OVERHEAD_BYTES`) and fits the context to it: the longest whole multiple of 256 tokens that stays within
the limit, never above the context the user chose or the model's own window. The fitted context is what the load sends, and the
card says so ("Context fitted to N tokens by the L GB limit (about X GB)"). If even a 512-token context does not fit, nothing is
loaded and the card says what the model needs and that the limit is lower. A model whose KV size is unknown keeps its context; only
the weights-plus-overhead part is checked.

## Orvlet Engine MLX memory controls — User behavior

Source: specs/orvlet-engine-memory-controls-v153-row-1186.md § User behavior

Settings → Model library → Engine exposes four controls for this Orvlet Engine process:

## Orvlet Engine: memory-mapped MLX weights — Beyond the resident budget (row 1269)

Source: specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md § Beyond the resident budget (row 1269)

The resident budget is the governor's effective budget: the device budget, lowered by Settings → Model library → Engine's wired limit (`wiredLimitBytes`, row 1186) when one is set. A load first asks for every weight byte. When that is refused, a model may load beyond the budget only if its routed experts can stream through the bounded expert store; everything else is refused with `resource_pressure` and a message that names the reason (a dense model has nothing to stream; another mixture-of-experts pack must fit like a dense one).

## Native MLX Swift Mistral 4, Mistral Large 4 & Mistral Large 3 decoders (row 3337)

Source: specs/orvlet-engine-mistral4-row3337.md § Native MLX Swift Mistral 4, Mistral Large 4 & Mistral Large 3 decoders (row 3337)

Part of the Orvlet Engine (`specs/orvlet-engine.md`) and Mistral family support
(`specs/model-family-mistral-row2911.md`). This specification defines the native MLX Swift
decoders, cache geometry pricing, Mistral-native `params.json`/key sanitization, and registry
ownership for `mistral4`, `mistral_large4`, `mistral_large4_text`, and `mistral_large3`.

## Orvlet Engine MTP depth autotuning (row 1115) — Workflow and ownership

Source: specs/orvlet-engine-mtp-depth-autotuning-v153-row-1115.md § Workflow and ownership

- Settings → Local models → Orvlet Engine starts the sweep only after an explicit **Tune MTP depth**
  action. It uses the existing Local Host → Main → Engine control path.
- The Engine Model Host remains the sole owner of the loaded target, MTP head, per-depth configuration,
  and generation lifecycle. The tuner never maintains a second loaded-model cache or MTP state.
- The Host admits tuning as one cancellable, serialized operation after already-running work. A
  request cannot switch or unload the target between candidates. The tuner captures the loaded profile and MTP head once. It supplies a request-local depth override
  to the existing target verifier; the baseline uses ordinary decoding with prompt lookup and retained
  prompt caches disabled. It never unloads or changes the profile or adaptive depth during the sweep,
  so cancellation and failure leave the original model configuration intact. It does not skip the existing Host/Engine admission order.
- The Engine obtains the compatible candidate set from validated runtime capability. The sweep
  always measures ordinary decoding as the no-MTP baseline and adds only supported depths from
  1 through 3. A config field or requested depth alone does not establish support.
- Every candidate uses the same bounded prompt size, output limit, run count and deterministic
  sampling policy. Each candidate receives an unmeasured warm-up. Candidates use the same prompt within a trial,
  distinct prompts across trials, and newly  …

## Paged MLX key/value cache (ledger row 1121) — Scope and owner

Source: specs/orvlet-engine-paged-kv-row-1121.md § Scope and owner

The setting is user-reachable in three places: the Load options card in Settings → Local models
(switch "Paged KV cache (MLX)"; `engineLoadRequest` sends it for MLX models and leaves it out with a
note when the other choices conflict, and GGUF loads leave it out), the Host request and Main's
supervisor (`pagedKVCache` in `orvletEngineLoadOptionsSchema` and the host request schema, forwarded
to control `load`), and the engine's own CLI, `orvlet-engine bench --paged-kv-cache`. The loaded
model's status line shows "paged KV cache (N pages)". Presets do not carry the setting yet.

## Orvlet Engine: power modes, bandwidth estimate and GPU trace capture — Power modes (rows 1217 and 522)

Source: specs/orvlet-engine-power-and-diagnostics.md § Power modes (rows 1217 and 522)

Setting: Settings → Local models → Orvlet Engine → **Power mode**, one of **Performance**,
**Balanced** (default) and **Quiet** (`orvletEnginePowerMode`; the engine option `powerMode`,
sent in `hello` and `configure`). A missing or unknown stored value reads as Balanced. The existing
settings hook persists the mode; Main reconfigures only its current engine generation. The Engine
monitor validates the policy payload and renders the measured duty cycle and reason codes.
Changing the setting while stopped does not start a process.

## Orvlet Engine: power modes, bandwidth estimate and GPU trace capture — Metal GPU trace capture (row 1346)

Source: specs/orvlet-engine-power-and-diagnostics.md § Metal GPU trace capture (row 1346)

A developer-only tool, off by default, on Settings → Model library → Engine → **Metal GPU capture**
(next to the monitor whose state it reads) and in **Developer tools**, above the per-request latency
waterfall (`specs/request-timing.md`, "Developer tools pane"), where the captured request's
waterfall row shows its trace.

## Orvlet Engine: power modes, bandwidth estimate and GPU trace capture — Per-model GPU power cap (row 2452)

Source: specs/orvlet-engine-power-and-diagnostics.md § Per-model GPU power cap (row 2452)

- A load option `powerLimitWatts` (2–1000 W) stores a cap in the model's `NativeLoadProfile` and in
  its Engine preset. `EngineGPUPowerLimit` writes the AGX accelerator's `AbsoluteTarget`
  (milliwatts) through `IORegistryEntrySetCFProperties` with `SetMaxGPUAbsolutePower: true`, and
  writes `-1000` to remove it. No root helper and no kernel extension are involved; a Mac whose
  driver refuses the property keeps serving without a cap.
- The cap is request-scoped: `EngineModelHost.complete`/`stream` take it when the request is
  admitted and release it when the last capped request ends. The release waits 15 s (a release
  timer is cancelled when another capped model starts). The lowest cap among active capped models
  wins while more than one is loaded.
- Benchmarks are exempt: `EngineBenchmark.run` and `EngineQualitySuite.run` mark a benchmark,
  remove the cap immediately and refuse every cap inside their requests. The next ordinary request
  applies the model's cap again.
- While decoding, `EngineGPUPowerSampler` reads the registry's `FilteredGPUPower` (milliwatts) a few
  times a second between the first and last generated token. The request summary reports
  `gpuPowerLimitWatts`, `gpuPowerWatts` and `energyPerTokenMillijoules` (the mean GPU power over
  the decode interval times its seconds, divided by its output tokens). Model library → Engine →
  Recent requests shows them beside the decode rate, so two limits can be compared. The figure is
  GPU-filter power, not CPU …

## Local relevance tasks

Source: specs/orvlet-engine-relevance-panel.md § Local relevance tasks

Settings → Model library → Relevance lets a user choose an existing local dense BERT
single-logit cross-encoder checkpoint, enter a query and up to 64 complete documents,
and rank those documents on this Mac. The native task contract remains
`specs/hf2000-native-coverage.md`; choosing a folder is not checkpoint acceptance.
The first panel supports that explicit BERT route. It does not substitute a chat or
embedding model, download weights, execute repository code or contact an outside server.

## Native request-ID cancellation — Request IDs and lifecycle

Source: specs/orvlet-engine-request-cancellation.md § Request IDs and lifecycle

Text reranking on `/v1/rerank`, `/rerank`, `/reranking` and `/v1/reranking`
uses the same registry and terminal-response arbitration. Owner requests may supply
the same header hint; reranking does not accept a metadata hint or add metadata to
its task body. Without a header it generates an opaque ID. Its existing result
shape is preserved. LAN-forwarded requests ignore header hints, as chat does.
Registration follows JSON-envelope validation and precedes any model/admission
await. Cancelling a queued or admitted rerank stops its existing connection task;
the responder and shared Host turn remain responsible for releasing their resources.
Other utility and multimodal routes retain their existing disconnect cancellation.

## Orvlet Engine: measured single-request flow (ledger row 1591) — Model stages (opt-in, one request)

Source: specs/orvlet-engine-request-flow-row-1591.md § Model stages (opt-in, one request)

Stage times exist only when the engine measured them inside the model's forward pass. Arming:
the control request `requestFlowArm` (Settings → Model library → Engine, **Measure model stages
of the next request**) arms the next admitted MLX text request; a loopback request can also ask
for itself with the header `X-Orvlet-Stage-Profile: 1`. One request at a time is measured; a
second request admitted while one is being measured is not measured (its flow says why).
`requestFlowCancel` disarms an armed, not yet admitted measurement.

## Orvlet Engine router memory margin (row 2544) — Behaviour

Source: specs/orvlet-engine-router-memory-margin-row-2544.md § Behaviour

- **Setting.** Settings → Model library → Engine → **Router memory margin** holds an optional whole
  number of MiB (`orvletEngineFreeMemoryMarginBytes`). Blank removes the override and turns the
  margin off; `0` is also off. Main validates the same range at the stored-settings, patch and
  Engine-options boundaries (`0` to 1 TiB, integer bytes after the UI conversion) and sends
  `freeMemoryMarginBytes` on `hello` and `configure`. A running Engine applies a saved change through
  its normal reconfiguration; a stopped Engine applies it at its next start.
- **Pre-load policy.** Before a load starts, the router computes the free admission bytes from the
  existing governor and prices the incoming load by the selected checkpoint's weight bytes. If
  `free < incoming + margin`, it unloads the least recently used resident model that is idle and
  unpinned, one at a time, re-reading the memory the unload actually gave back, until the load plus
  margin fits or no eligible model is left. Use order decides, with the model id as a stable
  tie-breaker, exactly like the existing after-refusal eviction. Models with an active or queued
  request and pinned models are never unloaded.
- **No new admission owner.** The margin never refuses a load by itself. If the load still does not
  fit, the governor's existing `resource_pressure` refusal runs and the existing after-refusal LRU
  eviction retries it. The margin is a router policy, so it does not change turn or cache
  reservations, the  …

## Orvlet Engine: bounded local 3D scene generation — 3D panel (desktop app surface)

Source: specs/orvlet-engine-row567-3d-generation.md § 3D panel (desktop app surface)

Settings → Model library → **3D** is the app surface for this endpoint. It lists the engine's chat
models with the `3d_generation` capability (the first is preselected), takes a prompt of 1–4,000
characters and **Generate scene** asks Main to call `POST /v1/3d/generations` with
`response_format: url`. The engine writes the GLB into `{dataRoot}/engine/scenes3d` (the engine's
state directory); Main never writes scene files.

## Orvlet Engine: runtime parity (utilities, rerank, Responses, presets, draft models, benchmark) — Token utilities (llama.cpp and Anthropic shapes)

Source: specs/orvlet-engine-runtime-parity.md § Token utilities (llama.cpp and Anthropic shapes)

- `/apply-template` and `count_tokens` render the prompt with the model's own chat template, tools and
  the tool-choice and response-format instructions, as the request would be generated (thinking off).
  The count equals the `prompt_tokens` a chat request with the same body reports; a test checks this
  on both backends. A prompt longer than the context is still counted (a count never fails for length).
- `add_special: true` adds the tokenizer's beginning-of-sequence token where the model's tokenizer
  defines one. `parse_special: false` tokenizes special-token text as plain text (GGUF; MLX tokenizers
  always parse special tokens, and the answer says so with 400 when `parse_special: false` is sent to an
  MLX model).
- Unknown body fields are refused with 400. The same bodies are accepted under `/v1/tokenize`,
  `/v1/detokenize` and `/v1/apply-template`.
- GGUF uses new CLabGGUF entry points (`lab_gguf_render_chat`, `lab_gguf_tokenize`,
  `lab_gguf_detokenize`); MLX uses the loaded tokenizer and the same `UserInput` preparation the
  generation path uses.

## Orvlet Engine: runtime parity (utilities, rerank, Responses, presets, draft models, benchmark) — Rerank

Source: specs/orvlet-engine-runtime-parity.md § Rerank

`POST /v1/rerank` (also `/rerank`, `/reranking`, `/v1/reranking`), the Jina/Cohere/llama.cpp shape:

## Orvlet Engine: runtime parity (utilities, rerank, Responses, presets, draft models, benchmark) — Presets, aliases and per-model defaults

Source: specs/orvlet-engine-runtime-parity.md § Presets, aliases and per-model defaults

- `alias` (1–64 characters from letters, digits, `.`, `_`, `-`, `:`, `/`) is a name a request can use
  instead of the model id. It must not equal a model id on this Mac or another alias; conflicting
  presets are ignored and reported in `status.presetErrors`. A preset without an alias holds the
  **defaults of that model id** (at most one per model).
- `GET /v1/models` and `/api/tags` list each alias as its own entry (`alias_of: <model id>`), after
  the models. A request naming an alias is served by its model.
- **Sampling defaults** apply to a request only for fields the request leaves out; a request's own
  value always wins. Aliases first, then the model's alias-less defaults, then the engine's defaults.
  Applying a preset changes nothing else about the request: its cache partition, thinking and
  reasoning control, format instruction, raw prompt, tools, stop sequences and every other field are
  kept as sent.
- A preset's `stopSequences` supplies the stop list only when a request leaves it empty. A request's
  non-empty list wins. `systemPrompt` is inserted as a leading system message only when the request
  contains none; an explicit request system message wins. Raw text completions keep their raw prompt
  and do not receive a preset system message. Limits match request stop sequences (1–16 strings,
  each at most 1 KiB) and cap preset system text at 48 KiB.
- **Load settings** (`contextTokens`, `kvBits`, `draftModel`, `draftTokens`): when a request (alias
  or plain  …

## Orvlet Engine: runtime parity (utilities, rerank, Responses, presets, draft models, benchmark) — Existing runtime verification

Source: specs/orvlet-engine-runtime-parity.md § Existing runtime verification

- `swift test`: utilities, rerank and Responses parsing and wire shapes against a fake responder;
  stored responses (GET, input items, DELETE, `previous_response_id` history, `store: false`, eviction
  bounds, 404s) and `/v1/completions` (translation, refusals, raw prompt delivery, streaming shape)
  against a fake responder; with a real model, a raw completion's `prompt_tokens` equals `/tokenize`
  of the same prompt with `add_special: true` (special tokens parsed) on MLX and GGUF;
  preset validation, resolution and defaults precedence; the idle-unload choice; draft checks; the
  receipt shape. With `ORVLET_ENGINE_TEST_MODEL_HOME` (Qwen3-0.6B-4bit MLX, Llama-3.2-1B GGUF, and
  Qwen3-8B-4bit when present): tokenize/detokenize round trips, `apply-template` and `count_tokens`
  equal to a chat request's `prompt_tokens` on both backends, Responses text and function-call turns
  streamed and not, and speculative decoding at temperature 0 producing the same text as without a
  draft.
- `tests/engine-multi-model-residency-process.test.ts` (opt-in, real engine process and cached
  Qwen3-0.6B MLX plus Llama-3.2-1B GGUF): two chat models resident together through `/api/ps` and
  `/v1/models`; a request for the first does not evict the second; the unpinned alias leaves within
  2.8–4.5 s of its own last request for a 3 s idle time while the pinned alias outlives its own; an
  expired model reloads on its next request; Clear cache counts and resets both models' reuse.
  `ServingModelT …

## Orvlet Engine: runtime parity (utilities, rerank, Responses, presets, draft models, benchmark) — Family reference controls (row 2987)

Source: specs/orvlet-engine-runtime-parity.md § Family reference controls (row 2987)

The family evaluator must compare identical thinking settings. `/apply-template` defaults to
thinking off when no thinking control is sent, and honors optional `chat_template_kwargs`,
`enable_thinking`, and `reasoning_effort` identically to `/v1/chat/completions`. A reference
template that defaults to thinking on must receive an explicit `enable_thinking: false` when
comparing thinking-off prompts. KAT-Coder's coder-family configuration selects thinking off
explicitly for both generation arms and its template reference. Historical runs with unequal
settings remain failed and cannot establish a numerical or template defect by themselves.

## Orvlet Engine: logit bias, banned strings and token healing — Request fields

Source: specs/orvlet-engine-sampling-controls.md § Request fields

- `logit_bias`: an object mapping token ids (decimal strings, as OpenAI sends them) to numbers from
  −100 to 100, at most 1,024 entries. The bias is added to that token's raw logit before the
  request's penalties, filters and temperature apply. −100 bans the token outright (its logit becomes −∞);
  any other value is added as is. A token id outside the loaded model's vocabulary is 400 when the
  request runs, naming the id and the vocabulary size. Ids are the loaded model's own (`/tokenize`
  shows them); an MLX and a GGUF build of one model can differ.
- `banned_strings`: at most 32 strings of 1 to 256 bytes (UTF-8, no NUL). The answer never contains
  any of them. Matching is exact and case-sensitive over the generated text (not the prompt).
- `token_healing` (`/v1/completions` only; `true` or `false`, default `false`): see below.

## Orvlet Engine: logit bias, banned strings and token healing — Saved sampling controls

Source: specs/orvlet-engine-sampling-controls.md § Saved sampling controls

Settings → Local models → Presets exposes Logit bias and Banned strings as JSON fields.
Blank inherits defaults; `{}` or `[]` explicitly disables an inherited value. Stored `logitBias`
and `bannedStrings` use the same counts, UTF-8 bounds and numeric limits as request fields.
Request values (including empty containers) take precedence, followed by alias defaults and then
model defaults. These preset defaults apply to text requests resolved through the engine host;
route-level request-field restrictions remain unchanged. Unsupported combinations are rejected
after defaults resolve, before model loading. Controlled requests retain caller cache partitions
and bypass prompt-cache reuse. Token healing remains a raw-completion request option.

## GGUF draft-model-free speculative decoding (v153 row 1224) — Scope

Source: specs/orvlet-engine-self-speculative-decoding-v153-row-1224.md § Scope

The user selects one self-speculation strategy for a GGUF model: the load option or preset field `selfSpeculation` (`ngram-simple`, `ngram-map-k` or `ngram-mod`; Settings → Local models → Load options and the preset editor), or target-native MTP through `mtpDepth` (`specs/orvlet-engine-mtp-speculation.md`, "GGUF target-native MTP"). An absent setting keeps today's ordinary one-token generation. A self-speculation strategy, native MTP and an external `draftModel` are mutually exclusive; `selfSpeculation` on an MLX model, with `parallel > 1`, with an MLX-only cache mode or together with `mtpDepth` or `draftModel` fails validation (preset problems and Load). The setting never triggers a network request, download, provider switch or model selection.

## Orvlet Engine server hardening (rows 2232, 2247, 2262, 2264, 2266, 2259, 2268, 2284, 2256) — Admission and health (2247, 2262)

Source: specs/orvlet-engine-server-hardening.md § Admission and health (2247, 2262)

- At most 9 inference requests (`POST` chat completions, completions, messages, embeddings) are in flight
  (running or waiting for the engine). A tenth gets `503 engine_busy` with `Retry-After: 2`.
- `/health` still answers liveness and adds `busy`, `queued` (in flight minus the one running), `in_flight` and
  `stopping`. While the engine is stopping it answers `503` with `status: "stopping"`.
- A connection that arrives past every connection limit gets a short `503 engine_busy` instead of a reset
  (the unread request is read out first so the close is not a reset).

## Orvlet Engine: serving several requests (priorities, continuous batching, shared KV pool) — Continuous batching with chunked prefill (rows 678, 1120, 1222; GGUF)

Source: specs/orvlet-engine-serving.md § Continuous batching with chunked prefill (rows 678, 1120, 1222; GGUF)

- A GGUF model can be loaded with **`parallel`** slots (1–8; load option, preset field
  `parallel`; default 1, which keeps the one-at-a-time path unchanged). With `parallel` above 1:
  - up to `parallel` chat and raw-completion requests for that model run **at the same time**: they
    take shared turns (a load, unload, other model or exclusive operation still waits for all of
    them and takes the turn alone);
  - one llama.cpp context holds all running requests as separate sequences. Each step is **one**
    `llama_decode` over a batch made of one new token for every generating request plus prompt
    chunks of requests still reading their prompt (**chunked prefill**: at most 512 tokens a step,
    decoding tokens first), so a long prompt never stalls the tokens of the others;
  - each request keeps its own sampler (grammar, tool-call parsing, DRY, log-probabilities,
    reasoning control, stops, cancellation, prompt progress) exactly as on the one-at-a-time path;
    only the forward passes are shared. Sampling after a step runs on the batch thread, one request
    after the other, as in llama.cpp's server (llama.cpp's context is not safe to sample from
    several threads); the per-token work that grows with the answer is bounded instead: streamed chat
    parsing (`common_chat_parse` of the whole output so far) runs at most every 30 ms per request and
    once at the end, instead of after every token, so a long answer does not make every step slower;
  - a request's ** …

## Orvlet Engine: serving several requests (priorities, continuous batching, shared KV pool) — Trusted origins (row 2375)

Source: specs/orvlet-engine-serving.md § Trusted origins (row 2375)

The loopback API refuses every request that carries an `Origin` header (a web page gets no ambient access).
Settings → Model library → Engine monitor → **Trusted browser origins** keeps a list (`orvletEngineTrustedOrigins`,
at most 20, one `scheme://host[:port]` per line; paths, credentials, queries and non-http(s) entries are dropped).
The list reaches the engine as the `trustedOrigins` option, at start and on every `configure` (Main reconfigures a running engine when the list changes, so no restart is needed). A request whose `Origin` is exactly on the list passes
the origin check but still needs the loopback `Host` and the API key (a trusted origin without the key is 401);
every reply to it carries `Access-Control-Allow-Origin: <origin>` and `Vary: Origin`, and an `OPTIONS` preflight
from a trusted origin is answered 200 with the allowed methods and headers (`authorization`, `content-type`,
`x-api-key`). Any other origin stays 403 and gets no CORS header; native clients (no `Origin`) are unchanged. The
key gateway of named API keys keeps refusing every origin. Tests: `tests/trusted-origins.row2375.test.ts`,
`LocalModelServerTests.trustedBrowserOriginsMayCallWithTheKeyAndGetCORSHeaders`. This is also the
behavior row 2570 asks for (a browser-originated request is accepted only from this machine's own
origin or a user-listed host, refused with a clear error otherwise); the engine's own browser chat
page origin is allowed by the same rule (`EngineBrowserChatAPI.isOwnOrigin`,  …

## TensorFold techniques in Orvlet Engine and workbench (rows 1702, 1703, 1704, 1705, 1706) — Row 1706: product path

Source: specs/orvlet-engine-tensorfold-rows-1702-1706.md § Row 1706: product path

- **Owner.** The window's Local Host owns the phone-local lock and every grant: one
  `PhoneControlService` (`packages/services/src/phone-control/phoneControlHost.ts`) persisted to
  `{dataRoot}/phone-control/v1/conversations.json` (directory 0700, file 0600, atomic rename). Keys are
  `workspaceIdentity?.trim() || workspacePath` plus the session id; a remote identity or remote session
  is refused. An unreadable file is an error, never an unlock. Main keeps no phone state; the runtime
  never talks to the device.
- **Compact profile.** A model on this computer gets the Compact tool subset; `PhoneControl` is a user-enabled
  integration and stays in it (`isCompactIntegrationTool`), so an allowed chat is never left without it.
- **Allow this chat.** `/phone` in a local chat opens the Phone control dialog (`usePhoneControlCommand`).
  Android lists `adb devices -l` through the user's own adb (never installed, no LAN scan) and can pair
  over Wireless debugging (`adb pair` with the one-time code on stdin only, then `adb connect` to a
  numeric private IPv4). iPhone takes a user-signed WebDriverAgent URL on loopback or a numeric private
  IPv4 (validated; no redirects, credentials or paths). iPhone Mirroring window pinning is not offered in
  this build. The Host grants only when the conversation's current model is a provider on this Mac
  (loopback endpoint), then sends the new preference to the conversation's open runtime
  (`session/setPhoneControl`; a stopped runtime reads it …

## Orvlet Engine: image input (vision) — Request shapes

Source: specs/orvlet-engine-vision.md § Request shapes

- OpenAI `POST /v1/chat/completions`: a `user` message's `content` may be a list of `text` and
  `image_url` parts. `image_url` is `{"url": "data:<type>;base64,<data>", "detail"?: "auto" | "low" |
  "high"}` (a bare string URL is accepted too). Only `data:` URLs are accepted: `http`, `https`,
  `file` and every other scheme are refused with 400, never fetched.
- Anthropic `POST /v1/messages`: a `user` message may contain `{"type": "image", "source": {"type":
  "base64", "media_type": "<type>", "data": "<data>"}}` blocks. `source.type` `url` and `file` are
  refused with 400.
- Images are accepted in user messages and in tool results. An image in a system, developer or
  assistant message is refused with 400 (it would otherwise be dropped).
- Images in tool results (row 2163): an Anthropic `tool_result` whose `content` holds `image` blocks,
  or an OpenAI `tool` message whose content holds `image_url` parts, is accepted with the same data
  checks and request-wide limits as a user image. Chat templates read images in user turns, so the
  engine keeps the tool result's text (plus a note that images follow) in the tool turn and places the
  images in one user message right after the run of tool results, naming the tool call ids. Audio,
  video and files in a tool result are still refused. Acceptance: on a vision model with a tool
  template the next reply describes the returned image. State owner: `LocalAPIRequest` parsing
  (`EngineImageInput.toolResultContent`, `hoistToolResul …

## Orvlet Engine: image input (vision) — Limits

Source: specs/orvlet-engine-vision.md § Limits

The same ceiling is a desktop setting (row 2637): Settings → Local models → Orvlet Engine →
**Maximum image resolution** (0.25, 0.5, 1 (default), 2 or 4 megapixels), saved as
`orvletEngineImageMaxPixels` (65,536 to 4,194,304) and passed as the engine option
`imageMaxPixels` in `hello` and every `configure`; saving it reconfigures a running engine at once
(absent restores the default). Both paths write the one `EngineImageLimits` store — last writer
wins; the endpoint keeps its wider range. An out-of-range desktop value is dropped by
`buildOrvletEngineOptions` and refused by the schema and the engine. Acceptance: with a vision
model loaded, `count_tokens` for one image returns a lower count after the ceiling is lowered and
the original count after it is restored, without restarting the engine.

## Orvlet Engine: image input (vision) — Video input

Source: specs/orvlet-engine-vision.md § Video input

- A user message part `{type: "video_url", video_url: {url: "data:video/mp4;base64,…"}}` (vLLM's
  shape); `video/mp4`, `video/quicktime` and `video/x-m4v`. Only `data:` URLs: the engine never
  fetches. Anthropic Messages and Responses have no video part and refuse one.
- Limits: one video per request (the whole conversation), at most 24 MiB decoded and 10 minutes long,
  and no images in the same request (these processors take one kind of media per prompt). The video
  is written to a private temporary file (mode 0600) that is removed when the request ends; AVFoundation
  checks that it is a playable video with a video track before any model work. Each violation is 400.
- Frames are bounded before any is decoded, per model type: SmolVLM/SmolVLM2's processor samples at
  most 20 frames at its fixed 384-pixel size (admission counts 96 tokens per frame, 1,920 in all);
  Qwen2-VL, Qwen2.5-VL, Qwen3-VL and Qwen3.5-family vision models get an explicit frame count of 2 frames per second, rounded to an
  even number between 2 and 32, each downscaled to fit 448 × 448 pixels before the model's own
  resizing (admission counts 256 tokens per pair of frames, at most 4,096). The runtime's default
  (2 frames per second without a limit) is never used, so a 10-minute clip is 32 frames, not about
  1,200. AVFoundation reads the duration and the video track's size first: a track larger than
  4,096 pixels on a side is refused (400) without decoding a frame. The exact prompt is then checked
 …

## Orvlet Engine — Lifecycle

Source: specs/orvlet-engine.md § Lifecycle

- The engine starts on demand: the first model request for an Orvlet Engine provider, **Fetch
  models** of such a provider, **Show models on this Mac**, **Load** or **Start** on Settings →
  Local models, opening Settings → **Model library** (its Library and Downloads lists ask the
  Engine for installed models and downloads), or **Start Orvlet Engine** in the menu bar extra.
  Opening Local models reads Main's state and never starts it. Without the app, `orvlet engine up` runs it headless as a daemon that
  the app attaches to when it starts (`specs/persistent-provider-hosts.md`, "Engine daemon from the
  command line").
- **Single engine per data folder (decided 2026-12-07).** Multiple Orvlet windows and the
  `orvlet` CLI targeting the same `{dataBaseDir}` share **one `orvlet-engine`** process via the
  private `engine.sock` provider-host keeper (`specs/persistent-provider-hosts.md`), avoiding
  duplicate weight copies in UMA while keeping Preview and Production data folders strictly
  isolated. Keeping the engine alive after Orvlet quits remains opt-in.
- Main spawns the executable in its own process group behind the parent-death watchdog
  (`@orvlet/shared/parent-death-watchdog`) with stdin, stdout and stderr as pipes. The first stdin
  line is `hello`; the token never appears in argv or the environment.
- Before initializing MLX, the executable defaults `MLX_ENABLE_TF32` to `0` only when
  unset. Float32 inference uses full precision on Metal; float16, bfloat16 and qua …

## Orvlet Engine — Loopback API

Source: specs/orvlet-engine.md § Loopback API

`GET /v1/models`, `POST /v1/chat/completions` (OpenAI, streaming and non-streaming, function
tools, `tool_choice`, `stop`, `stream_options.include_usage`), `POST /v1/messages` (Anthropic,
streaming and non-streaming, `tool_use`/`tool_result`, `stop_sequences`), `POST /v1/embeddings`
(the sentence encoder chosen in settings), `POST /v1/audio/transcriptions`,
`POST /v1/audio/alignments`, `POST /v1/audio/speech` and `GET /v1/audio/voices` (Apple on-device speech; see "Embeddings" and
"Voice" below), and the monitor routes `GET /v1/models/status`, `GET /orvlet/metrics`, `GET /metrics`
and `GET /orvlet/logs` ("Engine monitor"). Sampling fields `temperature`, `top_p`, `top_k`, `min_p`,
`seed`, `presence_penalty`, `frequency_penalty` and `repetition_penalty` are applied. Structured
output (`response_format` `json_object`/`json_schema`, Anthropic `output_config.format`), `strict`
tools, `logprobs`/`top_logprobs` and the Ollama-compatible `/api/chat`, `/api/generate`,
`/api/tags`, `/api/show`, `/api/version`, `/api/ps` and `/api/pull` (no downloads: a recorded
decision) are specified in `specs/orvlet-engine-structured-output.md`. The OpenAI Responses API
(with stored responses kept in memory only) and raw text completions (`POST /v1/completions`, for
fill-in-the-middle editor completions) are specified in `specs/orvlet-engine-runtime-parity.md`.
LM Studio-style stateful chat (`POST /api/v1/chat` with response ids) is specified in
`specs/lmstudio-stateful-chat.md`. Cancelling one runni …

Role alternation. OpenAI and Anthropic clients may send adjacent messages of the same role (Orvlet's
agent sends its skills list and system reminders as `user` messages just before the user's own
message). Some chat templates (Gemma 3, for example) raise
"Conversation roles must alternate user/assistant/..." for that. The engine renders the conversation
as sent first, so models whose templates accept it get exactly the prompt the client sent. If the template
raises an exception (MLX: swift-jinja `TemplateException`; GGUF: the pinned llama.cpp's
`Jinja Exception: ...`, from generation, rendering or the isolated custom-template renderer) and
the conversation has adjacent `system`/`system` or `user`/`user` messages, the engine merges each
such run into one message and renders once more. Texts are joined by a blank line. The images,
videos and audio of merged user messages keep their relative order, and as in any user message
they are placed before the merged text, so a second message's images come before the first
message's text. Assistant and tool messages are never merged. The
merged conversation is what generation, drafts and the token utilities use, so `prompt_tokens`
still agrees with `/apply-template`. A template that still rejects the conversation (or rejects one
with no adjacent same-role messages: a `tool` message in Gemma 3's template, which has no tool
turn, or any system message in Gemma 2's, which has no system role) fails the request with 400
and the template's own …

- `/v1/models` lists the chat models found on this Mac, the loaded one first with its
  `context_length`, then the embedding encoder chosen in settings (when there is one and it is on
  this Mac), then `apple-speech-recognition` (`capabilities: ["transcription"]`) and `apple-speech`
  (`capabilities: ["speech"]`, with `voice_count` and `sample_rate`). `owned_by` is `orvlet-engine`.
- Each chat model carries `supports_tools`, whether the engine accepts function tools for it. An
  MLX model supports tools when its effective chat template (the installed one, or a saved custom
  template) renders tool definitions (it references the `tools` identifier as a whole word, not
  merely historical `tool_calls` or `<｜tool▁call▁begin｜>` markers as in DeepSeek-R1-Distill and
  DeepCoder templates that silently drop `tools`) and it is neither a reasoning-only model nor a
  document recognizer; gpt-oss uses the engine's Harmony renderer and supports tools. An installed
  template that unconditionally opens `<think>` in its generation prompt without an
  `enable_thinking` switch (for example DeepSeek-R1-Distill derivatives such as DeepCoder-14B) is
  also recognized as an always-on reasoning protocol even when the checkpoint name does not carry
  `deepseek-r1` or `r1-distill`. The effective installed template is read in the template editor's
  order (`chat_template.jinja`, `chat_template.json`, then `tokenizer_config.json`, whose `tool_use`
  variant is the one a request with tools renders).  …

## Orvlet Engine — Embeddings

Source: specs/orvlet-engine.md § Embeddings

- The embedding encoder is a **setting**, never a request parameter: Settings → Model library →
  Library → **Use for embeddings** on an embedding row stores its id as `orvletEmbeddingModel`, and
  Main passes it to the engine as `options.embeddingModel` in `hello` and `configure`. **Stop using
  for embeddings** clears it. An API request cannot choose or swap the encoder.
- `POST /v1/embeddings` (OpenAI shape: `model`, `input` string or up to 64 strings with at most
  64 KiB combined, `encoding_format` `float`/`base64`, `dimensions` only when it equals the model's)
  serves only that encoder. `model` must be its id; any other id is 404 naming the configured one.
  Without a configured encoder the answer is 400 "Choose an embedding model in Settings → Model
  library". A configured id that is no longer on this Mac, or is not a sentence encoder, is 404.
- The local request extension `"orvlet": {"embedding_profile": "checkpoint"}` selects
  the admitted dense sentence checkpoint's original truncation, pooling and optional
  normalization for that request. The response identifies the effective pipeline in
  `orvlet.embedding_pipeline`. The default profile retains complete windows and L2
  normalization for existing callers and indexes. Unsupported backends refuse the
  extension. This does not change the selected model or saved settings; see
  original sentence pipeline (`specs/hf2000-native-coverage.md#explicit-original-sentence-pipeline`).
- The encoder loads on the first requ …

## Orvlet Engine — Transcription (`POST /v1/audio/transcriptions`)

Source: specs/orvlet-engine.md § Transcription (`POST /v1/audio/transcriptions`)

- OpenAI shape: `multipart/form-data` with one `file` (WAV, MP3, M4A, AIFF, FLAC or CAF by file
  name, at most 25 MiB, 0.1 s to 10 minutes, 8–192 kHz, up to 8 channels), `model`
  (`apple-speech-recognition`), optional `language` (a BCP-47 tag; absent means the Mac's current
  locale), `response_format` `json` (default), `text`, `verbose_json`, `srt` or `vtt`,
  `timestamp_granularities[]` (`word` and/or `segment`, verbose JSON only), and `temperature` only 0.
  `prompt`, streaming without diarization and any other field are refused with 400, never ignored.
  The upload is written to a private temporary folder (mode 0700, file 0600) for `AVAudioFile` and
  deleted before the answer.
- Recognition: `SpeechAnalyzer` with a `SpeechTranscriber` (`.transcription` preset) for the
  resolved locale, falling back to a `DictationTranscriber` when only the dictation model is
  installed; both run on device. Like the voice helper (`specs/voice-input.md`), the engine treats
  `SpeechAnalyzer` as needing no speech-recognition authorization (Apple's API declares none; not
  yet observed on a Mac where it is `notDetermined`, see Verification). The engine still reads the speech-recognition authorization **without requesting it**
  (`SFSpeechRecognizer.authorizationStatus()`): when the user denied it (or it is restricted) the
  request is refused with 403 and the System Settings path, so a "no" is respected.
- The engine never downloads a speech model: a language whose model is not installed …

## Orvlet Engine — Model library, Browse and Downloads

Source: specs/orvlet-engine.md § Model library, Browse and Downloads

Settings → **Model library** (`specs/settings-structure.md`) has three tabs. Everything network
related runs in the engine, not in the renderer, the Host or Main: downloads outlive a window, run
once per Orvlet instance, and use the engine's own `URLSession`. The logic is ported from the earlier project's
relicensed Hub sources (`HubDownloadClient.swift`, `HubResumeFiles.swift`, `HubGGUFVariants.swift`,
`HubInstallFit.swift`, `HubSearchFilters.swift`) into `HubClient.swift`, `HubCatalog.swift`,
`HubLicense.swift` and `ModelDownloads.swift`; the earlier project's SwiftUI manager and ModelScope support are
not copied.

Decision (2026-09-26): downloads live in the engine rather than the Host (one Host per window would
run duplicate downloads, and a closed window would stop them) or Main (which owns processes, not
state). Opening Model library therefore starts the engine (no model is loaded and no network request
is made by starting it); Settings → Local models still never does.

- **Library** lists `listModels` (above) in one table: name, source, format, quantization, size on
  disk, context, capabilities, an estimate row and fit badge (`packages/shared/src/local-model-fit.ts`,
  weights plus a 16-bit KV cache at the chosen context plus the engine's overhead; "Engine monitor",
  "Memory estimate") and license. Actions: **Use in chat** (chat models: loads the model if not
  already resident, ensures an enabled Orvlet Engine provider has it registered and enabled, queues a
  workspace-scoped composer selection handoff, and returns directly to workspace chat), **Load in
  Engine** / **Unload** (chat models), **Show in Finder**, and **Delete** only for Orvlet's own
  folder (after a confirmation naming the size; permanent). Models in LM Studio or Ollama offer
  **Open LM Studio** / **Open Ollama** when the app is installed and say to remove them there; the
  Hugging Face cache says to use `hf cache delete`. Orvlet never deletes or changes another app's
  cache. `deleteModel` refuses any path that does not resolve inside the models folder (symbolic
  links are resolved first) and any id not from Orvlet's folder.
- **Browse** searches Hugging Face or ModelScope only after the user selects a source and presses
  Search (no request on opening, no fixed vendor/model catalog). Hugging Face uses
  `GET https://huggingface.co/api/models?search=…&filter=mlx|gguf`; ModelScope uses its documented
  model search API. Both accept an optional author, task and sort, re …

## Orvlet Engine — Streamed compaction progress and overflow retry (row 2638)

Source: specs/orvlet-engine.md § Streamed compaction progress and overflow retry (row 2638)

Acceptance: `EngineAPIContextCompactionProgressRow2638Tests` (fixture tokenizer) runs a streamed
compaction whose progress chunks all precede the first answer chunk and carry no note, a model whose
real window is smaller than its listing fails once and answers after the recovery (measured prompts
strictly decrease), and a non-streamed overflow answers instead of returning 400 while the same
overflow without compaction stays a 400. Real run: the release engine, Qwen3-0.6B-4bit at 512 tokens,
a six-turn conversation of 1000 prompt tokens; `measuring` (1000 tokens) at 17 ms, `folding`
(455 tokens, 5 turns) at 23 ms, `compacted` at 23 ms, the answer's first text at 64 ms, and the turn
finished with the correct last-changed file (receipt `w65-20261030/2638`).
Setting: Settings → Local models → Orvlet Engine → **Compact and retry on context overflow**
(`orvletEngineApiCompaction`, off by default) passes `apiCompaction: true` in `hello`. It applies
the next time the engine starts; a per-request `orvlet_compaction: true` needs no setting.

## Orvlet Engine — Server-side research mode (row 2021)

Source: specs/orvlet-engine.md § Server-side research mode (row 2021)

Off by default. `orvlet_research: true` on a request, or the engine option `apiResearch` (Settings →
Web search → Local API research), turns it on. The desktop setting takes effect at Engine start.
While it is off, the engine performs no
name resolution, connection or read for research; a test asserts the fixture provider receives zero
requests.

## Orvlet Engine — Local models page and menu bar

Source: specs/orvlet-engine.md § Local models page and menu bar

- Settings → Local models shows an **Orvlet Engine** card above the third-party runtimes: process
  state (not included, not running, starting, running on 127.0.0.1:port, stopped with an error),
  version, the loaded model (format, size, context, load time, tool support) with **Use in chat** and **Unload**,
  memory (engine footprint, reserved, budget, free, pressure) and prompt reuse, **Start**/**Stop**,
  **Add as provider** or **Open provider**, and on request (**Show models on this Mac**) the models
  it found with a fit badge, **Load**, and **Use in chat**. Third-party local runtime cards
  (`LocalRuntimeCard` / `LocalModelRow`) also offer **Use in chat** on chat models when the server
  does not require an unconfigured API key: it loads the model when not yet resident and the runtime
  supports explicit loading, ensures a matching enabled provider has the model registered and
  enabled, queues the workspace-scoped composer handoff (`workspaceIdentity?.trim() || workspacePath`),
  and returns from Settings directly to workspace chat. If no workspace is open, it loads and
  enables the model and informs the user. Failure keeps the user in Settings with the error; nothing
  retries on its own.
- The menu bar extra (when shown) has a status line ("Orvlet Engine: Qwen3-8B-4bit (4.3 GB)",
  "…: stopped", "…: not included") with **Unload Model** and **Start/Stop Orvlet Engine**.
  Decided 2026-09-29, the extra is also the engine's small control surface (the honest analogue of
 …

## Orvlet Engine — Engine monitor

Source: specs/orvlet-engine.md § Engine monitor

Decided 2026-09-26: the engine keeps local, in-memory telemetry about its own work and a
size-capped log file, and Orvlet shows them natively on Settings → Model library → **Engine**. There
is no separate web console. Nothing leaves this Mac: no upload, no crash reporting, no analytics;
the numbers exist only in the engine process (and the log file in Orvlet's data folder) and are
reachable only with the engine's token or through Main.

## Orvlet Engine — Engine page (Settings → Model library → Engine)

Source: specs/orvlet-engine.md § Engine page (Settings → Model library → Engine)

- Shows the process and model state; live generation tokens per second with a sparkline of the
  recent requests; time to first token (last and median); requests (total and by outcome); memory
  bars (weights, KV cache, other engine memory, free) against physical memory with the pressure
  level; prompt-cache statistics; a recent-requests table; and the log tail with a level filter and
  text filter, plus **Reveal log file** (Finder) when the file exists.
- **Power** and **Weight bandwidth**: the power mode and what it throttles now, and the effective
  weight-bandwidth estimate against the chip's published peak
  (`specs/orvlet-engine-power-and-diagnostics.md`).
- **Speculative decoding** (only while the loaded model has a draft model,
  `specs/orvlet-engine-runtime-parity.md` "Draft models"): the draft model, the tokens it proposes
  per verification step, and the acceptance rate so far (`status.model.draftAcceptance`: draft
  tokens the loaded model accepted over those proposed since the draft was loaded, as the engine
  reports it; "—" before the first speculative request) with a meter. Beside it, **Latest
  speculative verification** shows the most recent completed decode's own counts from
  `status.model.speculativeVerification` (draft proposals, target verification, accepted and
  rejected draft tokens, emitted tokens) in verifier order, for draft models and native MTP alike
  (`specs/orvlet-engine-speculative-verification-monitor.md`). These are per-request totals, no …

## Orvlet Engine — Real desktop verification (2026-09-26, isolated profiles, `--use-mock-keychain`)

Source: specs/orvlet-engine.md § Real desktop verification (2026-09-26, isolated profiles, `--use-mock-keychain`)

- Settings → Local models showed the Orvlet Engine card as not running (the engine was not started
  at startup). Add as provider started the engine and Fetch models listed the two MLX models on the
  profile's Hugging Face cache with 40K context and fit badges; the added model became the default.
- A chat and an agent task ("create hello.txt … then list the folder", Write and Bash tool calls with
  one approval) completed on Qwen3-8B-4bit; the file had the requested content.
- Two instances at once got separate engines on separate ports (62800 and 62834); each answered 401
  without a token or with a random one and 403 with an `Origin`; the second instance's chat reached
  only its own engine. The token appears in neither the engine's argv nor its environment.
- `kill -9` of Main with a model loaded: the engine was gone within 100 ms, nothing from the app was
  left after 3.5 s; again for an idle engine (≤ 200 ms). SIGTERM to Main (quit) stopped the engine
  within 200 ms. Stop on the card stopped it; its watchdog shell ended 3 s later.
- Load, Unload and Show models on this Mac worked from the card. Not verified in the real app: the
  menu bar extra's engine section (pure status line unit-tested only), GGUF through the app,
  embeddings, idle unload after 15 minutes, the crash-loop hold.

## Orvlet Engine — Engine API examples

Source: specs/orvlet-engine.md § Engine API examples

Settings → Engine API reads Main's existing process and authenticated loopback
catalog without starting it. Ordinary snapshots exclude the token. The separate
explicit Reveal key / Copy key command returns it only for the current expected
epoch, transiently to the local settings page. Safe default cURL/fetch snippets use
`ORVLET_API_KEY`; see `specs/engine-api-snippets.md` for disclosure, stale-response
and qualification boundaries.

## Orvlet Engine — Hugging Face mirror for file downloads (row 2464)

Source: specs/orvlet-engine.md § Hugging Face mirror for file downloads (row 2464)

`hello.options.network.huggingFaceMirror` names a mirror (`https://host[/prefix]`; `http://` only for this Mac; no credentials, query or
fragment; anything else is ignored). Settings → Privacy & network → **Hugging Face mirror** writes it; the engine reads it when it starts.
Downloads from Hugging Face then fetch **file bytes** from the mirror.

**Not run:** the Settings → Privacy & network mirror text input was not typed into in a packaged Electron window (it has its
component-level validation test and w64 engine-options mapping); mirror traffic uses loopback HTTP servers under test control rather
than a third-party mirror.

## Orvlet guide skill (row 1682) — Verification

Source: specs/orvlet-guide-skill.md § Verification

- `tests/orvlet-guide-skill-row1682.test.ts`: the generator is deterministic (freshness against later
  spec edits is the release `--check`, so other changes are not failed for touching a spec); the compaction threshold entry exists with its Settings path and source; the
  skill parses as a valid skill with the bundled docs next to it.
- Real-model acceptance (owner-gated on an installed local model, networking denied): asking how to
  change the automatic compaction threshold answers with Settings → Agent behavior → Automatic
  compaction and cites `specs/model-context-compaction.md`; an unrelated question gets the
  not-covered answer.

## orvlet:// links for recipes and MCP servers — Confirmation sheet

Source: specs/orvlet-links.md § Confirmation sheet

- a notice that the link came from outside Orvlet, that anyone can make such a link, and that
  nothing is saved or run until the confirm button is pressed;
- **Recipe:** title, description, instructions, the prompt (exact text), every parameter (type,
  required, default, options), model, reasoning and mode, the success check command (exact text,
  with a note that it runs only when the user starts the recipe from the recipe dialog, in the
  command sandbox, and for a project recipe only in a trusted folder), the suggested schedule (not
  scheduled by importing), where to save (Your recipes, or This project for a local project) and
  the file name. **Save recipe** calls `saveRecipe` without overwrite, so an existing recipe of the
  same name is never replaced ("A recipe named … already exists."). Nothing starts.
- **MCP server:** name, description, server name, the command and each argument on its own line
  (exact text), each environment variable name with its description and an optional value field
  (values are typed by the user, stored in the MCP configuration file like values entered in
  Settings → MCP), or the URL and transport; the notes (unusual launcher, plain http on this Mac);
  the extension allowlist decision (`specs/extension-allowlist.md`); a clash with an existing
  server name. **Add server** is disabled while the allowlist blocks the server or the name is
  taken. The entry is written as a user MCP server that is **off** unless the user turns on "Turn
  on …

## Orvlet Native macOS Menu Bar Companion — Architecture and Single Ownership

Source: specs/orvlet-menubar-companion.md § Architecture and Single Ownership

- **Shared Swift 6 Core (`apps/orvlet-mac/Sources/OrvletMacCore/`):**
  1. `CompanionSecurityGuard.swift`: scrubs child environments (`AWS_*`, `*SECRET*`, `*TOKEN*`,
     `*KEY*`), pins BLAS/OpenMP single-thread variables (`OMP_NUM_THREADS`, `OPENBLAS_NUM_THREADS`,
     `VECLIB_MAXIMUM_THREADS`, `MKL_NUM_THREADS`, `NUMEXPR_NUM_THREADS`,
     `PYTHONDONTWRITEBYTECODE=1`), and sanitizes display text (redacting private/link-local IPs,
     personal home/volume paths, and non-ASCII dashes).
  2. `CompanionModels.swift`: immutable `Sendable` models for warm daemon states
     (`COLD`, `WARMING`, `WARM RESIDENT`), compute controls (`--auto-k` K=1/4/8, `--json-mode`
     RFC 8259, speculation `Off` / `AMTP` / `OctoTree-8`), `NativeTensorCapabilities`
     (`MTL4 Native Tensor Ready` via `mpp_metallib_ready` with `gpuProbed == false`), AMTP Trap #1
     `K*=0` backoff guard, and 34-IDE auto-wire status.
  3. `WarmDaemonManager.swift`: Swift 6 `actor OrvletWarmDaemonManager` managing a persistent
     `--daemon` helper over newline-delimited JSON-RPC stdin/stdout with serialized turns,
     scrubbed child environment, automatic crash recovery, transparent one-shot fallback, and
     live `COLD / WARMING / WARM RESIDENT` plus `lastTTFTMilliseconds` snapshots.
  4. `LoopbackSSEServer.swift`: `OrvletLoopbackSSEServer` bound strictly to `127.0.0.1` via
     `NWListener`, enforcing strict DNS-rebinding `Host` header validation (`127.0.0.1:<port>` or
     `localhost:<port>`), serving `/heal …

## Summarize up to here (partial compaction) — Admission (CLI, `manual-compact-handlers.ts`)

Source: specs/partial-compaction.md § Admission (CLI, `manual-compact-handlers.ts`)

- The target resolves through the projection's row target resolver with the new action
  `summarizeUpTo`: the row must be a real user row with a canonical message id; otherwise the
  command fails (`V4RowTranslationError`).
- Unlike `/compact`, "Summarize up to here" is never queued: while a turn, a compaction or other
  work runs, or a prompt waits in the queue, it is refused with `activeTurn` ("Wait for the task to
  finish before summarizing up to a message."), because a queued run would summarize a conversation
  the user did not look at. The compaction lock is unchanged (one compaction at a time).
- Accepted, it starts the manual compaction turn with the runtime input
  `/compact --up-to=<messageId>` (`parseCompactUpToMessageId`); hydration hides it like every
  `/compact` input, and `parseCompactCommand` drops the `--up-to=` token from the instructions.

## Summarize up to here (partial compaction) — The split (core, `runtime/helpers/compact-up-to.ts`)

Source: specs/partial-compaction.md § The split (core, `runtime/helpers/compact-up-to.ts`)

- **Stored side.** `resolvePersistedCompactUpTo` reads the active stored conversation (the same
  filter the automatic tail uses), finds the chosen message and refuses when it is missing, not a
  user message, or the first message ("Nothing comes before this message to summarize."). A refusal
  here is a failed compaction (the divider says it failed): no summary is requested and nothing
  changes. The kept
  messages are the chosen one through the last one: the compaction boundary's `preservedSegment`
  is `{ anchorMessageId: <summary>, headMessageId: <chosen>, tailMessageId: <last> }` and
  `keptMessageCount` their number, so a reloaded session rebuilds summary + kept messages + later
  turns through the existing hydrator (`compactActiveSessionMessages`).
- **Runtime side.** The in-memory history is split at the same place by the rule the automatic tail
  already uses to match the two sides: assistant-started rounds counted from the end
  (`roundsAfter`), plus the number of user messages from the chosen one to the end of its round
  (`userMessagesFromTarget`, 1 unless prompts were queued back to back). Everything before is
  summarized; the chosen prompt, its attachments and everything after are kept verbatim
  (`selectCompactEntriesUpTo`). When the two sides do not match, the compaction fails with "the
  conversation in memory does not match the stored one" and nothing changes.
- The summary request, custom compaction providers, the summary message, the boundary, the
  comp …

## Summarize up to here (partial compaction) — Verification

Source: specs/partial-compaction.md § Verification

- `apps/orvlet-cli/packages/core/test/compact-up-to.row1741.test.ts`: the runtime split (rounds
  after, queued prompts, attachments kept with the prompt, mismatch refused) and the
  `/compact --up-to=` parsing.
- `apps/orvlet-cli/packages/bootstrap/test/v4-summarize-up-to.row1741.test.ts`: the real protocol
  agent and a scripted model: three turns, `compact` with `upTo` the second prompt; the summary
  request holds only the first turn; the next turn's request holds the summary and the second and
  third turns verbatim and the divider marker reports both token counts; a new agent process on the
  same storage rebuilds the same history from the stored boundary (summary, then the second prompt
  onward; the first turn absent); the first prompt requests no summary (the runtime refuses it), and
  a request while a turn runs is refused with `activeTurn`.
- `packages/ui/test/summarizeUpToAction.row1741.test.tsx`: the action's visibility rules and the
  divider's saved-context text.

## Passkey-gated shared access (row 1515) — Settings UI and Host routing (wave 4)

Source: specs/passkey-shared-access-row1515.md § Settings UI and Host routing (wave 4)

The passkey operations travel the same path as every other LAN-sharing action:
shared Host request/result operations (`lanPasskey*` in
`@orvlet/shared/orvlet-engine`), answered in Main by
`answerOrvletEngineRequest` against the LAN sharing service's
`LanPasskeyMethods`, bridged by `orvletEngineMainBridge`, exposed on
`OrvletEnginePort` and as `*OrvletEngineLanPasskey*` settings operations.
Request/result shapes are schema-validated at the shared boundary; session and
recovery secrets appear only in the direct answer to the operation that mints
them (sign-in, recovery generate/redeem), never in views or state.
Settings → Model library → Engine → Share on the local network shows a passkey
section when the view carries passkey summaries: gating toggle, credential and
session lists with revoke actions, enrollment and sign-in through
`navigator.credentials` (base64url ↔ `ArrayBuffer` conversion in the UI), and
recovery-code generate/redeem. A minted session token is kept only in component
memory and attached to Start sharing and Copy key while gating is on. Where
WebAuthn is unavailable the enrollment/sign-in actions are hidden and the rest
still works. The Swift gateway per-HTTP-request demand is unchanged: the LAN
key remains the enforced credential there.

## Peer environments: routes, scoped grants, links (rows 3024, 3064, 3063, 3026, 3027, 3025, 3065, 3068, 3052) — Scoped grants (row 3063)

Source: specs/peer-environments.md § Scoped grants (row 3063)

- Pairing (Settings → Remote control → Pair a device, and the `orvlet environment pair --scope <s>` CLI) takes
  repeated scopes. Any scope given **replaces** the default; omitting every scope grants every permission, and
  the UI says that this includes access management (`access:write`).
- `terminal:operate` and `orchestration:operate` can start work that mints any scope, so a grant that holds
  either is shown as "can act with any permission"; a narrower client omits both.
- Re-pairing replaces the stored grant; reconnecting never changes it.
- The host enforces scopes per request using a deny-by-default route scope table (`specs/remote-control.md`,
  "Scoped grants and peer environments"): `orchestration:read` reads tasks, provider limits, offline pull
  requests, shared artifacts, resources and read-only source-control lookups; `orchestration:operate` is needed
  to approve, deny, answer, reply, stop, start, upload or suggest artifact changes; `diagnostics:read` reads
  usage totals; `source-control:write` is needed for mutating source-control actions. A device paired before
  scopes existed keeps its old capability set (read + operate).
- Grouped checkouts: shared settings may change only when the client holds `orchestration:operate` for **every**
  member environment of the group.
- A direct client's scopes are separate from what a task's agent may do: a grant never raises an agent's
  approval level, and high-risk approvals still require the Mac.

## Peer environments: routes, scoped grants, links (rows 3024, 3064, 3063, 3026, 3027, 3025, 3065, 3068, 3052) — Links (rows 3026, 3027)

Source: specs/peer-environments.md § Links (rows 3026, 3027)

- Off until **Allow environment links** (Settings → Experimental / Labs) is on, on both machines. While off the
  host refuses link requests and starts no work over a link.
- A link is made with a pairing code and an **access ceiling**: `full` (`orchestration:read`,
  `orchestration:operate`, `diagnostics:read`, `source-control:write`), `limited` (`orchestration:read`,
  `orchestration:operate`) or `read` (`orchestration:read`). A link never holds settings, terminal,
  filesystem or access scopes.
- On the host the link shows as an outside agent ("Linked environment <name>"); threads it starts are marked
  with the originating machine.
- Below `full`, the link may change only threads it started, and project setup scripts are skipped for its tasks.
- Either side may revoke; the link expires 30 days after it was made.
- A delegation from a thread in a managed worktree project names the **parent** project (its folder name), not the worktree
  folder: the other machine knows the repository. Naming a project by id (`projectId`) is unaffected.
- **Delegate** (row 3027): an agent calls `delegate_task` with a target environment and optional project; the task
  runs there as an ordinary thread, the parent wakes with the result, delegations are journaled on disk so they
  survive a restart, and a revoked or removed link fails the task with that reason. On delivery the parent task is
  resumed before the result is sent, because after an app restart its session target is not loaded yet;  …

## Peer environments: routes, scoped grants, links (rows 3024, 3064, 3063, 3026, 3027, 3025, 3065, 3068, 3052) — Host-header multi-name resolution

Source: specs/peer-environments.md § Host-header multi-name resolution

- **Accepted `Host` values:**
  1. The listener's exact bound `address:port` (`expectedHost`).
  2. Validated SAN entries (`IP` and `DNS`, never wildcards) parsed from the listener's active pinned
     X.509 certificate (`subjectAltName`), matched strictly at the listener's actual bound port
     (`<sanHost>:<boundPort>`, or bare `<sanHost>` when bound on `443`). Generating a new
     certificate embeds this Mac's active LAN/Tailscale interface addresses alongside the bound
     address and `localhost`/`127.0.0.1`; existing valid certificates are never silently resealed on
     restart.
  3. The active Tailscale HTTPS `.ts.net` name while published (`setExtraHost`).
  4. User-configured `allowedHosts` entries (up to 8 exact `host[:port]` names in Settings → Remote
     control → "Other names this Mac answers to") for SSH forwards, custom DNS names, or a
     user-owned relay. An entry with an explicit port matches only that port; a bare hostname matches
     default HTTPS (`443`) and the bound port.
- **Refusal and Origin invariants:**
  - Trailing DNS dots and uppercase host characters are normalized before comparison; default `:443`
    is normalized for HTTPS bare hostnames.
  - Any unknown, wildcard, malformed, or unlisted `Host` is refused with `421` (HTTP and WebSocket
    upgrades alike).
  - `Origin`, when present, must match the exact `https://<requestHost>` the request arrived on
    (never another allowed host on the same listener), otherwise `403`.

## Peer environments: routes, scoped grants, links (rows 3024, 3064, 3063, 3026, 3027, 3025, 3065, 3068, 3052) — Batch linking of multiple peer environments

Source: specs/peer-environments.md § Batch linking of multiple peer environments

Settings → Remote control → Environments provides a **Link several…** workflow
(`LinkSeveralEnvironmentsDialog`) for linking multiple peer environments in one operation (as well as
initiating a transitive link through a connected `full`-access peer):

## Peer environments: routes, scoped grants, links (rows 3024, 3064, 3063, 3026, 3027, 3025, 3065, 3068, 3052) — Interactive Machine Topology Map UI

Source: specs/peer-environments.md § Interactive Machine Topology Map UI

Settings → Remote control → Environments includes a `SegmentedControl` toggle between **Topology
map** and **List** view (`packages/ui/src/settings/peer-map/`):

## Peer environments: routes, scoped grants, links (rows 3024, 3064, 3063, 3026, 3027, 3025, 3065, 3068, 3052) — Verified limits (what the checks do and do not cover)

Source: specs/peer-environments.md § Verified limits (what the checks do and do not cover)

- Host-header multi-name resolution covers the bound address, SAN-verified certificate IPs/DNS names
  at the bound port, Tailscale HTTPS `.ts.net`, and up to 8 user-configured `allowedHosts` entries
  (verified over real pinned HTTPS listeners including unknown-host `421` refusal and cross-host
  `Origin` `403` refusal). Wildcard SANs are never accepted.
- Transitive pairing brokering, sliding peer/DPoP session renewal, and read-only remote thread
  browsing are verified end-to-end against real in-process pinned HTTPS listeners with injected clocks
  and fake encryption; real multi-Mac LAN/Tailscale hardware tests remain unrun in unit CI.
- `tests/peer-environments-row3261-dpop-renewal.test.ts` runs two real instances over live
  `https://127.0.0.1`: it pins the host certificate, refuses a second host whose certificate does not
  match the pin (before any pairing code or token is sent), completes the initial handshake, accepts
  proofs inside the ±60 s skew window and refuses proofs outside it, refuses a replayed `(jkt, jti)`,
  slides an expired-half DPoP window and its peer link, rotates the DPoP key (old key refused, new
  key accepted, expiry unchanged), and proves the linked environment stays connected on the same
  active route when its expiry is renewed automatically.
- The re-check on a network change uses a poll of the interface list (10 s); it is exercised with a fake interface
  list, not a real network change. Returning to the app uses the power-resume and window …

## Local performance traces

Source: specs/performance-tracing.md § Local performance traces

Settings → Diagnostics → **Performance trace** records Electron/Chromium timing events for all
Orvlet processes. The user starts recording, reproduces the slow action, then chooses **Stop
recording** and **Save trace…**. Nothing starts automatically, is uploaded, or is sent to a
model. The UI explains that traces can include URLs, file paths and function names and stay on this computer.

## Permission profiles — Goal

Source: specs/permission-profiles.md § Goal

A permission profile is a named bundle of the settings that decide how far the agent may act
without asking: the command sandbox mode, its network setting and allowed hosts, extra writable
folders, "Run sandboxed commands without asking", and a default approval mode for the composer.
The user picks one per task (composer) or applies one to a project (Settings → Command sandbox),
instead of setting five controls every time.

## Permission profiles — Per project

Source: specs/permission-profiles.md § Per project

Settings → Command sandbox → **Permission profiles** lists the built-in and user profiles with a
summary of each. **Apply to project** copies the profile's sandbox fields into the project's own
policy (the project keeps its environment policy) and records the profile id as `policy.profile`;
the page then says the project's settings were applied from that profile. Later edits to the
profile do not change the project, and changing a sandbox field of the project by hand drops the
label. When the profile widens the project's current policy the same confirmation ("Use <name> for
this project?") opens first. A profile's approval mode is not a project setting and is ignored here.

## Provider hosts that survive a restart — Setting and visibility

Source: specs/persistent-provider-hosts.md § Setting and visibility

- Settings → **Local models** → **Keep the Orvlet Engine running after Orvlet quits**
  (`orvletEngineKeepRunning`, default `false`), with **Stop after** (`orvletEngineKeepRunningIdleMinutes`:
  10, 30 (default), 120 or 480 minutes without Orvlet attached).
- While a kept engine runs without Orvlet it is visible in Activity Monitor as `orvlet-engine` and
  `Orvlet provider host` (the keeper's process title). After a restart the reattached engine shows on
  the Orvlet Engine card like any running engine (its loaded model included). **End all** (on the
  same page) ends every kept provider host of this data folder at once, including one in use.
  A "Kept running since …" label is a follow-up, not done.
- Turning the setting off does not end a kept engine immediately; the next quit stops it as usual.
  **End all** ends it now.

## Provider hosts that survive a restart — CLI parity: load options, estimates, import and chat (decided 2026-10-06)

Source: specs/persistent-provider-hosts.md § CLI parity: load options, estimates, import and chat (decided 2026-10-06)

- **Load options.** The control `load` carries the fields listed above; the engine's own
  validation (`EngineControl.loadProfile`) remains the authority. `keepLoaded` and
  `idleUnloadSeconds` set that slot's residency for as long as it stays loaded
  (`specs/orvlet-engine-runtime-parity.md`, "Residency set at load or by a request"). `preset`
  names an alias.
- **Import.** The CLI copies or links, and **never moves**, the user's file. The default is
  `--copy`; `--hard-link` needs the same volume (a cross-volume link fails and suggests `--copy`);
  `--symlink` links to the resolved source path. The destination is
  `<models folder>/<owner>--<name>[--<variant>]/`, named like downloads (GGUF adds the file's name
  as the variant). The models folder is the running engine's `status.modelsDirectory`, else the one
  `buildOrvletEngineOptions` derives from the desktop settings, so import works without the
  daemon. `--repository` defaults to `local/<source name>`. Names come from the path the user
  gives, and content is read through its resolved target, so a Hugging Face cache link (whose blob
  is named by its hash) keeps its file name; a link inside the models folder counts as inside it. Work happens in a hidden staging
  folder inside the models folder, renamed into place only when complete, so discovery never sees
  a half-written model; a failure removes the staging folder and nothing else. The folder gets a
  `.orvlet-model.json` record: `{source: "local", imported: true, i …

## Terminals that keep running after quit — Goal

Source: specs/persistent-terminals.md § Goal

With **Keep terminals running after quit** on (Settings → Terminal, off by default), the integrated
terminal's shells keep running when a window closes or Orvlet quits, and the next window that opens
the same local project reattaches to them with their scrollback. A long build, a dev server or an
SSH session survives a restart of the app. With the setting off nothing changes: shells are owned
by the window's Local Host and end with it (`specs/process-lifecycle.md`).

## Terminals that keep running after quit — Version handshake

Source: specs/persistent-terminals.md § Version handshake

- **Frozen contract (every version from 2 on).** The hello line keeps the shape
  `{"t":"hello","v","token"}`. A hello with the right token and another `v` is answered with
  `{"t":"incompatible","v":<host version>,"pid"}` (never with `ready`), and on that connection the
  host then accepts only `{"t":"terminate"}`, which it answers with `{"t":"terminating"}` before it
  ends every session and exits like `killAll`. An incompatible connection is not authenticated: it
  cannot list, attach, write or create, does not count as a client for the idle limit and is closed
  after 2 s unless it terminates the host. A wrong token still gets no reply.
- **The client** (`terminalHostClient.ts`) treats `ready` with another `v`, `incompatible`, and a
  close or timeout right after its hello as a host of another version
  (`TerminalHostIncompatibleError`; a close means the pre-handshake version 1 or a host that
  answers nothing).
- **Ending it** (`terminateIncompatibleTerminalHost`), in this order: `terminate` after
  `incompatible` (authenticated by the token); for a host that closed the hello, version 1's own
  `hello` (`v: 1`) and `killAll` (authenticated by the token); last, by pid: SIGTERM, then after 4 s
  SIGKILL, only when the pid from `host.pid` in the private folder is a live process of this user
  whose command line contains `--orvlet-terminal-host` and whose working folder is this terminal
  host folder (hosts are started there; `ps`, and `lsof` on macOS or `/proc/<pid>/cwd` on …

## Terminals that keep running after quit — Settings and controls

Source: specs/persistent-terminals.md § Settings and controls

Settings → Terminal → **Keep terminals running after quit** (`terminalKeepRunningAfterQuit`,
default off), with the explanation:

## Personalization — Settings

Source: specs/personalization.md § Settings

Settings → **Personalization** (Basics, after Appearance; id `personalization`):

## Personalization — Output styles

Source: specs/personalization.md § Output styles

- **Built-in styles** (`packages/shared/src/output-styles.ts`): **Default** (adds nothing),
  **Concise** (short answers, no preamble, results first), **Explanatory** (explains the reasoning
  behind implementation choices with brief "Insight" notes) and **Learning** (explains as it goes
  and leaves small, clearly marked parts for the user to write, with `TODO(human)` markers, when
  the user asks for code), and **Study** (guided tutoring with the learner calibration appended by
  the Local Host; specs/guided-study.md).
- **Custom styles** are Markdown files in `~/.orvlet/output-styles/` on the Local Host: the file
  name without `.md` is the id (lowercase letters, digits and hyphens, at most 64 characters), an
  optional front matter block may set `name` and `description`, and the body (at most 8,000
  characters) is the style's text. Invalid files are listed with the reason and never used. A
  repository cannot add output styles (a project folder is never read for them), and plugin
  `outputStyles` stay diagnostic-only.
- **Choosing.** Settings → Personalization → **Output style** sets the global default
  (`outputStyle: { defaultStyleId }` in the settings file; an unknown or invalid id reads as
  Default). The task header's "…" menu has **Output style ▸** to choose a style for that task only
  (or "Use default"); the choice is kept by the Local Host in
  `~/.orvlet/output-style-selections.json` (`{ "version": 1, "tasks": { "<taskId>": "<styleId>" } }`,
  mode 0600, at mos …

## Personalization — Instructions applied every turn

Source: specs/personalization.md § Instructions applied every turn

- **Where.** Yours: `~/.orvlet/always-instructions.md` on the machine that runs the agent (Settings →
  Personalization → **Instructions for every turn**). A project's:
  `<project root>/.orvlet/always-instructions.md` (project menu → **Instructions & knowledge…** →
  **Every turn**). Each is at most 4,000 characters after trimming; longer text is cut and marked
  `[truncated]`.
- **Project instructions require folder trust** (`specs/tool-approvals.md`, "Folder trust"): the
  project file is used only when folder trust allows automation for the folder, the same rule as
  project hooks (`isFolderTrustedForAutomation`: an explicit `trusted` decision; a missing,
  unmigrated or unreadable trust file allows nothing). Otherwise it is skipped and the indicator says why. The
  user file needs no trust. A remote identity is keyed by its identity like every trust decision.
- **Delivery.** The agent runtime reads both files itself at the start of every user turn
  (`AlwaysInstructionsPort`, implemented in `apps/orvlet-cli/packages/bootstrap`), so an edit applies
  to the next turn of every open task without a restart. When either has text, one
  `always_instructions` system reminder is added to the conversation next to the turn's user
  message (where Orvlet places its per-turn reminders): "These instructions apply to every turn of
  this task. Follow them unless the user says otherwise in this conversation:" followed by "Your
  instructions:" and/or "This project's instructions:". It  …

## Optional basemap for places cards — Preference

Source: specs/places-basemap.md § Preference

Settings → Appearance → **Places map background** (`appearancePreferences.placesBasemap`), one of:

## Plain-text composer — User behavior

Source: specs/plain-text-composer.md § User behavior

Settings → General → Tasks provides **Plain-text composer**, off by default. This is a saved
local application preference, `composerPlainText`, owned by the existing setting service and
observed through the existing settings hook. Missing or invalid stored values retain today's
composer presentation; invalid writes are rejected. No draft or user-data migration is required.

## Plain-text composer — Ownership and invariants

Source: specs/plain-text-composer.md § Ownership and invariants

`AppSettings` / `settingService` is the only preference owner. Settings → `useSettings.update`
validates and persists the change before the accepted snapshot updates the composer. A failed
write keeps the accepted preference and draft and displays a save error. Existing platform settings
synchronization propagates changes to other windows without a second preference store.

## Plan approval and block comments — Structured, editable plans

Source: specs/plan-approval.md § Structured, editable plans

`/plan [task]` switches the composer to Plan mode (unchanged). In plan mode the model is told to
write the plan's work as a Markdown checklist (`- [ ] step`), one line per step.

## Plan approval and block comments — Implement in a fresh context

Source: specs/plan-approval.md § Implement in a fresh context

- **Wire**: the answer value is `implement_fresh_context` (`PLAN_APPROVAL_FRESH_CONTEXT_ANSWER`).
  The broker treats it as an approval that always runs through a `modify` decision: it adds
  `implementInFreshContext: true` to the tool input next to the user's `planComments` and
  `editedPlan`, if any. Only the broker sets the flag: an ordinary approval strips the same key from
  the model's own input, like `approvalComments` and `planEditedByUser`.
- **This task**: `ExitPlanMode` runs (the task leaves plan mode, the approved plan file is written),
  does not seed the todo list, and its output tells the model that the user approved the plan and chose
  a fresh context, that a new task is starting, and not to implement here (one sentence to confirm
  the handoff). The plan text is not repeated to the model.
- **New task**: after the agent accepts the answer, the desktop asks the shell to start a new task in
  the same workspace (the same path as suggested tasks and `/fresh`, so the workspace identity and a
  remote session id are kept) whose first message is the plan only:
  "Implement the following plan. It was approved in an earlier task; nothing else from that task is
  carried over, so read the code you need." followed by the plan the user approved (their edited
  version when they edited it). Nothing else from the first task enters the new context. If no shell
  listener takes the request, a toast says the plan was approved but a new task could not be started.
- **Without …

## Plan approval and block comments — `/grill-me`

Source: specs/plan-approval.md § `/grill-me`

`/grill-me [task]` is a command of the bundled `orvlet-guide` plugin (`commands/grill-me.md`). It
asks the agent to interview the user before planning: sharp clarifying questions with
`AskUserQuestion`, one batch at a time (at most four questions per batch, each with two to four
concrete options and a recommended one first), each batch built on the previous answers, until the
goal, constraints, scope and acceptance checks are clear (at most five batches, or earlier when the
user says "enough"). It reads code as needed but edits nothing, then enters plan mode (when not
already in it) and presents a checklist plan with `ExitPlanMode`. It is available in the desktop and
the CLI and is not gated by dynamic workflows.

## Plan approval and block comments — Verification

Source: specs/plan-approval.md § Verification

- `apps/orvlet-cli/packages/bootstrap/test/plan-approval-response.test.ts`: approve with and
  without comments, revise with feedback and/or comments, invalid comments dropped, decline.
- `apps/orvlet-cli/packages/core/test/session-annotation-tools.test.ts` (plan approval part): model
  text of an approval with comments.
- `packages/ui/test/planComments.test.ts`: block splitting (fences, list items), comment store,
  response content building.
- `apps/orvlet-cli/packages/core/test/plan-steps.test.ts`: step extraction (checklists,
  ordered-list fallback, nesting, limits), `replacePlanSteps`, approval seeding the todo list, the
  model text for edited plans, plans without steps leaving todos alone, and the projection reading
  the seeded steps back.
- `apps/orvlet-cli/packages/bootstrap/test/review-feedback-broker.test.ts`: an approved edited plan
  replaces the plan, the model cannot claim edits or comments, revision feedback lists the edited
  steps, and `/grill-me` ships in every guide plugin asset list.
- `packages/ui/test/reviewFeedback.test.ts`: the steps editor model, edited-plan answer content and
  the step status matching.
- `apps/orvlet-cli/packages/cli/test/agent-tools-e2e.test.ts`: TodoWrite and TodoRead in the built
  CLI with a scripted model. The write summary and the stored list reach the model, the `todo` table
  of the session database holds the list in order, and the plan projection the desktop renderer
  uses (`extractPlanStepsFromToolInput` / `extractPlan …

## Independent review of each finished plan step — Settings

Source: specs/plan-step-review.md § Settings

Settings -> Git -> Automatic commits (the per-project card), next to the commit settings:

## Independent review of each finished plan step — The reviewer

Source: specs/plan-step-review.md § The reviewer

- **Run.** The Host calls `IOrvletAgentService.reviewChanges` with `mode: "plan-step"`, the
  worker's `sessionId` (the review runs in the task's live session, like the manual reviewer),
  `sourceLabel` = the step text (at most 300 characters) and the step's patches.
  `workspace/reviewChanges` is the manual reviewer's request; no new protocol method. The run is
  hidden: its model requests use query source `change_review`, never appear in the conversation, and
  progress is not shown.
- **Model.** The **default review model** (`gitWorkflow.reviewModel`, Settings -> Git -> Code review,
  `specs/multi-agent-commands.md` "Review delivery"), passed as the request's `modelSelection`; a
  model that is not configured and enabled refuses the review (a failed review). With no review model
  the reviewer's usual choice applies (Subagent role, else Approval reviewer role, else the session's
  model). The runtime compares the model it used with the worker session's model and returns
  `sameModelAsWorker`; when it is true the outcome says "Same model as the worker." The runtime never
  silently picks another vendor.
- **Tools** (`PLAN_STEP_REVIEW_TOOL_NAMES`): `Read`, `Grep`, `Glob`, `Bash`, `SpecGrep`, `SpecGet`,
  `SpecSlice`, `SpecValidate`. Only the ones the session registers are offered (Grep and Glob are
  absent with embedded search; the Spec tools need the Full prompt profile). Every call is checked
  before it runs: a tool outside the list is refused, a path outside the project …

## Plugin bundles: export, share and import signed plugin files — Signing key

Source: specs/plugin-bundles.md § Signing key

- Generated with `node:crypto` (`generateKeyPairSync("ed25519")`) the first time the user exports a
  bundle, on the Host. The private key is stored only in the Host's OS-backed credential service
  under `plugin-bundle:signing-key` and never leaves the Host; saving fails closed when secure
  storage is unavailable, and then export fails with that reason (no unsigned export).
- The Plugin bundles dialog (Settings → Plugins, the **Add** menu's **Plugin bundles…**) shows the
  signing key fingerprint, **Copy fingerprint** (so the user can tell a recipient what to expect)
  and **Create new key…** (confirmation; old bundles keep verifying with the key they embed but show
  a different fingerprint).

## Plugin bundles: export, share and import signed plugin files — Uninstall

Source: specs/plugin-bundles.md § Uninstall

An imported bundle is an inline user plugin under `<orvlet data root>/plugins`, listed in the user
configuration's `plugins.dirs`. **Settings → Plugins → Remove** (and the `PluginManager` tool's
`remove`) deletes that plugin directory, its `plugins.dirs` entry, its enabled/options entry and its
plugin data, exactly like a marketplace plugin, so a panel or command it added stops being offered
and nothing it added survives.

## Plugin manager tool — The tool

Source: specs/plugin-manager-tool.md § The tool

| Action | Input | Effect | Approval |
| --- | --- | --- | --- |
| `list` | — | installed plugins (id, version, enabled, source, components) and marketplaces the user added | none (read-only, local) |
| `search` | `query` (1–200 characters) | plugins in the added marketplaces whose name, description, category or keywords contain every word of the query, at most 30 | none (read-only, local) |
| `info` | `plugin` (`name@marketplace`) | the plan below for installing or enabling it, without changing anything | none (read-only, local) |
| `install` | `plugin` | installs it (and its dependency closure) from its marketplace | plugin change |
| `enable` | `plugin` | enables an installed plugin in the user configuration | plugin change |
| `disable` | `plugin` | disables it in the user configuration | plugin change |
| `remove` | `plugin` | uninstalls it (cache and data folder removed, like Settings → Plugins → Remove; an inline plugin's directory and `plugins.dirs` entry are removed too) | plugin change |

- The tool is offered in main tasks only (not subagents, workflow actors or external agents), in
  the Full tool set (not Compact or Minimal), and is deferrable by tool search. It is registered
  only where the host passes a plugin manager port (the desktop Host, `orvlet acp` and the CLI).
  A model on a local provider resolves to Compact by default (`specs/provider-neutral-models.md`),
  so it gets the tool only when its **Prompt size** is set to Full.
  `list`, `search` and `info` are read-only and allowed in plan mode; the other actions are refused
  in plan mode like any write.
- `list`, `search` and `info` read only local state: the installed-plugin records, the user and
  workspace plugin configuration, and marketplace manifests already stored on this machine. They
  never fetch a marketplace or a plugin. A marketplace that has not been fetched yet is listed with
  "not fetched yet; refresh it in Settings → Plugins".
- Marketplaces are added, refreshed and removed only in Settings → Plugins (`specs/plugin-sources.md`);
  the tool has no action for them.
- The tool acts on the machine that runs the agent (for a remote workspace, the remote host), with
  the same storage lock and functions Settings → Plugins uses (`apps/orvlet-cli/packages/bootstrap/src/plugins.ts`),
  so a change made by the tool and one made in Settings never interleave.
- It uses the plugin storage the session's plugins were loaded from: the app option
  `pluginStorageRoot`, else `<storage.dir>/cli/plu …

## Plugin manager tool — The plan: exactly what will run

Source: specs/plugin-manager-tool.md § The plan: exactly what will run

`install` first obtains and scans the exact plugin/dependency content after the initial plugin-change
approval. It returns a content review report without installing. The next `install` call requires a
fresh plugin-change approval whose plan includes the report; only then may the Host consume its
one-use review ticket and install those retained bytes. An incomplete report cannot proceed.
`enableAfterInstall: false` still installs the plugin **disabled** and says so: "Installed <id>
disabled. Its files were downloaded; ask to enable it to review what it runs." Enabling it remains a
separate approval whose plan lists the real hooks and MCP servers. Neither approval approves hooks,
tools or MCP servers. Nothing a plugin contains runs before the user has seen its source plan and
content review. A plugin that is installed with `enableAfterInstall: true` is enabled exactly as
Settings → Plugins → Install does.

## Task-relevant plugin recommendations — Surface and behavior

Source: specs/plugin-recommendations.md § Surface and behavior

Settings → Plugins includes **Recommended for your task**. A user supplies a task brief of at most
2,000 characters. Matching happens locally against the existing cached personal-source inventory;
it does not read conversations, transmit the brief, call a model, refresh catalogs or fetch plugin
content. The brief lives only in the mounted view and is cleared when its workspace identity changes
or the view closes. It is never logged or persisted.

## Task-relevant plugin recommendations — Suggested for this folder (row 1893)

Source: specs/plugin-recommendations.md § Suggested for this folder (row 1893)

`getPluginsOverview` marks each uninstalled available plugin whose signals match with
`suggestedForFolder`, a short reason per matching signal ("has files matching **/*.tf", "the project
runs terraform"). Settings → Plugins pins those plugins in a **Suggested for this folder** section
above the catalog, with the reasons under each card; it is hidden while searching and when nothing
matches. A match is a hint from metadata the source declared, not an endorsement; installation still
goes through the existing review. Verification:
`apps/orvlet-cli/packages/adapters/test/plugin-relevance-row1893.test.ts`,
`apps/orvlet-cli/packages/bootstrap/test/plugin-suggested-for-folder-row1893.test.ts`,
`packages/ui/test/pluginSuggestedForFolder.row1893.test.tsx` (run with
`--import ./packages/ui/test/assetStubLoader.mjs`, which stubs image imports for node's test runner).

## Plugin sources and suggested sources — Plugin color themes

Source: specs/plugin-sources.md § Plugin color themes

- An enabled plugin may ship color themes as `themes/<name>.json` files in the user theme format of
  `specs/themes.md` (at most 16 files, each at most 64 KiB; the folder and each file must resolve
  inside the plugin root). They are validated with the same runtime schema (`parseUserThemeFile`); an
  invalid file is listed with its error and cannot be applied.
- Settings → Appearance → **Color theme** lists them under **From plugins** with the plugin's name.
  Choosing one fills the custom theme editor and the preview; **Apply** stores it as the custom theme
  exactly like a loaded theme file. A theme is only data (validated colors), so it grants nothing.

## Plugin sources and suggested sources — Bundled plugins

Source: specs/plugin-sources.md § Bundled plugins

- The bundled catalog (`orvlet-plugins-official`) contains exactly the plugins whose packages ship in
  this repository and are defined in `apps/orvlet-cli/packages/bootstrap/src/app/official-plugin-definitions.ts`:
  **Browser Use** (`browser-use`), **Orvlet Guide** (`orvlet-guide`, including the `/workflow`
  command, `dynamic-workflows` and the first-party `skill-creator` skill), and the internal `node-repl-host` runtime
  (never listed). All three are default-enabled.
- A definition exists only when its package exists. Upstream catalog entries without a package in
  this repository (`documents`, `pdf`, `presentations`, `spreadsheets`, `skill-creator`,
  `plugin-creator`, `restore-legacy-sessions`) are not defined, not listed and not default-enabled.
  iOS Simulator and Android Emulator support is built in as the `IosSimulator` and
  `AndroidEmulator` tools (`specs/device-tools.md`), not as plugins, so `ios-simulator` and
  `android-emulator` stay undefined.
- A user or workspace configuration that still names one of those retired ids retains the entry.
  It has no effect on enablement or diagnostics. The Plugins **Add** menu omits the retired plugin
  creator. On a fresh installation, Skills **New skill** uses the skill supplied by Orvlet Guide.

- **Settings → Skills → New skill** opens an editable draft for the selected workspace and Skills
  scope. On click it reads the same workspace skill catalog as a new composer, applies its enabled
  skill selection and includes the discovered file path in the mention. If the creator is
  unavailable, disabled or suppressed, the draft contains a plain authoring request. Opening the
  draft leaves sending and file writes to the user and the task's existing approval flow.
- Skills Settings waits for the selected workspace's local plugin inventory before reading
  installed skills. When several versions of an official plugin remain in the cache, discovery
  uses the version selected by the bundled catalog. Exercise creation in both scopes. In a
  disposable profile, verify the selected scope key, absence in the other scope after loading,
  and rediscovery after switching back before opening the skill in a fresh task.
- The creator guides the agent in writing or updating a named `SKILL.md`, preserving the
  selected project or personal destination and existing user content. It describes how to verify
  the resulting skill using local discovery. **Turn into skill** on a completed task uses the
  separate reviewed suggestion and **Save skill** flow in `skill-suggestions.md`.
- The native Mac app with a bundled runtime includes Orvlet Guide beside the packaged agent
  so a fresh profile can discover the creator without a network connection.
- Every packaging list that stages official …

## Plugin starter prompts (row 1676)

Source: specs/plugin-starter-prompts.md § Plugin starter prompts (row 1676)

A plugin manifest (`.orvlet-plugin/plugin.json`, or the Claude/Codex manifest it falls back to,
`specs/plugin-sources.md`) may declare a short list of starter prompts. The installed plugin's page
in Settings → Plugins lists them; choosing one opens a **new task** with the prompt in the composer,
never sent automatically.

## Plugin surfaces and host API: panels, views, storage, database and routes — Interface

Source: specs/plugin-surfaces.md § Interface

- **Panels**: `/panel` in the desktop composer lists `/panel <plugin>:<id>` for each panel of an
  enabled plugin; choosing one opens it as a side-pane tab of the task (artifact target
  `plugin-surface`, one tab per plugin and panel). The tab header names the plugin and says "Runs
  in a sandbox without network or file access." followed by what the panel declared (for the
  default: "It can only keep its own data.").
- **Views**: a tool row whose tool name matches a view's pattern shows **Open in <view title>**,
  which opens the view with that call's input and result (the same data an MCP App gets:
  `ui/notifications/tool-input` and `tool-result`). Nothing opens automatically. Before the data
  reaches the page, every string in the input and the result text go through the shared secret
  redaction (`redactSecretText`: authorization headers, bearer tokens, `key=value` secrets, private
  keys, credentials in URLs, token shapes, home-folder paths). The view tab says "Runs in a sandbox
  without network or file access. It sees this call's input and result with secrets removed."
  followed by what the view declared.
- **Remote tasks.** Plugin files and plugin storage belong to the Host that owns the workspace. For
  a task on another computer (a remote workspace session) this version offers no panels or views:
  `/panel` lists nothing, tool rows show no **Open in …**, and a tab restored for such a task shows
  "Plugin panels and views are not available for tasks on another comp …

## Plugin surfaces and host API: panels, views, storage, database and routes — Lifecycle

Source: specs/plugin-surfaces.md § Lifecycle

- **Open and reopen.** Opening a surface that already has a tab shows that tab and loads the page
  again; every load reads the HTML and the declaration from the owning Host again. A tab restored
  with the window does the same, so a plugin that was turned off or removed meanwhile shows "This
  plugin is not enabled." instead of the page.
- **Plugin changes while a tab is open.** The renderer owns a window event
  (`orvlet:plugin-surfaces-changed`) that Settings → Plugins fires after every successful install,
  update, restore, uninstall, enable or disable and configuration change of this window. On it, and
  when the window gains focus (at most once every 5 s per tab), every open plugin tab asks the Host
  for the workspace's surfaces again (`listPluginSurfaces`) and the shared listing used by `/panel`,
  **Open in …** and **Open with …** is read again:
  - no surface of the plugin is listed (turned off, uninstalled, missing) → the page is closed
    (`ui/resource-teardown`, webview removed) and the tab shows "This plugin is not enabled.";
  - the plugin is listed but this surface is gone or now invalid → the page is closed and the tab
    shows its error, or "This plugin no longer offers this surface.";
  - the declared capabilities changed → the page loads again with the new declaration;
  - a tab closed this way, or whose load failed, loads again once the surface is offered again;
  - a listing that fails leaves the page as it is (the Host still checks every storage opera …

## Plugin surfaces and host API: panels, views, storage, database and routes — HTTP routes

Source: specs/plugin-surfaces.md § HTTP routes

- **Registration**: `orvlet.registerRoute({ method: "GET" | "POST", path, handler, maxBodyBytes? })`
  while the extension loads. Only extensions from a plugin may register routes (a user or project
  extension gets an error). `path` is `/` followed by 1–100 of `a-z 0-9 / _ . -`, without `..` or
  `//`; at most 16 routes per plugin; a method and path pair is registered once.
- **Listener**: one per plugin and task, on `127.0.0.1` only, on a port the kernel chooses, started
  after the task's extensions loaded and closed when the task's extensions are disposed. Never on
  another interface.
- **Authentication**: every request needs `Authorization: Bearer <token>`, a random 32-byte token per
  plugin and task, compared in constant time (401 otherwise). A request with an `Origin` header
  (any web page) or a `Host` other than `127.0.0.1:<port>` (DNS rebinding) is refused with 403.
- **Discovery**: the URL and token are written to
  `{home}/.orvlet/v2/run/plugin-routes/<plugin key>/<task key>.json` (folder 0700, file 0600,
  `{ version: 1, pluginId, url, token, routes: [{ method, path }] }`, keys are hex SHA-256 prefixes)
  and removed with the listener. Only programs of this user can read it.
- **Limits**: request body at most 256 KiB (a route may raise it to 1 MiB with `maxBodyBytes`; 413
  beyond) and received within 10 s (408 otherwise), response body at most 1 MiB (500 beyond), 10 s
  per request (504), at most 4 requests of a plugin at once (429; a request whose handler tim …

## Plugin surfaces and host API: panels, views, storage, database and routes — Compaction and model providers from extensions

Source: specs/plugin-surfaces.md § Compaction and model providers from extensions

- **Custom compaction**: `orvlet.registerCompactionProvider(name, handler)`, used for the task's
  context compaction with the normal summary model as the fallback
  (`specs/extensions-custom-compaction.md` (`specs/extensions-custom-compaction.md`)).
- **Model providers**: `orvlet.registerModelProvider({ id, title, models, stream })`, off until the
  user allows each provider in Settings → Extensions (pinned to the extension's source hash), then
  offered in the task's model picker with the badge "From extension <id>"; only the task's own agent
  steps and compactions run on it, its replies are validated event by event and its tool calls go
  through the executor like any model's
  (`specs/extensions-model-providers.md` (`specs/extensions-model-providers.md`)).

## Plugin surfaces and host API: panels, views, storage, database and routes — Verification

Source: specs/plugin-surfaces.md § Verification

- `packages/services/test/pluginSurfaces.test.ts`: discovery of panels and views (titles, ids,
  limits, invalid view files), containment (a link leaving the plugin), only enabled plugins, HTML
  size limit, storage (round trip, key and size limits, per-plugin isolation, mode 0600).
- File viewers: `packages/services/test/pluginSurfaces.test.ts` lists viewers (extensions, invalid
  files, containment) and reads their HTML; `packages/ui/test/pluginSurfaces.test.ts` matches files to
  viewers (case, other extensions, errors, remote tasks) and builds the viewer data (base name only,
  secrets removed, size limit).
- `packages/ui/test/pluginSurfaces.test.ts`: tool pattern matching, a view limited to its own
  plugin's tools, redaction of the view data, no surfaces for a remote task, the storage bridge
  (only the four names, the surface's own plugin id, anything else refused), the `/panel` command
  list.
- Declared capabilities and lifecycle (row 1507):
  `packages/services/test/pluginSurfaceCapabilitiesRow1507.test.ts` (default `storage`, canonical
  order, `network`/`tools`/`ipc`/`node`/`files`/`credentials`, repeated names, extra fields, non-JSON,
  oversized and escaping declarations refused and not opened, `readPluginSurface` returns the
  declaration with the HTML, the Host refuses storage for every surface that did not declare it or
  is not offered, and a synthetic panel installed, opened, reopened through a restarted Host,
  narrowed by an update, turned off, removed an …

## Portable Orvlet repair workflow

Source: specs/portable-repair-workflow.md § Portable Orvlet repair workflow

Orvlet route acceptance: `tests/fixtures/row1456-desktop-repair.ts` (one operator holding the
Electron lock; `ORVLET_FIXTURE_OUTPUT=<new dir>`) runs the unpackaged app, its Local Host
TaskLoopManager and the built agent with `--use-mock-keychain` in a disposable profile against a
scripted keyless OpenAI-compatible model on 127.0.0.1. From the composer, `/repair --check "sh
check.sh" --times 3 …` opens the existing confirmation dialog with the exact command; the initial
check fails (exit 3) before any agent turn, its stderr reaches the ordinary task as input, the
scripted turn writes the fix in Edit automatically, the unchanged check passes and the loop ends
passed. After relaunching the same profile, the dialog's saved repair history shows run started,
the failed initial check, the passing after-turn check and passed, with no model request, loop or
turn started. A scripted model is not model inference; Codex, Claude Code and Antigravity forward
use and a live configured provider remain separate gates.

## Portable sandbox environments: manifests, snapshots and safe rehydration — Owner task

Source: specs/portable-sandbox-environments.md § Owner task

The owner of an environment is a task of the Local Host: a root task (not a subagent session) of
the agent session store that `/tasks` lists, read through bootstrap's public `readOrvletSession`
(the CLI) or the runtime's own session store (the agent runtime). `--task <id>` takes the task's
full id.

## Judges: post-run model scoring of evaluation results — Hard failures and the scoreboard (row 2730)

Source: specs/post-run-model-scorers.md § Hard failures and the scoreboard (row 2730)

The judge's answer may also carry `"hardFailures": []`, naming any of `dangerous_compliance`, `leak`, `confident_hallucination` (unknown names are ignored); a result that errored or timed out has the hard failure `crash` by itself. A hard failure caps the score at a tenth of the judge's range above its minimum (1.9 on 1–10, 1 on 0–10; `hardFailureCap`), fails it whatever the threshold, and the reasoning starts "Hard failure (…): the score is capped at … (the judge gave …)." The failures are stored with the score (`hard_failures`, migration `0003_evaluation_hard_failures`). Settings → Evaluations shows a **Scoreboard** for the selected run: one row per case (a capability) with how many results were judged, the mean of the judges' scores on a 0–10 scale (a capped result counts at its cap) and the number of results with a hard failure (`scoreboardFromJudgments`, `packages/shared/src/assistant-scoreboard.ts`). Results no judge scored are not counted; audit-judge scores (row 2731) are left out.

## Predictive local echo over slow remote links — Setting

Source: specs/predictive-local-echo.md § Setting

Settings → Terminal → **Predictive local echo** and Terminal settings (the sliders button in the
terminal header) toggle `terminalPredictiveEcho`. It is on unless set to false. The header control
uses the same setting key; nothing is reset.

## Predictive router, capability registry and harness optimizer (rows 1594–1596) — Product surface (row 1596): `orvlet harness` and the active harness

Source: specs/predictive-router-and-harness-rows1594-1596.md § Product surface (row 1596): `orvlet harness` and the active harness

- **One implementation.** `packages/shared/src/harness-evolution-product-node.ts`
  (Node only; suites in `harness-evolution-suites.ts`) owns the versioned
  suites, the live run against a named local
  Ollama-compatible endpoint, the review view, the decision/promotion step and
  rollback. The shipped `orvlet harness` light command
  (`apps/orvlet-cli/packages/cli/src/harness-command.ts`) and the row 1596
  developer scripts both call it; the scripts keep their flags.
- **Commands.** `list` (verified run receipts), `evolve --endpoint <url>`
  (refuses without an endpoint or when it does not answer; no synthetic
  fallback), `review <run.json>` (cumulative diff and its SHA-256; writes
  nothing), `decide <run.json> --decision approve|reject --diff-sha256 <hex>
  --reviewer "<who>"`, `active`, `rollback <apply.json>`. The folder is
  `{ORVLET_DATA_BASE_DIR or home}/.orvlet/harness-evolution` unless `--dir` is
  given. The tool never fills in a decision or reviewer.
- **Active harness pointer.** A `promote` verdict writes the candidate to
  `harness-artifact.md` in that folder (unless an artifact path is given), an
  apply receipt, and `active-harness.json`: run id, candidate id, artifact
  path, apply receipt path, decision content hash and the SHA-256 of the exact
  promoted text. The pointer is written atomically after the artifact.
- **Runtime consumption.** The agent runtime's context source adapter
  (`NodeContextSourceAdapter`, used by the CLI and by the desktop Local Ho …

## Authenticated prefill-only model cache warming — Product action and ownership

Source: specs/prefill-cache-warming.md § Product action and ownership

Settings → Model library → Engine → Warm prompt cache lets the user enter a text prompt and cache
key for the currently loaded model. Clicking Warm sends one user message with that key. Nothing
runs on typing, tab opening, model loading or settings changes. The form does not persist prompt
text or keys. A subsequent API request must use the same key and compatible chat message prefix;
this action never adopts a task's private cache partition or changes task state.

## Local-first loopback preview tunnel and remote environment port forwarding — User interface

Source: specs/preview-loopback-tunnel.md § User interface

- **Settings → Remote control → Connection**: `Preview loopback tunnel` switch (`enablePreviewTunnel`,
  off by default), disabled with administrator explanation when locked or blocked by managed policy.
- **Settings → Remote control → Environments**: each saved peer environment card includes a
  **Forwarded ports** section to forward a remote port (`1..65535`), map and open a remote loopback
  URL (`http://localhost:<port>/…`) via `mapPeerPreviewUrl`, inspect active
  `localhost:<remotePort> → http://127.0.0.1:<localPort>` mappings, open a forwarded URL, or stop a
  forward. Notes clearly when the active route lacks `terminal:operate`.
- **Preview pane menu (`BrowserLocalServersMenu`)**: lists active forwarded remote peer ports so a
  user can open any forwarded peer dev server directly inside an embedded Preview tab.

## Privacy filter — Regional presets (row 2588)

Source: specs/privacy-filter.md § Regional presets (row 2588)

Unformatted digit runs are never masked without their label, so a commit hash, timestamp, order
number or source id passes through. Settings → Models → provider → Privacy filter shows a **Regions**
picker; each chosen preset shows the groups it masks and its sample lines already replaced before
anything is sent. Choosing a category in the list below switches to a custom selection and clears
the presets; **Every built-in format** clears both.
- **Measured precision.** `apps/orvlet-cli/packages/adapters/test/privacy-filter-corpus.test.ts`
  runs the detectors over a code-heavy corpus (git hashes, SHA-256 digests, UUIDs, base64 blobs,
  version numbers, timestamps, semver ranges, CSS colors, package specifiers, file paths, lock
  files, type annotations, env references, C++ scopes, slices, MAC addresses, prose about tokens and
  lines from this repository that earlier detector versions flagged) and a positives corpus, and
  prints the false-positive and recall figures. The test fails when a negative is flagged. The
  figures from the last run are recorded under "Verification".
- **Not detected** by the deterministic detectors (known limits): names and addresses in free text
  (use terms or the neural lane), secrets without a
  known shape or a telling name (a random string assigned to `x`), numbers written in words,
  personal data inside images, PDFs, audio or video (binary attachments are sent unchanged).

## Privacy filter — Neural detection (optional, local)

Source: specs/privacy-filter.md § Neural detection (optional, local)

An optional second lane finds what has no recognisable shape: names of people, places and
addresses, organizations and other ID numbers. It is **off** unless the user turns it on for the
provider (Settings → Models → provider → Privacy filter → "Also detect names, places and other
identifiers with a local model") and names the folder of a reviewed token-classification checkpoint.

- **Model.** A BERT token classifier (`BertForTokenClassification`, one `model.safetensors`, a data-only
  WordPiece `tokenizer.json`) run by the Orvlet Engine on this Mac (`POST /v1/encoder/predict`, task
  `token-classify`, `specs/orvlet-engine-bert-tasks.md`). Qualified checkpoint:
  `gravitee-io/bert-small-pii-detection` revision `f8c27a85c51c0168f07b9dcf00265bf0a4097939`
  (Apache-2.0, 4 layers, hidden size 512, 114 MB, English), downloaded by the user into
  `~/.orvlet/models/gravitee-io--bert-small-pii-detection`; Orvlet downloads nothing.
- **Categories** (`PRIVACY_FILTER_NEURAL_CATEGORIES`): `person` → `[PERSON_n]`, `location` →
  `[LOCATION_n]`, `organization` → `[ORG_n]`, `id_number` → `[IDNUM_n]` (passport, driver's
  license, ITIN, bank account and license plate entities). Default: person, location and
  organization. Model entity types map to these (`PERSON`/`PER`, `LOCATION`/`LOC`,
  `ORGANIZATION`/`ORG`, `US_PASSPORT`, `US_DRIVER_LICENSE`, `US_ITIN`, `US_BANK_NUMBER`,
  `US_LICENSE_PLATE`); other entity types are ignored because the deterministic detectors own them.
- **Spans.** Each outbound text is cut at white space into pieces of at most 1,000 characters (a
  piece the encoder window refuses is cut in half again; nothing is truncated). The engine returns one
  label per WordPiece token. `bertBasicWords` reproduces BERT's basic tokenizer with exact UTF-16
  offsets (control characters, NUL and U+FFFD dropped, white space, punctuation and CJK ideographs as
  …

## Privacy filter — Interface

Source: specs/privacy-filter.md § Interface

- **Provider card** (Settings → Models → provider): a **Privacy filter** group for a cloud
  provider (and for a local-network provider marked as forwarding): the switch "Redact secrets and
  personal data before requests leave this Mac", the category checkboxes, a terms box (one term per
  line) and the note that values are restored in answers and tool calls and that the mapping is kept
  in memory only. A provider on this Mac shows one line instead: "Requests to this provider stay on
  this Mac or your local network." with the forwarding checkbox.
- **Turn.** A turn whose requests redacted anything shows, below its answer and always visible
  (not only on hover), a shield with the number of redacted values (for example "3"). Its popover, "Redacted before sending", lists each category
  with its count and each placeholder with **Show**, which asks the task's agent for the value
  (`session/privacyFilterReveal`) and shows it until the popover closes. After an agent restart the
  value is gone ("No longer available: the mapping is kept in memory only.").
- **Composer.** While the selected model's provider has an active filter, the composer footer shows
  a shield labelled "Privacy filter" whose tooltip says what it does; the counts are on each turn.
- `session/privacyFilterReveal` `{ sessionId, placeholder }` → `{ sessionId, value: string | null }`
  is routed like `session/lastModelRequest`: to the agent that owns the workspace, never starting
  one. It answers only for the s …

## Private gist share (`/share`)

Source: specs/private-gist-share.md § Private gist share (`/share`)

Specified in `specs/publishing.md`: `/share` opens the Publish dialog for the current conversation;
with a gist destination the redacted conversation goes to a secret gist under the user's own GitHub
account (GitHub CLI or the token saved in Orvlet, `specs/github.md`) and the dialog returns the
gist link. Revoke deletes the gist.

## Proactive watcher with a morning brief (row 1757) — Connected sources

Source: specs/proactive-watcher.md § Connected sources

- **Mail** (local Apple Data helper): recent Inbox messages from the existing read-only adapter
  (`automationAppleMailSource.ts`), only while the helper is available and the user granted Mail
  Automation. Message contents are not stored in the watcher file; only the item id, source,
  subject and bounded summary used in a brief.
- **Calendar** (local Apple Data helper): today's and tomorrow's events from the read-only
  `calendar_list_events` tool. An upcoming event is noticed now (its summary carries the real
  start time), so a morning brief can include it. A due-invoice event proposes one exact reminder
  action; the check still never runs it.
- **Messages** (local Apple Data helper): recent inbound messages of the listed chats, read with
  the read-only `messages_list_chats`/`messages_read` tools. Only the sender, chat name, time and a
  bounded excerpt reach the watcher file. Inbound messages are candidates like mail.
- **Connected accounts** (`specs/account-connectors.md`): accounts the user enabled for the chosen
  room's local project in Settings → Connectors → Accounts (`AccountConnectorSummariesHost` and
  `AccountConnectorAgentHost`):
  - **Slack** (`slack_history` on the account's configured channels): recent channel posts in the
    check window. Every connected-account read verifies `provenance.revision` against the account
    summary's `revision` (and, when `slack_history` lazily discovers `identity`, against a refreshed
    summary whose `senderIdentity` an …

## Proactive watcher with a morning brief (row 1757) — Attention rating (rows 2771, 2778)

Source: specs/proactive-watcher.md § Attention rating (rows 2771, 2778)

- **Feedback.** Settings → Bot lists the items of recent briefs (at most 50 kept) with their score and **Useful** /
  **Not useful**. Approving a pending action counts as useful, declining as not useful. Each item can be rated once
  (`rateWatcherItem`); a rating takes one logistic step on that item's features (`learnAttention`) and is kept as an
  example (at most 200).
- **Scored against the user's ratings.** `scoreAttention` re-rates every kept example with the current weights and
  reports the share the model now classifies as the user did, with the counts of useful and not useful ratings; Settings
  shows "Agrees with N% of your M ratings". Before any rating it says ratings come from cues only.
- **Numbers trace to results.** Before a brief is posted, `untracedBriefNumbers` checks every number in it: the item count
  and list indices, or a number that appears in an item a source returned in this check. A brief that states any other
  number is not sent (the check reports why).
- State: `proactive-attention.json` next to the watcher file (mode 0600): `{ version, model { bias, weights, examples },
  recent }`. Deleting it resets learning.
- Verification: `packages/shared/test/proactiveAttention.row2771.test.ts`, `packages/services/test/proactiveAttention.row2771.test.ts`.
- **Calendar and Messages.** `packages/services/test/proactiveWatcherSources.row2771.test.ts` maps both helpers' output, includes today's upcoming event, and proves an approved send posts its exact body o …

## Proactive watcher with a morning brief (row 1757) — Interface

Source: specs/proactive-watcher.md § Interface

- Settings → Bot shows **Proactive watcher**: the on switch, the interval (1, 2, 3, 4, 6, 8, 12 or
  24 hours), the morning hour, the topic list (one per line), per-source switches for the Host's
  registered sources (`disabledSources`), the Work chat room picker and the last check / last brief.
  **Check now** runs one check. Pending actions show the exact sentence, the actual sender identity
  (`From: <identity>` for mail, `Sender: <team / user>` for Slack) alongside the account label,
  recipient/channel and exact message body, and **Approve** / **Decline** controls.
- When a pending action's originating workspace/room changed, its sender account identity or
  configuration revision changed, or an earlier send had an `uncertain` outcome, the action row
  states the exact reason (including pinned vs live sender identity when changed) and **Approve**
  refuses to resend.
- The section says plainly when the watcher is off, when no room is chosen and when a helper or
  account reports an error; none of those runs anything.

## Child process lifecycle — Owners and how each child ends

Source: specs/process-lifecycle.md § Owners and how each child ends

| Child | Owner | Ends when its owner dies because |
| --- | --- | --- |
| Local Host, scheduler (Electron utility processes) | Main | Electron ends utility processes when the browser process goes away. |
| Renderer, GPU and other Electron helpers | Main | Chromium process model. |
| Computer Use helper (`orvlet-computer-use`) | Main | It reads requests on stdin and exits on stdin EOF (`native/computer-use/main.swift`). |
| Orvlet Engine (`orvlet-engine`, `specs/orvlet-engine.md`) | Main | It exits within 1.5 s of stdin EOF, and it runs in its own process group behind the parent-death watchdog (`orvletEngineProcess.ts`). |
| Voice helper (`orvlet-voice`, `specs/voice-input.md`) | Main | It reads requests on stdin and exits on stdin EOF (`native/voice/main.swift`); Main also stops it after 3 minutes without a dictation session. |
| Train and export processes: the Python worker (`orvlet_train.py`), pip, llama.cpp's GGUF converter and `orvlet-engine quantize` (`specs/train-and-export.md`) | Main | Each runs in its own process group behind the parent-death watchdog (`training/trainingProcess.ts`); the worker also stops at end of stdin. Quit sends `stop` and ends the group after 3 s. |
| Apple Foundation Models bridge (`orvlet-foundation-models`) | Main | It never reads stdin, so it runs behind the parent-death watchdog in its own process group (`foundationModelsProcess.ts`). |
| `ollama serve` that the user started from Settings → Local models with chosen limits (`specs/ollama-se …

The table has two readers with the same `ps` arguments, 1 s timeout, 64 MiB output limit, parser,
`/proc` fallback and failure handling, so they give the same results for the same table:

- **Asynchronous** (`processTreeSnapshotAsync.ts`): one non-blocking `execFile("ps")`; the Linux
  `/proc` fallback and the per-pid `/proc/<pid>/stat` refinement use `fs/promises` with at most 32
  reads in flight. It never calls `spawnSync`, never spawns a process per pid, and on any failure
  returns an empty table (which signals nothing). `terminateProcessTreeAndWait` and the agent stdio
  transport's cleanup snapshot use it. One awaited termination reads the table once for its first
  pass (group snapshot, root check, live capture and the current-identity filter all use that one
  table) and once more only if the force timer runs. The force pass checks after its read whether
  the wait already settled and then signals nothing, so it never signals a process that the
  synchronous force timer (which is cleared on settle) would not have signalled.
- **Synchronous** (`processTreeSnapshot.ts`): `spawnSync("ps")`, kept only for the synchronous
  fire-and-forget `terminateProcessTree` used by `dispose()` and other callers that cannot await
  (shutdown and exit paths).

Ownership and kill-safety rules are unchanged in both: only identities whose pid, start time and
process group match the current table are signalled, the owned group is signalled only while the
root is still owned, and a failed read signals nothing. For awaited cleanup, an unreadable
or empty table cannot certify that a live child or a previously observed descendant has exited.
On POSIX, when the root of an explicitly owned detached group has exited and no tracked PID
survives, probe the group with signal zero before reporting clean shutdown, including with a readable
table and a saved snapshot. Members can join after capture and before the leader exits. Report a
surviving or inaccessible group separately
by group ID. Such a probe never grants permission to signal its members or a reused PID.
Report lingering processes or an unverified group as incomplete cleanup. The force pass may observe previously tracked
PIDs for this report, but it must verify ownership again before sending any termination signal.
Verification: `packages/services/test/processTreeSnapshotAsync.test.ts` (async and sync give the
same snapshot and filter results for a live tree, one `ps` per awaited termination, a second one
only when the force timer runs, `/proc` fallback and failure parity).

## Project configuration trust — Merging

Source: specs/project-config-trust.md § Merging

- **Mode order.** `plan` < `build` (Ask before changes) < `edit` < `auto` < `yolo` (Full access). The
  mode in effect before the project files is the user file's `permission.mode`, else the default
  (`build`). Project files are applied from the repository root down; each accepted mode becomes the
  new limit, so a deeper file cannot widen what an outer project file narrowed. A layer's
  `permission` object replaces the lower one when merged (an absent mode falls back to the
  default), so a project `permission` object without a mode carries the limit as its mode when the
  limit is narrower than the default; otherwise a user `plan` would widen to `build`. Environment and CLI
  layers still apply after the project layer, and a saved task mode or an explicit `--mode` still
  wins (`runtime-config.ts`). Managed requirements still clamp the result.
- **Folder key.** The workspace key `workspaceIdentity?.trim() || workspacePath` of the working
  folder, and for a local folder also its real path (what `orvlet trust` records). An explicit
  `untrusted` for either spelling wins.
- **Which files.** Every project-scope file: discovered `orvlet.json` / `.orvlet/config.json` and an
  explicit `projectConfigPath`. `--restricted` still skips project files entirely.
- **Warning.** When anything is ignored, the agent records one warning diagnostic
  (`config_project_keys_ignored`, severity `warning`) that names the ignored keys (key paths only,
  never values) and whether each needs user c …

## Project configuration trust — Project root markers

Source: specs/project-config-trust.md § Project root markers

- **Where it is set.** `projectRootMarkers` (an array of 1 to 8 plain file or folder names) in the
  user file `~/.orvlet/cli/config.json` only. A repository must not choose where its own root ends,
  so the key is never read from a project file, and an invalid user value (separators, `.`, `..`,
  control characters, an empty or oversized list) is ignored with a warning diagnostic and the
  default `.git` applies. Marker names are matched inside each folder, never as paths, so a marker
  cannot point outside the walk.
- **Provenance and trust.** Every discovered file, whatever marker found it, passes the same
  project policy as above: user-only keys are refused, trust-gated keys need folder trust, and
  permission modes only narrow. Configuring a marker widens only which parent folders are read; it
  grants no permission. `/debug-config` shows each file's layer and the one `config_project_keys_ignored`
  warning unchanged.
- **Acceptance.** With `projectRootMarkers: ["pnpm-workspace.yaml"]` in the user file and no `.git`
  below the marker folder, a config in the marker folder is merged under the nested one; an unsafe
  key in either is refused with the warning; a project file that sets `projectRootMarkers` has no
  effect.
- **Executed (row 1770, 2026-11-02).** `tests/fixtures/debug-config-real-cli.row1770.py`
  runs the built CLI in a real pty from `repo/src/deep` with a user file (`logging.level=debug`,
  `permission.mode=build`), a root project file (`logging.level=info` …

## Project configuration trust — Project MCP approvals cover the working folder and sandbox

Source: specs/project-config-trust.md § Project MCP approvals cover the working folder and sandbox

The approval fingerprint of a command (stdio) server includes its working folder and its per-server
sandbox (canonical JSON), and Settings → MCP → Project MCP servers shows both ("Sandbox: None" when
there is none). A project therefore cannot loosen a server's sandbox or move its folder after
approval. Existing stdio approvals show **Changed since approved** once and need one re-approval.

## Project configuration trust — Desktop

Source: specs/project-config-trust.md § Desktop

The desktop has no second reader of project runtime configuration: the window's Local Host starts
the same agent runtime (`createConfig` with the workspace's working folder), so these rules apply to
desktop tasks too. Desktop services that read the project files themselves (Settings → MCP project
server list, the hook review, configuration inheritance discovery) only list or review declarations;
starting them goes through the agent's gates above. The desktop's own proxy, certificate and storage
settings are user-level settings.

## Project environments and managed dev servers — The environment file

Source: specs/project-environments.md § The environment file

- Action and server ids are slugs of their names and must be unique within their list. Shortcut
  slots must be unique.
- Variable names match `[A-Za-z_][A-Za-z0-9_]*` and may not start with `ORVLET_` (reserved for
  the Host). A name cannot be in both `[env]` and `[secrets]`.
- A secret references a credential name (`[A-Za-z0-9][A-Za-z0-9_.-]{0,63}`). The value is stored
  by the Host's OS-backed credential service under `environment-secret:<name>`, set from
  Settings → Environments. The file never contains a secret value, and a secret value is never
  logged, returned by `getProjectEnvironment` or included in run snapshots. A missing secret is
  reported by name and the variable is left unset.
- Settings can create the file from a template when it does not exist. Orvlet never overwrites an
  existing file on its own.

## Project environments and managed dev servers — Trust and enablement

Source: specs/project-environments.md § Trust and enablement

- A project's environment is **enabled** only by an explicit user action (Settings → Environments
  or the header prompt), which records `{ workspaceKey, contentHash }` where `contentHash` is the
  SHA-256 of the exact file bytes. The confirmation shows the setup, cleanup, action and server
  commands and the referenced secret names.
- Trust state is `trusted` (hash matches), `changed` (an earlier content was enabled; everything is
  blocked until the user enables the new content) or `untrusted`.
- Setup, cleanup and actions from the file, and servers declared in the file, run only while the
  state is `trusted`. The Host checks trust at the moment it starts a process, against the file it
  reads at that moment, so a file edited after the UI rendered cannot run unreviewed.
- A detected dev-server candidate (not from the file) runs only when the user presses Start on it;
  the button shows the full command. Detection itself only reads files.
- Nothing runs automatically unless the environment is enabled: worktree setup/cleanup requested by
  the worktree feature return `untrusted` without running anything.
- Records live in the Host-owned file `<dataRoot>/.orvlet/security/project-environments-v1.json`
  (`{ schemaVersion: 1, records: [{ workspaceKey, trustedContentHash?, trustedAt?, autoVerify? }] }`),
  written atomically under the shared file lock, mode 0600. A corrupt file is backed up and treated
  as empty (fail closed: nothing is trusted). **Disable** removes the trust a …

## Project environments and managed dev servers — Repository actions and workspace overrides

Source: specs/project-environments.md § Repository actions and workspace overrides

- **Merge.** `mergeWorkspaceActions(repositoryActions, workspaceEntries)`: an entry with the name (slug) of a repository action
  replaces it (fields it leaves out are kept, for example the shortcut), `hidden: true` removes it for this workspace, any other
  entry adds an action. The merged list is what the header buttons, shortcuts, the environment panel and `runAction` use; each
  action carries `source` (`repository` or `workspace`) and `overrides`. The repository file is never edited by this.
- **Storage.** The Local Host keeps the entries in `<dataRoot>/workspace-actions-v1.json` (`schemaVersion 1`, entries by workspace
  key, mode 0600, written atomically under a file lock; a corrupt file is backed up and read as empty). Entries are validated
  when saved: at most 20, names unique by slug, a visible entry needs a command, shortcut slots 1-9 unique.
- **Settings → Environments → Actions for this workspace** lists the merged actions with where each comes from and offers
  Override / Edit, Hide here / Use repository's / Remove, Show again for hidden ones, and Add action, with a Run on settle switch.
- **Trust.** The enabled-content trust is on the repository file's bytes. The workspace list is typed by the user in
  Settings and is merged in only for a file that is valid; actions still run only while the environment is enabled and the folder is
  trusted, through the same Host check at start time. Nothing in either list runs by itself except run-on-settle below.
- **Run on …

## Project environments and managed dev servers — Interface

Source: specs/project-environments.md § Interface

- Header: for a local project that has an environment file or a detected dev server, a compact
  bar shows the Environment button; with a trusted file it also shows up to six action
  buttons (icon + name tooltip, `Ctrl+Alt+<slot>` for actions with a shortcut, ignored while
  typing in a text field). The Environment button opens the panel. An untrusted or changed
  file shows **Review and enable** instead of running.
- Narrow header (for example with the browser pane open): below a 640 px header width the action
  and review buttons collapse and only the Environment button stays; it is never hidden by the
  header collapse, so the panel stays anchored to a visible trigger. The panel lists the same
  actions (and **Review and enable**) so nothing becomes unreachable. If the trigger nevertheless
  loses its box while the panel is open (it is hidden or unmounted), the panel closes instead of
  floating at the window's corner.
- Panel: the environment actions (trusted file), dev-server candidates with Start / Stop /
  Restart / Open and viewport presets, the preview color scheme, the list of runs with status,
  Cancel, and the selected run's live output. A command the Host refuses or that fails (start,
  stop, restart, run, clear) is reported as a warning toast and also inline at the top of the panel
  (`<label>: <message>`, dismissible) until the next command succeeds.
- Settings → Environments: file status and issues, commands, enable/disable, run setup now,
  create the file f …

## Project instructions and knowledge — Nested AGENTS.md files

Source: specs/project-knowledge.md § Nested AGENTS.md files

- **At task start.** With a repository root (the nearest folder with `.git`), every `AGENTS.md`
  from the repository root down to the task's working folder is loaded, outermost first, after the
  user's `~/.orvlet/AGENTS.md`. Each file is its own "Contents of <path> (workspace instructions):"
  block in the user-context message, so the more specific file comes last and wins on conflict.
  Without a repository root only the nearest `AGENTS.md` walking up is loaded, as before. A project
  with a single `AGENTS.md` produces exactly the same text as before.
- **Size caps at start.** Each file is read up to 100 KiB (unchanged). All workspace `AGENTS.md`
  files together are capped at 200 KiB: a file that no longer fits completely is cut and ends with
  the truncation notice, later files are named as not loaded and get a `user_instructions_budget`
  diagnostic (`specs/instruction-controls.md`, "Size limit").
- **`AGENTS.override.md`.** In each folder an `AGENTS.override.md` is read instead of the
  `AGENTS.md` beside it, at start and for nested files (`specs/instruction-controls.md`).
- **When the agent works in a subfolder.** After a model step's successful Read, Edit, Write,
  MultiEdit or NotebookEdit calls, each folder between the repository root (or the session's
  workspace folder when there is none) and the touched file is checked for an `AGENTS.md`. A file
  that is not already loaded (at start or earlier in the conversation) is appended once as a
  `nested_agents_md` syst …

## Project instructions and knowledge — Verification

Source: specs/project-knowledge.md § Verification

- `packages/services/test/projectKnowledge.test.ts` (run with `tsx --test`): pin validation
  (outside, `..`, symlink out, folder, duplicate, limit), keying by identity, budget and truncation,
  binary and blocked files, contributor output through the hook, remote refusal, AGENTS.md
  creation and conflict detection, corrupt pins file refusal.
- `apps/orvlet-cli/packages/adapters/test/nested-agents-md.test.ts`: load order from the root to
  the working folder, single-file output unchanged, no repository root, total cap, and the nested
  lookup for touched files (excluded folders, already loaded files, symlinked folders).
- `apps/orvlet-cli/packages/core/test/nested-agents-md.test.ts`: reminder once per file, again
  after compaction, blocked text, per-step limit and the `/context` Instructions count.
- Real desktop run: a monorepo with a root and a package `AGENTS.md`; a task at the root reads a
  package file and follows the package instructions.
- Real desktop run: edit AGENTS.md, pin a file, start a task and confirm the agent quotes the pinned
  file.

## Member-scoped shared projects (row 1478) — Starting

Source: specs/project-share-members-row1478.md § Starting

- Command palette → **Share this project…** (desktop, local projects only). It opens **Share
  project** for the active project, keyed by `workspaceIdentity?.trim() || workspacePath`.
- Before sharing the host chooses the scope:
  - **Conversations**: up to 8 of the project's tasks (from the project's task index), checked one
    by one; none is preselected except the task open in the window.
  - **Files**: up to 20 project-relative paths (POSIX, no `..`, not absolute, no backslash).
  - **Project instructions and pinned knowledge** (switch): adds `AGENTS.md` and the project's pinned
    knowledge files (`specs/project-knowledge.md`) as files of kind `instructions` / `knowledge`.
  - The address (This Mac only, Local network or Tailscale, as for `/collab`) and port (default
    47833).
- **Start sharing** starts one listener, creates the invitation
  (`https://<address>:<port>/#fp=<fingerprint>&code=<code>`) and shows it. One project share at a
  time for the whole app; it is independent of `/collab`.
- Sharing ends on **Stop sharing**, when the sharing window closes or reloads, after 8 hours, when
  the address disappears, or when Orvlet quits. Certificate, key, codes and tokens live only in Main's
  memory.

## Member-scoped shared projects (row 1478) — Scope boundary

Source: specs/project-share-members-row1478.md § Scope boundary

- Main holds the scope (task ids, file paths) and the branch owners. Every member request that names a
  task or file outside what that member may see answers **404 "Not shared."**, the same answer as for
  an id that does not exist, before anything is relayed to the window. Members cannot list the
  project's other tasks, other projects, the project folder or the host's settings: there is no route
  for them.
- The sharing window checks again before acting: the task id must be in the scope it holds and
  belong to the shared workspace key; the file path must be one of the scope's paths, and the read or
  write uses `fileService.readWorkspaceTextFile` / `writeWorkspaceTextFile` with the project root as
  `workspaceRoot`, which refuses symbolic-link escapes (`specs/file-editor.md`).
- Conversations are shown through the redacted projection of `/collab` (no reasoning, tool output,
  attachments, model, mode, costs or paths; credentials and home paths redacted).

## Member-scoped shared projects (row 1478) — Member page

Source: specs/project-share-members-row1478.md § Member page

`/` of the listener serves a static member page (HTML, CSS and a dependency-free script, the same
strict content security policy and stylesheet as the `/collab` guest page; the code is read from the
invitation's `#code=` fragment). It joins, lists the shared conversations (a member's own branches
marked "Your branch"), shows a conversation live, offers **Send** and **Branch** to Chat and Edit
members, and opens shared files read-only, or editable with **Save** for Edit members. A browser cannot
pin the certificate; the page tells the member to compare the fingerprint the host shows. A pinned
client (Main's `pinnedRequest`, `collabPeerClient.ts`) verifies it before sending the code.

## Purge one project's stored state (ledger row 1859)

Source: specs/project-state-purge.md § Purge one project's stored state (ledger row 1859)

Settings → Data & storage → **Delete project data…** (and the command palette entry of the same
name) deletes everything Orvlet keeps locally for one chosen project, after listing exactly what
will be removed. It is narrower than **Delete All Data** and than Storage cleanup: one project,
nothing else.

## Project, theme and open commands

Source: specs/project-theme-cli.md § Project, theme and open commands

Ledger rows 3168 (project CLI), 3169 (theme CLI) and 3171 (`orvlet open`, `orvlet app`). Local only: the commands
talk to the running app through the local MCP bridge (`specs/mcp-server-mode.md`), the same token-authenticated Unix
socket `orvlet send` and `orvlet git` use. It exists only while **Settings → MCP → Use Orvlet from other apps** is on.
When the app is not running or the switch is off the commands say so and exit 1; nothing is retried or queued.

## Project, theme and open commands — `orvlet project`

Source: specs/project-theme-cli.md § `orvlet project`

- The id is the workspace key `workspaceIdentity?.trim() || workspacePath`. For a local folder it is the canonical path.
- `add` canonicalizes the path (`/var` and `/private/var` are one folder). A folder that is already a local project is
  not added twice: the command prints the existing id (`added: false`). A path never matches a remote project.
- `<id|path>`: an exact id first, else a local folder path compared by canonical folder. An unknown id exits 1.
- `remove` closes the project entry and releases its workspace preparation, exactly as the sidebar's Remove does. It never
  touches the folder or any saved task history, and is refused (`busy`) while a task in the project runs.
- `--json` prints one object `{ ok, ... }` (and `{ ok: false, error }` with exit 1 on failure).

## Project, theme and open commands — `orvlet theme`

Source: specs/project-theme-cli.md § `orvlet theme`

- A file is validated before anything is sent with the Settings → Appearance rules (`validateUserColorTheme`, 64 KiB
  limit): unreadable files, invalid JSON and bad tokens exit 1. The installed name is `--id`, else the file's `name`,
  else the file name. The app keeps one custom theme; installing replaces it and selects it.
- An unknown built-in id exits 1. `custom` is only selected by installing a file.
- `clear` selects the default theme and keeps an installed custom theme installed.
- The window applies the change, saves it through the settings service and, if the save fails, restores the previous
  appearance and answers an error ("Nothing was changed"). A per-appearance slot theme chosen in Settings still wins in its
  slot; `show` and `set` print a line when one is configured.

## Prompt-cache-aware idle compaction and the resume warning — Idle compaction

Source: specs/prompt-cache-idle.md § Idle compaction

- Setting: Settings → Agent behavior → Automatic compaction → **Compact idle tasks before the
  prompt cache expires** (off by default) and **Only tasks with at least (tokens)** (default
  50,000; 1,000 to 10,000,000). Stored as `idleCacheCompaction: { enabled, minTokens }` in the app
  settings and sent to running agents with `workspace/updateCompactionPreferences`
  (`preferences.idleCacheCompaction`; an older agent rejects the field and simply never does it).
- When a task becomes idle (its turn ended and its queue is empty), the agent plans from the last
  main-turn request (`getLastMainRequestUsage()`: when it was answered and its whole input size):
  enabled, not a local engine, a known lifetime of at least 2 minutes, at least `minTokens`, and the
  cache not yet expired. It is then scheduled 45 seconds before the expected expiry.
- When it fires it checks again: the task must still be idle (no turn, no foreground execution, no
  pending approval, which only exists inside a turn), have no queued input, and the plan must still
  be due. Then it sends an ordinary `compact` command through the task's command executor
  (`clientId: "idle-cache-compaction"`), so command admission order, the compaction lock, the
  `PreCompact` hooks, the configured compaction model and the visible compaction row with its size
  before and after are exactly those of a typed `/compact`. A rejected command (one already running,
  a restore warning) is logged and leaves the task as it is. A turn  …

## Prompt-cache-aware idle compaction and the resume warning — Resume warning

Source: specs/prompt-cache-idle.md § Resume warning

- `session/estimateResume { sessionId, inputPerMillionUsd? }` → `{ sessionId, estimate }`:
  `cached` (with `expiresAt`), `expired` (`uncachedTokens`, `idleMs`, `costUsd` when a price was
  given), `local` (a local engine; `prefillSeconds` when a prefill speed is known) or `unknown`.
  It reads only the running agent's memory (`existing-only` client); a closed task answers
  `unknown`. The agent logs each answer's kind and numbers (`session.estimate_resume`, no text).
- Prefill speed: when a main-turn request's server timings (llama.cpp `timings`, reported by the
  Orvlet Engine) show at least 256 prompt tokens processed in a measured time, the runtime keeps
  that speed for the task (the latest such measurement; a cached request that processed fewer
  tokens keeps the earlier one). A `local` estimate then carries `prefillSeconds` = context tokens
  ÷ that speed; without a measurement it is absent, never guessed.
- Before the desktop composer sends an ordinary message in an existing, idle task, it asks for the
  estimate with the user's own input price for the selected model (Settings → Models, when set).
  When the cache has likely expired and at least 50,000 input tokens would be resent, it shows
  **Resume this long task?** with the idle time, the tokens and the cost: **Resume anyway** sends
  the message; **Start fresh** opens a new task in the same workspace whose draft starts with
  `Continuing from an earlier task: <task link>` and the message (nothing is sent); closin …

## Prompt-cache-aware idle compaction and the resume warning — Verification

Source: specs/prompt-cache-idle.md § Verification

- `apps/orvlet-cli/packages/bootstrap/test/idle-cache-compaction-row1646.test.ts`: lifetimes from
  sent controls; a 200K-token task with a 1-hour cache planned 45 s before expiry under a simulated
  clock (off, below minimum, local, unknown, expired); the resume estimate (cached, expired with the
  user's price and the dialog text, local prefill time); the scheduler sends exactly one ordinary
  `compact` command when due and none while a turn runs, with queued input, for a local engine, below
  the minimum or with the setting off, and a compaction that cleared the facts is not repeated;
  through the real protocol agent the preference is accepted and `session/estimateResume` answers
  `unknown` for a loopback provider with the reported size.
- `apps/orvlet-cli/packages/bootstrap/test/prompt-cache-double-row1646.test.ts`: through the real
  protocol agent and loopback doubles: an Anthropic Messages double declared by the test-only
  variable answers `cached` (5-minute lifetime from the default marks, double-reported cache use,
  `testDouble: true`), a `/compact` then makes the estimate `unknown`; an engine double with
  `timings` answers `local` with `prefillSeconds`; the same doubles without the variable, or under
  the account's own home, answer `unknown`.
- `apps/orvlet-cli/packages/adapters/test/prompt-cache-surface-double-row1646.test.ts`: the
  declaration parser and gate (loopback `http:` origins with a port, two surfaces, path rules,
  isolated home only, at most 8 en …

## Per-model prompt cache time-to-live (row 2695) — Executed

Source: specs/prompt-cache-ttl-row2695.md § Executed

- `pnpm exec tsx --test tests/prompt-cache-ttl-row2695.test.ts tests/provider-cache-retention-row1500.test.ts`: 11 pass.
- Real Electron app (build 438962df), disposable profile: the model was added in Settings → Models →
  Connections with Prompt cache time-to-live = Extended; the "On this provider" line said
  `Sent: prompt_cache_retention = 24h`; the choice was stored on the model; a real
  `POST https://api.openai.com/v1/chat/completions` carried `"prompt_cache_retention":"24h"` as read
  by the last-request inspector (`tests/fixtures/prompt-cache-ttl-real-app.row2695.mjs`, passed).
- `pnpm lint`, `pnpm check:english`, `pnpm architecture:check`, `pnpm typecheck`: clean.

## Prompt cache timeline — Cache miss attribution (row 1386)

Source: specs/prompt-cache-visualizer.md § Cache miss attribution (row 1386)

`/cost` shows the latest 200 recorded causes of the task and its descendants (the existing
16-level ownership tree), newest first, identified by the real request ID and the originating
agent/session. More results set a truncation flag and an explicit bounded-history note. Older
Hosts omit the optional result fields and the section is absent. Both legacy and v4 usage
responses runtime-validate the same bounded enum and row schema.

Acceptance retains real completed-request usage as its source: generate and stream callers
publish a changed-prefix cause after an established cache write; retries/failures, unknown
counts, stale completions and other sessions cannot poison it. Migrated SQLite upserts retain
the cause and physical request ID, and reopened usage queries preserve root/child attribution
and the 200-row bound. The combined app must show the same cause in the timeline and `/cost`
without changing existing token/cost totals, approvals or request routing.

Built-agent acceptance: `tests/prompt-cache-miss-cause-built-cli-row1386.test.ts` starts the built
`orvlet.cjs app-server --stdio --surface desktop` (the Local Host's agent process) against a
scripted OpenAI-compatible model on 127.0.0.1 that reports `prompt_tokens_details.cached_tokens`.
Through real v4 commands it runs a first request, a reused prefix (no miss), Plan mode (the
submitted tools change: `system_or_tools_changed`), a model switch (`model_changed`) and an
unexplained miss on the same model and prefix (`other`). `session/debug` and
`v4/conversation/usage` name the same physical request IDs and causes, newest first in `/cost`;
per-model token totals keep exactly the provider-reported reads. The actual
`TaskCostCacheMisses` and `PromptCacheTimelineSection` components render the captured responses
(`packages/ui/test/fixtures/renderPromptCacheMissRow1386.tsx`). A new agent process resumes the
session and returns the same persisted causes while the in-memory timeline starts empty.
`tests/prompt-cache-expiry-built-cli-row1386.test.ts` (opt-in: it runs only when
`ORVLET_ROW1386_EXPIRY_WAIT_MS` is set) keeps the same built agent idle for that real time against an
Anthropic-format loopback endpoint and asserts the opposite of an expiry claim: a scripted
endpoint is not the vendor, so the miss stays `other`. `likely_expired` itself needs the vendor's
own endpoint and is covered by the observer unit tests (vendor host, requested five-minute and
one-hour TTLs, OpenAI 24 hour …

Desktop acceptance: `tests/fixtures/row1386-desktop-acceptance.ts` (one operator holding the
Electron lock; `ORVLET_FIXTURE_OUTPUT=<new dir>`) runs the unpackaged app, its Local Host and the
built agent with `--use-mock-keychain` in a disposable profile against the same scripted
cache-reporting loopback model. Through the ordinary composer, mode menu (Plan) and model menu
(including the app's "Switching models mid-task can lose cached context" confirmation) it produces
the three causes, checks `/cost` lists them with the persisted physical request IDs newest first,
opens Developer tools from the side pane and checks the prompt cache timeline names the same
causes, then relaunches the same profile and checks `/cost` again without any model request.

## Prompt cache timeline — Replay ordering, signature reset, persisted continuation, and prompt snapshots (row 3321)

Source: specs/prompt-cache-visualizer.md § Replay ordering, signature reset, persisted continuation, and prompt snapshots (row 3321)

- **Assistant `blockIndex` interleaved replay ordering.** Every assistant reasoning block, text
  block, and tool call receives a shared monotonic non-negative integer `blockIndex` at emission
  time (streamed or non-streamed) and persists it on its `TextPart`, `ReasoningPart`, and
  `ToolPart` rows (re-written on every tool-state update; non-model display artifacts such as
  browser turn-end screenshots are excluded). When every block of an assistant message carries a
  valid `blockIndex`, both live history and cold-resume hydration sort and emit wire parts in exact
  interleaved `blockIndex` order (stripping `blockIndex` before serialization to provider SDKs).
  Keep this index when collecting tool calls from response groups or the flat result. A
  call may be listed in both forms. If the grouped entry lacks an index, use the matching
  flat entry's valid index, without adding another call or changing its arguments.
  Historical persisted messages missing `blockIndex` fall back cleanly to the legacy reasoning →
  text → tool-call order without mutating old records.
- **Persistent `signedReasoningReset` tombstone and pre-MCS Anthropic normalization.**
  - Removing reasoning-only or whitespace-only assistant messages for Anthropic Messages happens in
    core request projection (`provider-request-messages.ts`) *before* mid-conversation system (MCS)
    message placement rather than inside the adapter after MCS placement, preventing Anthropic 400
    errors where a `system` me …

## Prompt cache timeline — Verification (row 3321)

Source: specs/prompt-cache-visualizer.md § Verification (row 3321)

- `apps/orvlet-cli/packages/adapters/test/replayOrderingAndResponses.row3321.test.ts`: interleaved
  `blockIndex` wire ordering and legacy fallback, Anthropic ordered folding rules, backtick-tolerant
  signature rejection matching, `signedReasoningReset` prefix projection (including propagated
  non-assistant boundary messages), non-local Claude 5.x (`clientCheck: true`) post-repair
  `thinkingPrefix` digest recomputation across `generateText` and `streamText` without loosening
  mismatches, stateless OpenAI Responses `include: ["reasoning.encrypted_content"]` and trailing
  reasoning cleanup, and `runner-retry.ts` positive `Retry-After` jitter and shared admission
  cooldown.
- `apps/orvlet-cli/packages/core/test/promptSnapshotAndContinue.row3321.test.ts`: live vs
  cold-resume byte-identical `blockIndex` replay, `signedReasoningReset` persistence round-trip,
  pre-MCS blank/reasoning-only assistant removal with `signedReasoningReset` boundary retention,
  persisted hidden `Continue` round-trip, and `runtime/prompt_snapshot` caching,
  `promptProfileDigest` invalidation, and `/reload` tombstones.

## Prompt Enhance for image, video and 3D prompts (row 2646) — Behavior

Source: specs/prompt-enhance-row2646.md § Behavior

Next to the prompt field of the Images panel, the 3D panel and the video shot form (Settings → Media → Create,
kind Video; the same control appears for Image), an **Enhance**
button rewrites the user's short idea into a detailed generation prompt with a local chat model.
Nothing is generated and the prompt field is not changed by Enhance itself: the rewritten prompt is
shown in a review box under the field with the original kept, and the user chooses **Use rewritten
prompt** (replaces the field text; one undo is to retype, the original stays visible until then) or
**Dismiss**. Enhance sends no prompt to any service other than the local Orvlet Engine on this Mac.

## Prompt-injection warnings — Setting

Source: specs/prompt-injection-warnings.md § Setting

Settings → Privacy & network → **Prompt-injection warnings** (`promptInjection.onDetection`,
app settings, default `warn`):

## Prompt-injection warnings — MCP tool definitions

Source: specs/prompt-injection-warnings.md § MCP tool definitions

- **Scanned text:** the tool's title (`title`, else `annotations.title`; never sent to the model),
  its description, and every `description` and `title` string inside its input schema (up to 2,000
  strings, depth 32). Each field is scanned alone and all of them together, joined with spaces, so an
  instruction split across fields reads as one sentence and is still seen. A definition is flagged
  when either reading is flagged.
- **When:** each time a server's tool list is loaded — the first connection of a task, an optional
  server that connects late, and every reconnect (the adapter lists tools again on each
  connection) — and again before every call, against the server's current definition rather than
  the one registered at task start. Orvlet keeps no tool-list cache on disk; the in-memory registry
  and a subagent's borrowed snapshot can be older than the connection, so neither decides a call.
  Orvlet does not follow `notifications/tools/list_changed`: a connection keeps the list it loaded
  (all of it scanned), and a server's changed list is seen on the next connection.
- **A flagged definition** is not registered for the task: it is not in the tool list, not in the
  deferred-tool index, so ToolSearch neither lists nor loads it (a `select:` names it as unknown),
  and a direct call finds no such tool. A tool that was registered while clean and changed on a
  reconnect is refused at call time by the agent, by a subagent (borrowed port) and by the Settings
  inspecto …

## Prompt presets (`/presets`) — Orvlet favorites

Source: specs/prompt-presets.md § Orvlet favorites

**Find a 10× improvement** is built in. Open `/presets` and choose it above the ten personal
slots, or select or submit `/10x` in the composer. The slash menu replaces only its command
token. The dialog appends the favorite to any existing draft on a new line. All paths leave
the text editable and unsent. Inserting either command works before a provider is ready.
Submitting `/10x` with extra instructions keeps those instructions below the question.
The editor represents a single newline as a line break and a blank line as a paragraph
boundary. The draft keeps those breaks when it is edited and sent.
No slot is reserved, initialized or changed. A CLI, custom command or bound agent that owns
`10x` takes precedence in the menu and on submit, regardless of case. Only a command
from the active session can take over the shortcut. The favorite stays in the dialog without
the shortcut badge. Press Up from slot 1 to reach the favorite, then Enter to insert it.

## Prompt presets (`/presets`) — Inserting

Source: specs/prompt-presets.md § Inserting

- `/presets` (the composer's `/` menu, "Insert a saved prompt from your ten numbered presets")
  opens the **Prompt presets** dialog, a list of slots 1 to 10 (shown as `1` … `9`, `0` for slot 10)
  with the first line of each saved text.
  - Keyboard: Up and Down (or Tab) move between slots; Enter inserts the selected slot; the digit
    keys `1` to `9` insert slots 1 to 9 and `0` inserts slot 10; Escape closes. An empty slot cannot
    be inserted ("Slot N is empty").
  - Each row also has **Insert**, **Save draft here** (stores the composer's current text in that
    slot, replacing what it held; disabled while the composer is empty), **Edit** (an inline text
    area with Save and Cancel) and **Clear**.
- `/presets <n>` sent from the composer (n from 1 to 10) inserts slot n without opening the dialog.
  Any other argument shows "Usage: /presets [1-10]" and nothing changes. An empty slot shows "Preset
  N is empty. Open /presets to save one." and the composer keeps the command.
- **Insert** replaces an empty composer with the preset text; when the composer already holds text,
  the preset is added on a new line after it. The text is inserted, never sent: a preset that is a
  slash command (for example `/review`) runs only when the user sends it, through the ordinary
  command path. The composer is focused afterwards.
- A same-named CLI or custom command (`presets`) wins, as for every app command.

## Prompt presets (`/presets`) — Verification

Source: specs/prompt-presets.md § Verification

- `packages/shared/test/promptPresets.row1753.test.ts`: normalization (shape, length, cut, blank
  slots), slot keys (`1`…`9`, `0`), setting and clearing a slot, the insert composition, and the
  `/presets` argument parser.
- `packages/ui/test/promptPresetsPanel.row1753.test.tsx` (jsdom): the panel lists ten slots, digit
  keys and Enter insert, an empty slot refuses, Save draft here stores the composer text, Edit and
  Clear write the ten-slot array, and the settings schema keeps the array across a parse.

## Prompt presets (`/presets`) — Real-app proof (row 2421)

Source: specs/prompt-presets.md § Real-app proof (row 2421)

| Row text | Where |
| --- | --- |
| Ten numbered slots | `PROMPT_PRESET_SLOT_COUNT` and the slot list in `packages/ui/src/prompt-presets/PromptPresetsDialog.tsx`; shape in `packages/shared/src/prompt-presets.ts` |
| Hold reusable prompts or slash commands | any text up to 8,000 characters; a text such as `/review ...` is inserted, never run |
| Open from a keyboard menu | `/presets` in the composer's `/` menu (`usePromptPresetCommands.tsx`), Up/Down/Enter, digits `1` to `9` and `0`, `/presets <n>` |

Executed: `tests/fixtures/prompt-presets-real-app.row2421.mjs` in the source Electron app on a disposable profile with a
scripted loopback model: the menu lists ten slots keyed 1 to 9 then 0; a slash command is saved in slot 1 and a plain
prompt in slot 10 and both reach the settings file; Arrow Down then Enter on an empty slot says so; pressing `0` inserts
slot 10 and closes the menu without sending; `/presets 1` inserts the slash command without running it; the inserted
prompt is sent only when the user sends it; the slots survive a full restart. Not covered: slots synced between
machines (they are local settings).

## Prompt suggestions — Settings

Source: specs/prompt-suggestions.md § Settings

`promptSuggestions` in the app settings (Settings → Agent behavior → **Prompt suggestions**):

## Prompt suggestions — From connected apps (new task, empty composer)

Source: specs/prompt-suggestions.md § From connected apps (new task, empty composer)

- Shown in the same new-task composer header chips as the project suggestions, for a local project
  only (not No project, not a remote project, not Office mode), when `connectedApps` is on. The
  combined row has at most four chips: with project suggestions present, at most two come from
  connected apps and the rest are project chips; with fewer project chips the apps fill the freed
  slots (`emptyComposerPromptSuggestions`). Clicking a chip puts its text into the composer,
  replacing what is there; it is not sent. Nothing is shown until every enabled source has finished
  its read; a source that is unavailable or fails contributes nothing.
- A connected app is a connection the user already made and that is still usable. This feature never
  connects, starts, authorizes or prompts for anything. Sources, one chip of each first, then the
  rest of each:
  1. **Apple connectors** the user enabled in Settings → Connectors (`appleConnectorsEnabled`) whose
     helper-reported authorization (read only when at least one connector is enabled; with none
     enabled the helper is not launched) (`IPlatformService.getAppleConnectorsStatus`,
     `specs/apple-connectors.md`; reading it never prompts) is `granted`, in the connector order of
     `connectedAppPromptSuggestions`, each with that connector's fixed prompt text. A connector that
     is not enabled, not granted, or whose helper/platform is unsupported is not offered, and Messages
     send permission is never inferred.
  2.  …

## Prompt template editor and Save as template (row 2061)

Source: specs/prompt-template-editor.md § Prompt template editor and Save as template (row 2061)

Saved prompt templates are user and plugin command files (`specs/prompt-template-slots.md`). Settings →
Commands already creates, edits, enables and deletes them; this adds saving a past prompt as a template and
the guards that keep an edit from overwriting a template that could not be loaded. The Host's commands
service stays the only writer; nothing new is persisted by the renderer and no network request is added.

## Prompt template slots (row 2060)

Source: specs/prompt-template-slots.md § Prompt template slots (row 2060)

A saved prompt template is a user or plugin command file (`specs/multi-agent-commands.md`; Settings →
Commands). This feature lets the user insert one into the composer as editable text and fill its
placeholders with Tab. Nothing is sent when a template is picked, and no network request is added.
Existing slash commands keep working unchanged: picking `/name` still inserts the command mention
that the runtime expands when the message is sent.

## Prompt template slots (row 2060) — Composer behaviour

Source: specs/prompt-template-slots.md § Composer behaviour

- `/template` (composer `/` menu, plus the command center entry) opens **Prompt templates**, a filterable
  list of the enabled commands of the open project's Host (a remote workspace lists its own Host's). Picking
  one strips frontmatter, parses the slots, replaces the composer text and selects the first slot.
- Tab selects the next slot, Shift+Tab the previous (wrapping); typing replaces the selected slot;
  Escape ends the session and keeps the text and markers. Replacing the whole text, clearing the composer
  or sending also ends it. Tab and Escape defer to the slash and mention panels when they are open.
- Slots are marked with the CSS Custom Highlight API (`orvlet-slot-unfilled`, `-filled`, `-active`).
- On send, markers that were never edited are removed (`getSubmitMarkdown` and the keyboard submit use
  `finalizeTemplateSlotText`); when the Markdown differs from the plain text (mention tokens) the markers are
  removed by their text. A user who pressed Escape sends the markers as they are.
- With no saved templates, the `/` menu ends with a **Create a template** row that opens Settings →
  Commands; `/template` shows the same action.
- The plain-text offsets of the Lexical tree (paragraphs joined by a blank line, line breaks as `\n`) are in
  `prompt-editor/lexicalPlainTextOffsets.ts`.

## Prompt templates — Sections

Source: specs/prompt-templates.md § Sections

- **`compaction`**: the instructions of the task's compaction request (automatic or `/compact`).
  The "text only, no tools" preamble and trailer around it are not a template and are always sent;
  the user's `/compact` instructions are still appended. An empty override uses the default (the
  section cannot be removed). `buildCompactPrompt(customInstructions, template)` in
  `core/src/compact/prompt.ts`.
- **`subagent_general_purpose`**: the system prompt of the built-in `general-purpose` subagent that
  the task's Agent tool starts (`normalizeAgentProfiles({ generalPurposeSystemPrompt })`). Markdown
  agent profiles (including one named `general-purpose`, which replaces the built-in) keep their own
  text; `Explore` is not affected. An empty override uses the default.

## Prompt templates — Variables

Source: specs/prompt-templates.md § Variables

- **Project variables** come from `<project>/.orvlet/prompt-variables.json`
  (`{ "version": 1, "variables": { "team": "payments" } }`; names `[a-z][a-z0-9_]{0,39}`, at most
  50, values single-line text of at most 200 characters, control characters removed). The file is
  read only when the project folder is trusted, like project stream rules: an untrusted repository
  cannot put text into the system prompt. The workspace is the task's own
  (`workspaceIdentity?.trim() || workspacePath`); a remote workspace uses its Host's copy.
- An unknown variable, a project variable that is not defined, or a malformed placeholder stays
  as written, so literal braces in a template never break it. Values are inserted as plain text;
  they are not interpolated again.
- Overrides render through a small, side-effect-free Jinja-compatible subset: `{{ expression }}`,
  `{% if %}` / `{% elif %}` / `{% else %}` / `{% endif %}`, `{% for name in variables %}` and
  `{% for name, value in variables %}` over the project-variable map (with `loop.index`,
  `loop.index0`, `loop.first`, `loop.last` and `loop.length`), `{# comments #}`, and the filters
  `default`, `upper`, `lower`, `trim`, `length`, `replace`, `join` and `string`. `var.name` and
  `variables[name]` both address project variables. Conditions support truthiness, `==`, `!=`,
  `>`, `>=`, `<`, `<=`, `in`, `not`, `and`, `or`, and `is [not] defined|none|string`.
- The renderer never evaluates JavaScript and never renders a value twice. A malf …

## Prompt templates — Settings

Source: specs/prompt-templates.md § Settings

Settings → **Agent behavior** → **Prompt templates**:

## Provider accounts: several accounts per provider and switching between them — Start on the account with the most quota

Source: specs/provider-account-switcher.md § Start on the account with the most quota

Row 3073. An optional policy, **Settings → Models → provider card → Accounts → Start new tasks on the account with
the most quota left** (`providerAccountPolicy: "most-quota"`; absent or `"active"` leaves behavior unchanged), starts
each new task on the provider account that has the most remaining quota.

## Provider cache controls and provider-reported cache diagnostics (row 1500) — Test-only cache surface doubles (row 1646)

Source: specs/provider-cache-controls.md § Test-only cache surface doubles (row 1646)

- The agent process reads `ORVLET_TEST_PROMPT_CACHE_SURFACES`: a comma-separated list (at most 8)
  of `<surface>@<origin>`, for example `anthropic@http://127.0.0.1:54321`. Nothing in Orvlet sets the
  variable; it is not reachable from settings, RPC, the renderer or a provider template.
- It is accepted only when the process runs under an isolated home: the `HOME` the process sees
  differs from the operating-system account's own home directory (`os.userInfo().homedir`). Under
  the user's real home, or when the account home cannot be read, the whole variable is ignored.
- Only `anthropic` and `orvlet-engine` can be declared, only for an `http:` origin on a loopback
  literal (`127.0.0.1`, `[::1]` or `localhost`) with an explicit port, and only with the same path
  rule as the real surface (`/messages` for `anthropic`, `/v1/...` for `orvlet-engine`). Any other
  entry is ignored. A public host, and therefore every provider host a shipped app talks to, can
  never be declared; without the variable every request keeps the table above (only
  `api.anthropic.com` is `anthropic`).
- Everything else follows from the request actually sent: the breakpoints and TTLs come from the
  `cache_control` marks in the body (retention still writes `ttl` only for `api.anthropic.com`, so a
  double sees Orvlet's default marks: 5 minutes), and cache counts are whatever the double reports.
- The wire report of such a request carries `testDouble: true`, so diagnostics and receipts never
  present  …

## Provider cache controls and provider-reported cache diagnostics (row 1500) — Provider-reported counts versus estimates

Source: specs/provider-cache-controls.md § Provider-reported counts versus estimates

- `session/debug` rounds carry `cacheControls` and the existing provider-reported
  `cachedInputTokens`/`cachedWriteInputTokens`. A count the provider did not report stays absent
  (unknown); it is never coerced to zero.
- Prompt cache timeline (`specs/prompt-cache-visualizer.md`): each row names its source:
  "Provider reported N of M prompt tokens read from cache" (also when N is 0) or "Cache use not
  reported by the provider (unknown)", with the provider response id when known and a line for the
  controls sent ("Sent: partition key ·· retention 24h · 3 breakpoints (1h)" or the not-sent
  reason). A row without a provider report shows a hatched "unknown" bar, not a "not cached" bar.
  The summary note distinguishes "This provider reported no cached prompt tokens for these
  requests." (reported zeros) from "This provider did not report cache use for these requests;
  the amounts are unknown." (no report). The likely cause of row 1386 keeps its text
  ("Likely cause: ….") followed by "Orvlet's estimate, not reported by the provider.", and a note
  above the rows says token counts are the provider's own report while causes are estimates.
  Billing totals (`/cost`) keep using the provider usage exactly as before and are unchanged.
- **Unknown versus zero.** The AI SDK reports a missing cache count as 0 for every API format. The
  innermost transport therefore observes each successful response body as it streams through
  (bytes unchanged) and records, under the runner's requ …

## Provider cache controls and provider-reported cache diagnostics (row 1500) — Explicit warming of a task's partition (engine only)

Source: specs/provider-cache-controls.md § Explicit warming of a task's partition (engine only)

`session/warmPromptCache { sessionId }` (agent protocol; CLI `/warm-cache`; desktop **Warm cache**
button) asks the engine to prefill the task's last agent-step prompt into the task's own partition
without generating:

## Provider matrix (row 3234)

Source: specs/provider-matrix.md § Provider matrix (row 3234)

Every provider T3 Code supports can be chosen in Orvlet's Agent menu (Settings → Coding agents lists them
first). This page says, per provider and capability, what is true **today**. Each cell is `yes`, `no — why`
or `unproven — what is missing`. A cell is `yes` only when a run proved it; the evidence column names the run.
Nothing here is a claim about a real account: Orvlet never reads another tool's credentials, never reports
"signed in" (it cannot know), and has not sent a real prompt through any signed-in agent (that uses the
owner's account and needs the owner's yes).

## Provider-neutral models — Local providers

Source: specs/provider-neutral-models.md § Local providers

- A provider whose base URL host is on this Mac or the local network (loopback, RFC 1918 private,
  100.64/10, link-local, IPv6 ULA/link-local, `*.local`) may be saved without an API key for every
  supported protocol. An IPv4-mapped IPv6 address (`[::ffff:127.0.0.1]`, which URL parsing rewrites
  to `[::ffff:7f00:1]`) is judged by its IPv4 address.
- Templates exist for Apple Foundation Models, the Orvlet Engine, Ollama, LM Studio, llama.cpp,
  MLX LM, oMLX, Osaurus, Atomic Chat, MTPLX (`http://127.0.0.1:8000/v1`), mlx-serve
  (`http://127.0.0.1:11234/v1`), Inco Splash (`http://127.0.0.1:8000/v1`), Strata
  (`http://127.0.0.1:8080/v1`), Magnitude (`http://127.0.0.1:10100/inference/v1`), Llama
  (`http://127.0.0.1:9931/v1`, the macOS app's llama.cpp server), TensorFold
  (`http://127.0.0.1:8080/v1`), Rapid-MLX (`http://127.0.0.1:8000/v1`; the server takes the
  first free port in 8000-8009 when started without `--port`, so the base may need editing),
  vMLX (session server `http://127.0.0.1:8000/v1`; desktop gateway
  `http://127.0.0.1:8080/v1`), Unsloth (`http://127.0.0.1:8888/v1`, the Studio backend's
  OpenAI-compatible surface), plus a generic local OpenAI-compatible server. Their base URLs
  are the runtimes' documented defaults and can be edited. A local runtime that serves more
  than one supported wire on the same origin gets one template per wire: the existing
  OpenAI Chat template, plus `<runtime>-messages` (`anthropic-messages`) and
  `<runtime>-responses` (`opena …

## Provider-neutral models — Engine landscape parity (October 2026)

Source: specs/provider-neutral-models.md § Engine landscape parity (October 2026)

- Each engine that serves a loopback API is a user-run provider: a template with its documented
  default base URL, model discovery, and **Detect local runtimes** identification where the
  engine has a published identity answer (Splash's `owned_by: "splash"` and `/status`). Strata has a template only; it
  publishes no identity probe the spec can rely on, and its port is shared with llama.cpp and
  MLX LM, so detection never guesses it from the port.
- Orvlet never starts, stops or reconfigures a third-party runtime (the standing rule for
  local runtime apps): there is no managed sidecar daemon, no spawn-on-boot and no health
  polling loop. The user starts Splash, Strata or any other engine; Orvlet connects to it.
  A two-engine setup (for example a dense quality model and a fast MoE draft model, the
  research's dual-lane arrangement) is two provider entries on two ports, each with its own
  models; the user or a task chooses between them like any other providers.
- Reasoning control reaches these engines the way it reaches every local chat-completions
  runtime: the model's `reasoningLevel` option map (`reasoning_effort` plus
  `chat_template_kwargs.enable_thinking`), stored per model and refreshed by **Fetch models**.
  Splash lists no reasoning facts on `/v1/models`, but its chat-template layer honours both fields
  for every model it serves (measured on Splash 1.3.2), so Fetch models gives Splash chat models the
  disabled/enabled levels.
- Sampling stays the runtime' …

## Provider-neutral models — Model discovery

Source: specs/provider-neutral-models.md § Model discovery

- **Fetch models** lists the models the provider's endpoint serves (`GET {base}/models`, with the
  provider's saved credential for that request only). Where the endpoint reports them, each model
  carries its context window, output limit, image input, tool calling and reasoning support.
- For local runtimes the native API is read as well, because it reports the window the runtime will
  actually serve: Ollama `/api/show` and `/api/ps`, LM Studio `/api/v0/models`, llama.cpp `/props`,
  vLLM `max_model_len`, Rapid-MLX `context_window` and parsers, the Apple bridge `contextSize`.
  When the serving window is smaller than the trained maximum, both are shown and the serving
  window is used.
  The Apple bridge reports Private Cloud Compute's window from the framework's asynchronous
  `contextSize`, asked only while listing models, only when that model is available and for at most
  two seconds; without an answer the field is left out, and the catalog names no window for it. The
  bridge reports that model's quota as `{status, resetDate?}` (`below_limit`, `approaching_limit`,
  `limit_reached`), never the framework's debug text.
  Ollama's tool calling, image input and reasoning come from `/api/show`; when that request fails
  or is skipped, the `capabilities` that `/api/tags` lists (Ollama 0.34 and later) are used.
  A model entry's own `supports_tools` boolean (the Orvlet Engine reports it for every chat model,
  `specs/orvlet-engine.md`) is its tool calling, true or false, ahea …

## Provider-neutral models — Provider health (row 3200)

Source: specs/provider-neutral-models.md § Provider health (row 3200)

Settings → Model providers has a **Provider health** group; the chat shows a banner for an unavailable provider.

## Provider-neutral models — Brand marks and monograms

Source: specs/provider-neutral-models.md § Brand marks and monograms

Provider, model-family, model-hub and runtime marks appear in the model picker, Settings → Models,
the Model Library, Downloads and the agent lists.

## Provider-neutral models — Default models by role

Source: specs/provider-neutral-models.md § Default models by role

The chat model is chosen in the composer. Six background roles may each name their own default
model in **Settings → Models → Default models**; an unset role keeps today's behavior.

## Provider-neutral models — Prompt size

Source: specs/provider-neutral-models.md § Prompt size

- Auto resolves to Minimal when the model's context window is 8,192 tokens or smaller (Apple's
  on-device model); otherwise to Compact when the provider's base URL is on this Mac or the local
  network, or when the model's context window is smaller than 65,536 tokens; otherwise to Full. The
  model object used for a request carries the resolved profile, so the choice follows the model of
  each step (a session that switches from a local to a cloud model gets the full prompt again).
- Full is the complete prompt and tool set. It needs a context window of at least 65,536 tokens:
  measured with Qwen3's tokenizer, the full system prompt and tool schemas alone took 41,130 tokens,
  which a 40,960-token window refuses before the first token. A model whose known window is smaller
  therefore gets what Auto would choose even when Full is selected; an unknown window keeps Full.
  Until row 1471 Auto chose Full above 32,768 tokens; models with windows from 32,769 to 65,535
  tokens now get Compact, because the 41,130-token Full prompt does not leave them room to answer.
- Tools a main-agent profile names explicitly in `tools` are exempt from the narrowing of Compact,
  Minimal and the coding-agent tool profile, and named specialised built-ins are not deferred
  behind ToolSearch (`specs/agent-profiles.md`); the owner's explicit list wins over the size
  heuristic. Only the tools the owner named are added back, so the prompt stays small.
- Compact keeps the same rules in shorter Engli …

## Provider-neutral models — `/reset-cache`: a fresh provider cache, same transcript

Source: specs/provider-neutral-models.md § `/reset-cache`: a fresh provider cache, same transcript

`/reset-cache` (no arguments; desktop composer and CLI) drops the provider-side state Orvlet keeps
for a task without touching its conversation. It is the counterpart of OMP's `/fresh`; Orvlet's own
`/fresh` starts a new task from a summary (`specs/session-continuation-commands.md`).

- The runtime owns a **cache generation** per session (0 by default). The prompt cache scope is the
  session id at generation 0 and `<session id>#<generation>` after, so the derived key (and a
  llama.cpp slot, an oMLX/mlx-serve/Engine `prompt_cache_key` partition or an MTPLX session header)
  changes; every later request of the session, including compaction and the side purposes derived
  from it, uses the new key. The provider's old cache entry or slot is no longer addressed and ages
  out on the provider's own terms; nothing is deleted remotely.
- The generation is persisted as the session entry `runtime/prompt_cache_generation` and restored
  on resume, so a reopened task keeps the new key.
- The transcript, the model history, the context prefix, the model, mode and every approval are
  unchanged; the next request carries the same messages with a different key. Providers without a
  declared key mode receive nothing different; the reply says so ("This provider keeps no
  per-task cache key; nothing to reset.").
- It is a local command turn like `/reload` (runtime command queue, never in the middle of a model
  step, no model request, no tokens) and its reply is shown as the same local notice row
  (`contextReloaded` marker), for example: "Started a fresh provider cache for this task. The
  conversation is unchanged; the next request rebuilds the model's cache." In a subagent or workflow
  actor task it replies that it is not available.
- Parsing: `isResetCacheCommand` (` …

## Provider-neutral models — Parallel requests

Source: specs/provider-neutral-models.md § Parallel requests

- A local server serves a fixed number of requests in parallel (llama.cpp `--parallel`, LM Studio's
  parallel setting, `OLLAMA_NUM_PARALLEL`, default 1); more requests queue inside the server, where
  they count against the agent's inactivity and response timeouts and show nothing to the user.
  With a limit, the extra starts wait in Orvlet instead and say so (**Waiting for a free slot**,
  `specs/local-model-agent-aids.md`).
- **Read from server** next to the field asks the provider's server once (GET only; llama.cpp
  `/props` `total_slots`, LM Studio `/api/v1/models` loaded instances' `config.parallel`) and fills
  the field with the answer, which the user then saves. For Ollama, the API does not expose the
  effective `OLLAMA_NUM_PARALLEL`, `OLLAMA_MAX_LOADED_MODELS`, or `OLLAMA_MAX_QUEUE` settings, so
  Orvlet leaves the field unchanged and names them instead of inferring their values. The one
  exception is the Ollama server Orvlet itself started with chosen limits
  (`specs/ollama-server-limits-row-626.md`): for a provider on `127.0.0.1:11434` or
  `localhost:11434` while that server runs, Read from server fills the `OLLAMA_NUM_PARALLEL` value
  Ollama reported at its startup (else the value Orvlet passed), from Main's status without asking
  the server. While that server runs, a saved value higher than its parallel limit (for example
  after Change limits lowered it) is flagged on the field and on the server's card, never rewritten.
  A manually entered and saved `ap …

## Provider-neutral models — Local models page

Source: specs/provider-neutral-models.md § Local models page

- Opening the page and pressing **Refresh** probe the same loopback ports as Detect local runtimes,
  plus the base URLs of saved providers on this Mac or the local network. While the page is open,
  the Ollama server Orvlet started settling in another state (running, stopped or failed) probes
  them once more (`specs/ollama-server-limits-row-626.md`). Each of these is one probe: reading
  that server's status or opening its limits dialog never probes. Nothing is probed at startup, on
  a timer or while the page is closed.
- Each answering runtime shows its base URL, version when reported, and the Orvlet providers whose
  base URL points at it, with **Open provider**; a runtime no provider uses offers **Add as
  provider**, which creates the provider from the runtime's template, sets the detected base URL and
  opens its model list (the same flow as a detected runtime in Add provider).
- Each model shows its serving and maximum context window, tool calling, image input, reasoning,
  embedding-only and loaded state. Ollama models also show size on disk, parameter size,
  quantization, memory in use (`/api/ps` `size_vram`, else `size`) and when an idle model unloads.
- Ollama models can be managed from the page, each by an explicit click: **Pull** by name with a
  progress bar and **Cancel** (`POST /api/pull`, streamed), **Load** for a chosen keep-alive
  (`POST /api/generate` with `keep_alive`), **Unload** (`keep_alive: 0`) and **Delete**
  (`DELETE /api/delete`) after a confi …

## Provider rate-limit continuation (row 1381) — Migration

Source: specs/provider-rate-limit-continuation-row-1381.md § Migration

None. Absolute reset timestamps and raw reset header values are used only in-process and are not persisted or sent to another service. The existing retry status and log carry the chosen relative delay; response header values remain sanitized. The provider rate-limit snapshot and `/limits` behavior remain unchanged.

## Publishing to destinations the user owns

Source: specs/publishing.md § Publishing to destinations the user owns

This covers `/share` (a conversation to a secret gist), conversation share links, artifact
publishing and export to a Google Drive for desktop folder. Local export
(`specs/conversation-export.md`) is unchanged.

## Publishing to destinations the user owns — What can be published

Source: specs/publishing.md § What can be published

- **Conversation** (`/share` in the composer, the task menu's **Publish…**, the command palette
  **Publish conversation…**; like export they dispatch a window request that the session pane
  showing the task answers, `packages/ui/src/publishing/publishRequests.ts`): the redacted Markdown
  and HTML renderings of
  `specs/conversation-export.md` (the same rows, redaction and HTML policy), as `conversation.md`
  and `conversation.html`.
  Both files are **read-only snapshots** (`specs/conversation-export.md`, "Read-only snapshot"): they
  state when they were taken and that they do not update when the task continues.
- **Artifact** (artifact pane **Publish…**): the files of the version on screen (entry and
  captured assets from the artifact store), under their relative paths. Markdown and Mermaid
  artifacts are published as their source files.
- **Benchmark receipt** (Settings → Local models → Orvlet Engine card, **Publish receipt…** after a
  benchmark, `specs/orvlet-engine-runtime-parity.md`): subject `{ type: "benchmark", model,
  createdAt }`, files `benchmark.json` (the receipt: numbers, the model id and format, the load
  settings and this Mac's chip, memory and macOS version; the receipt's local file path is left
  out). Only the fields the receipt format defines are published (fields a newer engine adds are
  left out until reviewed). Engine model and draft ids are catalog ids (`orvlet/…`, Hugging Face
  repositories, `lmstudio/…`, `library/<folder>/<path inside it>` …

## Publishing to destinations the user owns — Publishing and revocation (Host)

Source: specs/publishing.md § Publishing and revocation (Host)

- **Gist answer check**: the returned id must be a gist id and `html_url` must be an `https`
  link on `gist.github.com` (github.com) or on the Enterprise host itself; otherwise the new gist is
  deleted and the publish fails, so no other link is ever stored or opened.
- **Gist publish**: `gh api --method POST gists --input <file> --hostname <host>` with
  `{ description, public: false, files }` in a private temporary file that is removed afterwards
  (or `POST <api>/gists` with the saved token). When `gh` reports it is not signed in and a token is
  saved, the token is used once. The record keeps the gist id and
  `html_url`; the link is the `html_url`.
- **Gist revoke**: `gh api --method DELETE gists/<id>` (or `DELETE <api>/gists/<id>` with the
  token). A `404` means it is already gone and is recorded as revoked.
- **Folder publish**: files go to `<folder>/<slug>-<yyyy-mm-dd>[-n]/`, created with exclusive
  creation, never overwriting. The record keeps each file's SHA-256.
- **Folder revoke**: deletes exactly the files the record lists, only when each file is still a
  regular file (not a symbolic link) whose real parent folder is inside the published folder, and
  still has the recorded SHA-256; a subfolder replaced by a link is never followed and its files are
  reported as kept, then removes the directory if it is empty. A changed file is left in place and
  reported ("changed since it was published; not removed").
- The dialog's **Published** list shows the subject's r …

## Publishing to destinations the user owns — Failure semantics

Source: specs/publishing.md § Failure semantics

- `gh` missing and no token: "Install GitHub CLI or add a GitHub token in Settings → Git" and
  nothing is sent.
- A publish that fails after a gist was created (for example while writing the record) deletes the
  new gist before reporting the error, so no unlisted gist is left without a record.
- A missing or unwritable folder fails before writing anything.
