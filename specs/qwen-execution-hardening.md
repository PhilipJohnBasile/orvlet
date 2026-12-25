# Qwen execution hardening (clean-room)

## Goal

Improve execution reliability, tool-calling accuracy, thinking-mode fidelity, KV-cache prefix reuse, and long-horizon context compaction for local and remote Qwen3, Qwen3.5, Qwen3-Coder, Qwen3-Next, Qwen3.6, and Qwen4 models across `OrvletEngine` (`packages/desktop/native/orvlet-engine`), `@orvlet/cli` adapters and core runtime (`apps/orvlet-cli`), and built-in provider definitions (`config/provider/orvlet-builtin.json`, `packages/services`).

All capabilities are clean-room implementations designed against Orvlet's contracts, single-owner state architecture, and `specs/standalone-desktop.md`.

## Clean-room and standalone desktop boundary

Per `specs/standalone-desktop.md`, Orvlet strictly excludes:
- hosted vendor OAuth flows (`QWEN_OAUTH`) or vendor subscription tiers;
- cloud object-storage media uploads (`oss://`);
- outbound vendor telemetry or analytics collectors (OTLP/Clearcut);
- outbound client/host/session fingerprinting headers (`X-DashScope-UserAgent`, `X-DashScope-AuthType`, OS/arch/session metadata).

Only protocol-required request fields and opt-in protocol headers (such as DashScope `X-DashScope-CacheControl: enable` when prompt caching is enabled for a DashScope compatible-mode endpoint) are emitted.

## Behavioral requirements

### 1. Multi-step `reasoning_content` replay and OpenAI wire mirroring
- **OrvletEngine MLX (`NativeChatInput.swift`)**: Text-only turns (`!hasMedia`) for reasoning-capable MLX architectures whose Jinja chat templates read `message.reasoning_content` (including `qwen3`, `qwen3_moe`, `qwen3_5`, `qwen3_5_moe`, `qwen3_next`, and `Inkling2Chat`, excluding Flint/Harmony/Onyx custom history protocols) pass raw OpenAI message dictionaries (`UserInput(messages: ...)`) whenever history contains assistant reasoning, preserving `reasoning_content` and parsed/respelled tool-call arguments so KV prefix caches remain valid across multi-step tool loops.
- **OrvletEngine OpenAI inbound (`LocalAPIRequest.swift`)**: OpenAI-compatible assistant messages accept `reasoning_content` and fall back to `reasoning` (validating string type, preferring `reasoning_content` when both exist).
- **CLI OpenAI adapter (`transform.ts`)**: Outbound OpenAI-compatible replay for Qwen models mirrors assistant `reasoning_content` onto `reasoning` when replaying historical assistant turns so gateways and templates expecting either field keep interleaved reasoning intact.

### 2. Qwen XML tool-call recovery and XML entity decoding
- **OrvletEngine (`QwenXMLToolCallNormalizer.swift`, `NativeGuardedToolStreamTask.swift`, `NativeAPIGeneration.swift`, `NativeReasoningToolCallRecovery.swift`, speculative generation paths)**: Tool calls parsed under `.xmlFunction` or `.qwen35` formats recursively decode standard XML entities (`&lt;`, `&gt;`, `&quot;`, `&apos;`, with `&amp;` decoded last to prevent double-unescaping `&amp;lt;`) in string argument values. `ToolArgumentSpellingStore` records the raw model spelling against the decoded arguments so Turn N+1 re-emits the original tokens for KV-cache prefix parity while tools execute with decoded text.
- **CLI adapters (`xml-tool-call-recovery.ts`, `text-tool-call-parser.ts`, `runner-normalization.ts`)**: Recover Qwen `<function=NAME><parameter=KEY>VALUE</parameter></function>` blocks (with or without `<tool_call>` wrappers) on Ollama, LM Studio, vLLM, SGLang, OpenRouter, and text tool-calling paths. Apply XML entity decoding (`&amp;` last), single delimiting newline stripping (at most one leading and one trailing `\r?\n`), and false-positive anatomy guards (rejecting matches inside Markdown fences, HTML comments, 4-space indented code blocks, `<example>` tags, and bare `<function=...>` blocks in prose-dominated responses where non-call prose exceeds 80% of content).

### 3. Streaming `<think>` / `<thinking>` extraction, close-only safety, and orphan closing filter
- **`model-execution.ts`**: Enable `<think>`/`<thinking>` extraction for both local and remote OpenAI-compatible endpoints whenever structured reasoning deltas are absent.
- **`think-tag-reasoning.ts`**:
  - Match `<think>`/`</think>` and `<thinking>`/`</thinking>` case-insensitively.
  - Eliminate premature 256-char / 1.5s flushing of unfinished template-prefilled reasoning into visible assistant text: when a stream begins inside an implicit prompt-opened reasoning span (no explicit opener tag seen) and never closes before EOS or exceeds lookahead, do not dump reasoning + literal `</think>` as visible answer text; when `</think>` / `</thinking>` arrives at any point, classify preceding buffered content as reasoning and emit only subsequent content as visible text.
  - Strip orphan leading/empty-prefill closing `</think>` / `</thinking>` tags (`TrailingThinkingTagFilter` behavior) so they never leak into assistant replies.

### 4. Microcompaction `ReadFileState` disarming and persisted-output stub protection
- **`microcompact.ts`, `runtime/helpers/compact.ts`, `read-state-support.ts`**:
  - Track every `Read`/`Edit`/`Write` `toolCallId` cleared by microcompaction and evict or disarm matching entries in `runtime.readFileState` so subsequent `Read(file_path)` calls re-read the file instead of deadlocking on `file_unchanged`.
  - Detect already-spilled `<persisted-output>` artifact stubs (`isPersistedOutputStub`) and skip overwriting them during microcompaction so persisted file pointers survive.

### 5. Qwen catalog, thinking controls, `preserve_thinking`, forced `tool_choice` fallback, and `presence_penalty`
- **OrvletEngine sampling defaults (`EngineCheckpointDefaults.swift`, `GGUFSamplingDefaults.swift`)**:
  - Parse and apply top-level `presence_penalty` (`-2...2`) from `generation_config.json` and `general.sampling.penalty_present` (`-2...2`) from GGUF metadata, surfacing it in `explain(...)` only when set (matching `min_p`).
  - Extend `Instruct.forConfig` to provide Qwen3.5 non-thinking card defaults (`temperature: 0.7, topP: 0.8, topK: 20, minP: 0, presencePenalty: 1.5`) for `qwen3_5_moe` and `qwen3_next` in addition to dense 27B `qwen3_5`, while keeping existing dense shape guards intact.
- **Provider catalog & discovery (`config/provider/orvlet-builtin.json`, `providerModelDiscoveryReasoning.ts`)**:
  - Add/update Qwen3-Coder (`qwen3-coder*`), Qwen3.5 (`qwen3.5-27b`, `qwen3.5-35b-a3b`, `qwen3.5-122b-a10b`, `qwen3.5-397b-a17b`), `qwen3.6-35b`, `qwen4-max`, and Ollama vision families (`qwen3-vl:*`, `qwen2.5vl:*`).
  - Route `chat_template_kwargs.enable_thinking` for local vLLM/SGLang/MLX OpenAI-compatible endpoints while preserving top-level `enable_thinking` and `thinking_budget` for DashScope compatible-mode endpoints.
- **Thinking continuity (`model-option-map-fetch.ts`)**: Extend `applyPreservedThinking` to emit `preserve_thinking: true` for DashScope Qwen endpoints and `chat_template_kwargs.clear_thinking: false` for local vLLM/SGLang Qwen endpoints.
- **Forced `tool_choice` fallback (`forced-tool-choice.ts`)**: Extend `withForcedToolChoiceFallback` to degrade forced `tool_choice` to `"auto"` when Qwen thinking mode is active and the server rejects forced tool choice with HTTP 400.
- **Ollama native chat adapter (`ollama-native-chat-request.ts`)**: Translate `enable_thinking` / `chat_template_kwargs.enable_thinking` cleanly to Ollama's `think` field and map `presence_penalty` into Ollama `options.presence_penalty` instead of rejecting with an unsupported-field error.

### 6. OpenAI-compatible / XGrammar tool schema relaxation
- **`tool-transform.ts`, `todo.ts`, `code-map.ts`**:
  - Relax `additionalProperties: false` on OpenAI-compatible non-strict tool schemas that have optional non-nullable properties so XGrammar, Outlines, vLLM, and DashScope validators do not reject valid tool calls or force optional keys into `required`.
  - Set `additionalProperties: true` on open `{ type: "object" }` schemas lacking explicit `properties`.

### 7. Qwen-aware `Edit` Unicode normalization, clean-line deletion, stale-read recovery, and post-edit snippet
- **`edit-matchers.ts`**: Add matchers for full-width/non-breaking spaces (`\u3000`, `\u00A0`), Unicode dashes (`\u2010`–`\u2015`, `\u2212`), bidirectional `\uXXXX` escape matching, and clean-line deletion (`maybeAugmentOldStringForDeletion`) consuming one adjacent newline when `new_string === ""` and a full line is removed.
- **`edit.ts`**:
  - Allow literal-only stale-read auto-recovery when `old_string` occurs literally exactly once (`occurrences === 1`) in the current on-disk file.
  - Return a concise ±4-line confirmation snippet around the edited region after successful edits.

### 8. Cumulative SSE delta guard, incomplete-arguments write guard, and SHA-256 truncation diagnostics
- **`streaming-tool-call-assembler.ts`**: Detect gateways streaming cumulative `arguments` snapshots (each chunk prefixed with prior accumulated buffer) and normalize to incremental deltas instead of concatenating duplicates.
- **`text-tool-call-parser.ts` & `turn-tools.ts`**:
  - Record `hadIncompleteArguments` provenance whenever JSON repair closes an unterminated string or object.
  - Refuse mutating file tools (`Write`, `Edit`, `HashlineEdit`, `ApplyPatch`) when `hadIncompleteArguments` is true, returning a budget-aware `usedTokens / limitTokens` split hint.
  - Include `Full output sha256: <hex>` in truncated/spilled tool output envelopes.

### 9. DashScope / OpenAI-compatible explicit `cache_control` breakpoints
- **`transform.ts` & `provider-cache-controls-row-1500.ts`**: When targeting DashScope `/compatible-mode/v1` with prompt caching enabled, emit `X-DashScope-CacheControl: enable` and `cache_control: { type: "ephemeral" }` content breakpoints on the system prompt and the last historical user/tool turn without emitting any vendor fingerprinting headers.

### 10. CJK-aware token estimation, dynamic `max_tokens` clamping, and `observedServerCeiling`
- **`manual.ts` / `context/utils.ts`**: Estimate tokens with CJK/non-ASCII awareness (`Math.ceil(asciiChars / 4 + nonAsciiChars * 1.5)`) instead of ASCII-only `chars / 4`.
- **Window clamping**: Dynamically clamp outbound `max_tokens` against remaining context headroom (`clampMaxOutputTokensForWindow`) and parse strict vLLM/SGLang/llama.cpp HTTP 400 context-overflow messages into a session-local `observedServerCeiling` for automatic retry clamping.

### 11. Compaction snapshot validation, KV-cache-sharing compaction, and fork subagent tool-schema parity
- **`manual.ts`, `policy.ts`**:
  - Validate compaction summaries with `hasUnclosedStateSnapshot` / `endsInsideTag` before committing so truncated XML/tag summaries are rejected or retried cleanly.
  - Support KV-cache-sharing compaction mode that preserves byte-identical system prompt, tool definitions, and conversation prefix for the compaction turn.
- **Fork subagents**: Preserve byte-identical tool declarations from the parent turn on forked subagents for KV prefix reuse while continuing to enforce tool allowlist/denylist restrictions at the runtime execution gate.

### 12. `Grep` content read-credit for literal `Edit` and screenshot-overflow compaction trigger
- **`grep.ts`, `read-state-support.ts`, `edit.ts`**: Grant narrow `Grep` (`output_mode: "content"`) read credit strictly for literal `Edit` verification when the exact `old_string` is present verbatim once in the file; never grant `Grep` read credit for `Write` (full file overwrite).
- **`policy.ts`**: Trigger auto-compaction when active conversation history exceeds 20 tool-result images (screenshot overflow threshold) even when text token count remains below the text threshold.

## Wave 2 behavioral requirements (clean-room cross-repo scout follow-up)

### 13. Normalized `0..1000` CUA coordinate boundary, browser DOM-ref separation, `32px` ViT zoom alignment, and `image_url` UMA eviction cap
- **Desktop CUA coordinate boundary (`computer-use-coordinate-boundary.ts`, `computer-use-input-entries.ts`)**:
  - Support an explicit process-owned `0..1000` normalized coordinate mode at the canonical Computer Use dispatch boundary (`pixel = Math.round((normalized / 1000) * dimension)` clamped to `[0, dimension - 1]`).
  - Fail closed with a structured `missing_coordinate_basis` error if normalized coordinates are supplied without a verified observed window/screen `(width, height)` basis — never silently treat `0..1000` normalized coordinates as raw screen pixels.
  - Enforce browser coordinate separation (`assertBrowserNormalizedCoordinatePolicy`): CSS pixels in browser tools (`browser_click`, `browser_pointer`, and browser coordinate actions) do not share the desktop screenshot coordinate basis; in normalized mode, raw browser `(x, y)` coordinates are refused with `browser_ref_required` unless a fresh browser DOM `ref` is supplied.
- **Vision zoom alignment & UMA image budget (`computer-use-coordinate-boundary.ts`, `compact/image-budget.ts`)**:
  - Snap zoomed image crop dimensions to `32px` ViT grid multiples (`16px` patch × `2×2` spatial merge) and cap upscaling at `IMAGE_MAX_UPSCALE = 8` (`alignZoomCropToViTGrid`) to eliminate secondary bicubic resampling blur.
  - Provide an in-place wire/context image eviction budget (`enforceImageUrlBudget`) that replaces the oldest historical `image` / `image_url` blocks above the configured active image cap with compact placeholders while preserving the newest screenshots and never mutating persisted transcript history.

### 14. Wire-only prompt context ordering, atomic tool-turn compaction boundary, bounded-quantifier secret scanning, and UMA memory-pressure microcompaction
- **Wire-only prompt context ordering (`runtime/helpers/prompt-context-order.ts`, `provider-request-messages.ts`)**:
  - On outbound wire copies only (never mutating stored `MessageHistory`), relocate trailing harness reminder blocks (`<system-reminder>`, hook outputs, memory catalog blocks) inside the latest user turn ahead of the user's real prompt content so the user's actual task is always the final text read by the model.
- **Complete tool-call/result compaction boundary (`compact/retained-compaction-tail.ts`, `runtime/helpers/compact-selection.ts`)**:
  - Validate compaction split boundaries (`alignCompactionBoundaryToCompleteToolTurns`) so compaction never splits an assistant `toolCalls` message from its matching `role: "tool"` result messages across the summarized/preserved seam.
- **ReDoS-safe bounded-quantifier secret scanning (`packages/shared/src/secret-text-redaction.ts`, `memory/store-guards.ts`, `cli/src/bench-repo-recorder.ts`)**:
  - Extend shared secret scanning with linear-time bounded-quantifier shapes covering AWS (`AKIA`), GCP (`AIza`), Alibaba Cloud (`LTAI`), Anthropic (`sk-ant-`), OpenAI (`T3BlbkFJ` bounded `{20,512}`), Hugging Face (`hf_`), GitHub/GitLab PAT (`ghp_`/`github_pat_`/`glpat-`), Slack (`xox[baprs]-`), Stripe (`sk_live_`/`rk_live_`), and PEM private keys (`scanTextForSecrets`, `redactSecretTextWithCount`).
  - Enforce secret refusal on `FileMemoryStore` writes and secret redaction on `bench-repo` harvested distillation traces (`buildHarvestedTeacherBundle`) so harvested visible traces never persist credentials.
- **UMA memory-pressure microcompaction (`compact/memory-pressure-monitor.ts`, `compact/microcompact.ts`)**:
  - Provide a ring-buffer RSS/CPU `MemoryPressureMonitor` (pure ring buffer with injectable sampler, zero hidden background timers) that evaluates sustained Apple Silicon UMA pressure spikes and feeds `memoryPressureTriggered` into `maybeLocalMicrocompactMessages` so older tool outputs clear proactively before OOM/swap thrash.

### 15. `Qwen3.8` chat/wire compatibility and `kapitsa 0.2.40` serving invariants
- **`Qwen3.8` wire & discovery controls (`qwen38-kapitsa-compat.ts`, `qwen-wire-compat.ts`, `model-option-map-fetch.ts`, `config/provider/orvlet-builtin.json`, `providerModelDiscoveryReasoning.ts`)**:
  - For `Qwen3.8` (`qwen3.8*` / `qwen3_8*`), enable `preserve_thinking: true` by default unless explicitly set to `false` (matching Qwen3.8's default chat-template KV-prefix retention across multi-turn tool calls), normalize `reasoning_effort` (`low` | `medium` | `xhigh`, defaulting cleanly to `medium` for drop-in `Qwen3.6` compatibility), and normalize empty/blank assistant tool-call `arguments` to `"{}"` (empty-arguments tool-call guard).
  - Add built-in catalog and discovery metadata for `qwen3.8-27b`.
- **`kapitsa 0.2.40` serving & `OrvletEngine` static admission guards (`qwen38-kapitsa-compat.ts`, `providerModelDiscoveryRuntimeFacts.ts`, `Qwen38ServingGuards.swift`)**:
  - Expose canonical Kapitsa vision serving defaults (`KAPITSA_RECOMMENDED_IMAGE_MAX_PIXELS = 4_194_304` with `32px` ViT grid alignment, overriding Kapitsa's `1.2 MP` Retina-blurring default) and mark Kapitsa discovered models as supporting `image_url` inside `role: "tool"` messages (`supportsToolImageUrl: true`).
  - Provide static pre-launch MoE quantization invariant validation (`validateQwenMoESharedExpertFormat` in TypeScript and `Qwen38ServingGuards.validateMoESharedExpertFormat` in Swift): admit uniform `shared_expert.{gate,up,down}` quantization formats (including `Q4` routed × `Q8-g64` shared), fail closed on mismatched `shared_expert` precisions or fatal `Q4` routed × `BF16` shared combinations, and explicitly disclose when `--profile fast` is a no-op on Qwen3.5/Qwen3.6 MoE models.

### 16. Live-delivery milestone/steering MCP primitives and ACP standalone compaction/steering helpers
- **Workspace-scoped Live-Delivery MCP tools (`cli/src/mcp-serve/live-delivery-tools.ts`, `server.ts`, `tool-exposure.ts`)**:
  - Expose four lightweight MCP primitives (`ld_begin`, `ld_publish`, `ld_status`, `ld_done`) backed by single-owner `LiveDeliverySessionTracker` with progressive `tool_search` discovery, supporting incremental shippable milestone tracking, queued mid-task user steering feedback delivered after tool calls, and optional premature-completion budget guards when milestones or steering feedback remain pending.
- **ACP standalone compaction and steering helper (`adapters/src/external-agent/acp-compact.ts`)**:
  - Extend `acp-compact.ts` with clean multi-backend steering, permission-gate summary, and standalone compaction helpers (`requestSessionCompactWithFallback`, `createAcpSteeringQueue`) preserving existing `session/compact` / `_kiro/session/compact` `-32601` graceful fallback semantics.

### 17. Qwen3.8-27B Think-Pi LayerFit mixed-precision parsing, embedded 8-bit MTP staging, BF16 vision preservation, and mixed edit+terminal RLVR efficiency-reward contract (Row 3358)
- **Real LayerFit checkpoint schema (`netprojects/Qwen3.8-27B-think-pi-adapted-LayerFit-MLX-4bit`)**:
  - `model_type: "qwen3_5"` (`Qwen3_5ForConditionalGeneration`), `dtype: "bfloat16"`, `text_config.model_type: "qwen3_5_text"` (`num_hidden_layers: 64`, `mtp_num_hidden_layers: 1`), `vision_config` (`depth: 27`, `hidden_size: 1152`, `out_hidden_size: 5120`), top-level `quantization` (`bits: 4`, `group_size: 64` plus 498 per-layer `language_model.*` affine overrides spanning 3/4/5/6-bit at `group_size: 64`, with zero `vision_tower.*` quantization entries so all 333 `vision_tower.*` tensors remain unquantized BF16), and top-level `mtplx_mtp_quantization: {"bits": 8, "group_size": 64, "mode": "affine"}` (without requiring a `"prequantized": true` flag) pairing 31 embedded 8-bit `mtp.*` tensors in `model-mtp.safetensors` indexed in `model.safetensors.index.json`.
  - Companion pure-RL checkpoint `RadixArk/DaisyRose-27B-GGUF` (`DaisyRose-27B-Q4_K_M.gguf`, `qwen35`, `block_count: 65` = 64 trunk [48 recurrent + 16 attention] + `nextn_predict_layers: 1`, `context_length: 262144` + sibling `mmproj-DaisyRose-27B-BF16.gguf`) is inspected header-only via `GGUFModelMetadata` + `GGUFVisionSupport`.
- **Mixed-precision `config.json` inspector (`Qwen38ServingGuards.inspectLayerFitMixedPrecisionConfig`)**:
  - Accepts both explicit BF16 vision entries (`"vision_tower": false` / `{"dtype": "bfloat16"}`) and implicit BF16 vision preservation (`vision_config` present with BF16 dtype and zero low-bit `vision_tower.*`/`visual.*` overrides in `quantization`). Still fails closed if any `vision_tower.*`/`visual.*` override is low-bit quantized or if neither explicit nor implicit BF16 vision preservation is declared.
  - Accepts both explicit `quantization["mtp.*"]` 8-bit entries and top-level `mtplx_mtp_quantization` (`bits == 8`, `group_size ∈ {32, 64, 128}`, `prequantized != false`) alongside `mtp_num_hidden_layers >= 1`. Reports the per-layer trunk bit histogram (`trunkPerLayerBitHistogram`) alongside existing summary fields.
- **Embedded 8-bit MTP staging (`NativeMTPModel.swift` / `NativeMTPStaging`)**:
  - `NativeMTPModel.resolvedStagingQuantization(configRoot:hasPrequantizedTensors:)` applies `mtplx_mtp_quantization` when `prequantized == true` OR when `prequantized` is omitted and the MTP sidecar/embedded tensors actually contain prequantized `.scales` tensors (while honoring explicit `prequantized == false` as unquantized), merging any per-module `mtp.*` overrides on top and dropping unrelated `language_model.*` / `vision_tower.*` trunk entries.
  - For `.embedded` sidecars on VLM-capable Qwen3.5 targets (`qwen3_5`, `qwen3_5_moe`, `qwen3_5_mtp`) loaded with `textOnly == false` and `selection.loader == .vision`, `NativeMTPStaging` retains `vision_config` so `MTPDrafterModelFactory` selects `Qwen35VLMNextNDraftModel`; when `textOnly == true` or for text-only/non-VLM-MTP targets, `vision_config` and `audio_config` are dropped so the text drafter loads.
- **Vision loader embedded-MTP exclusion & LayerFit layout preflight (`EngineVisionLoader.swift`)**:
  - Upstream `MLXVLM.Qwen35.sanitize(weights:metadata:)` returns early on `metadata["format"] == "mlx"` without filtering `mtp.*` keys, and `OrvletSkippedWeights` inserts shape-only placeholders (which still fail strict `Module.update(verify: [.all])` with `.unhandledKeys(keys: ["mtp"])`).
  - Therefore, when a `qwen3_5` / `qwen3_5_moe` VLM checkpoint isolates its embedded `mtp.*` tensors in dedicated shard(s) indexed in `model.safetensors.index.json` (like LayerFit's `model-mtp.safetensors`), `EngineVisionLoader.VLMStagingExcludingEmbeddedMTP` creates a temporary zero-copy symlink directory with a filtered `model.safetensors.index.json` omitting all `mtp.*` entries; `EngineVisionLoader.load(..., loader: .vision)` runs `VLMModelFactory.shared._load` on that staged directory (restoring `context.configuration` to the original `model.directory` and removing the temp directory in `defer`). This keeps `.vision` residency (BF16 `vision_tower` + mixed 3/4/5/6-bit `language_model` trunk) at full-precision KV cache without opening or mapping `model-mtp.safetensors`. Checkpoints whose `mtp.*` tensors are co-mingled in a shared trunk shard honestly fall back to `.language` (where `MLXLLM.Qwen35.sanitize` drops `mtp.*`), and `textOnly: true`, quantized KV, or load-time weight quantization still select `.language` and skip `vision_tower.*`.
  - `EngineVisionLoader.inspectLayerFitMixedPrecisionLayout(directory:)` validates `config.json`, `model.safetensors.index.json`, and shard headers on CPU (zero tensor bytes mapped), confirming unquantized BF16 `vision_tower.*` (zero `.scales`), mixed-precision `language_model.*` trunk, and 8-bit embedded `mtp.*`.
- **Unfused `qwen3_5` dense MLP per-projection admission (`NativeDenseMLPFormatPreflightRow2291.swift`)**:
  - Non-draft `qwen3_5` / `qwen3_5_text` dense MLP layers run unfused `downProj(silu(gateProj(x)) * upProj(x))` with independent `QuantizedLinear` modules; when `gate_proj` and `up_proj` share `mode == "affine"` and `group_size` with valid MLX affine widths (`{2,3,4,5,6,8}`), non-shared dense layers are admitted so LayerFit recipes (which assign 3-bit and 4-bit across `gate_proj`/`up_proj` on layers 1, 4, 13, 14, 15, 17) do not suffer uniform-quantization false refusal. Draft packages, `shared_expert` projections, non-`qwen3_5` models, and mode/group-size mismatches remain strictly refused.
- **Mixed edit+terminal RLVR efficiency-reward contract (`Qwen38ServingGuards.evaluateMixedEditTerminalRLVRContract`)**:
  - Codifies the Think-Pi RLVR empirical lesson: thinking-enabled RL cut median turns `70 -> 47` (`-33%`) and output tokens `54K -> 33K` (`-39%`) on SWE-bench Pro hard 51 (`74.5% -> 76.5%`), while Terminal-Bench 2.1 dipped `60.9% -> 57.5%` (`-3.4 pt`) from Pi edit-loop overfitting.
  - Pure-CPU admission guard requires: (a) non-empty mixed trajectory budget combining structured edit-tool trajectories (`editShare >= 0.25`) AND raw-shell/terminal trajectories (`rawShellShare >= 0.25`); (b) efficiency-reward weight strictly bounded (`0 <= efficiencyRewardWeight <= 0.25`) and gated on verified task pass (never rewarding fast failures); and (c) unseen Terminal-Bench / raw-shell holdout non-regression (`baselineTerminalPassRate - candidateTerminalPassRate <= 0.5` percentage points) alongside solve-rate non-regression.

## Verification

- **Pure-CPU static and unit verification**:
  - `pnpm run spec:lint`
  - `pnpm typecheck` and `pnpm --filter @orvlet/cli run typecheck`
  - `pnpm run lint` (`oxlint`, zero warnings/errors, `max-lines: 400`)
  - `pnpm run architecture:check`
  - `node scripts/check-english-source.mjs`
  - `node scripts/licenses.mjs check`
  - Swift CPU compilation check for `OrvletEngine` (`swift build --product orvlet-engine`, `swift build --product OrvletInferenceFFI`, and compiling `QwenExecutionHardeningTests.o` without launching Metal/GPU runtime tests)
  - Targeted CPU Node/TS test suites covering all Wave 1 + Wave 2 adapter, core, service, and MCP behaviors.
- **Unrun live hardware verification (tracked separately)**:
  - Live Apple Silicon MLX/GGUF/Kapitsa/vLLM/Ollama Qwen3/Qwen3.5/Qwen3.8/Qwen3-Coder multi-turn tool-calling, Retina VLM screenshot fidelity, and KV-cache hit-rate verification on real model weights requires GPU execution and is reported separately from CPU verification.
