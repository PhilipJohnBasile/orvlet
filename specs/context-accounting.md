# Provider-Reported Context Accounting Specification

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## 1. Overview
The Provider-Reported Context Accounting system eliminates silent 131k context-window overflow crashes. Rather than relying on approximate client-side tokenizer heuristics, it ingests authoritative token usage metadata returned directly from model provider responses (OpenAI, Anthropic, MLX, llama.cpp, Ollama).

## 2. Requirements
1. **Authoritative Metric Ingestion**:
   - Ingest `prompt_tokens`, `completion_tokens`, and `total_tokens` directly from API responses.
   - Maintain historical running ledger per conversation session.
2. **Headroom & State Classification**:
   - Compute `headroomTokens = maxContextWindow - totalTokens`.
   - Classify context state:
     - `safe`: < 80% utilization
     - `warning`: 80% to 94% utilization
     - `critical`: >= 95% utilization
     - `overflow`: >= 100% utilization
   - Flag `shouldTriggerCompaction = true` when reaching critical threshold.
3. **Telemetry & Visuals**:
   - Expose inspection data and gauge components for prompt toolbars and session inspector panels.

## 3. Unified Context Composition Classifier and Side-Effect-Free Draft Preview (row 3324)

`apps/orvlet-cli/packages/core/src/runtime/context-composition/classifier.ts` and
`apps/orvlet-cli/packages/core/src/runtime/methods/context-usage.ts` provide a single pure classification path
for both live model-request breakdowns and pre-send draft previews:

- **Single classification source:** `classifyContextComposition` classifies every component of a model request
  into fine-grained categories: `system_prompt`, `meta_user_context`, `instructions`, `memory`, `skills`,
  `tool_prompt`, `system_tool_schemas`, `mcp_tool_schemas`, `app_tool_schemas`, `deferred_tool_schemas`,
  `reminders`, `compact_summary`, `media`, and `messages`. `projectContextCompositionToUsageSources` projects those fine
  categories deterministically onto the existing coarse `ContextUsageCategory` sources without changing wire
  enums (`media` and `compact_summary` project onto `messages`).
- **First-class multimodal `media` accounting (Wave 4A-2):** `image`, `video`, and binary/PDF `file`
  content blocks inside messages are separated from textual conversation `messages` into the `media`
  category with bounded tile/size-aware token estimates and wire-safe labels (never exposing raw data URLs
  or base64 bodies).
- **Accurate reminder accounting:** `<system-reminder>` user messages and mid-conversation system (MCS)
  `role: "system"` reminder messages are counted in `reminders` (or `meta_user_context` / `skills` /
  `instructions` for `context_prefix`, `skills_listing`, and `nested_agents_md` sources respectively) rather
  than silently dropped. Multi-origin merged messages apportion size proportionally across their origin entries.
- **Tool schema billing:**
  - `deferLoading: true` tools are placed in `deferred_tool_schemas` and billed only at `{ name, description }`
    stub cost instead of full `inputSchema` size, preserving `toolOrigin` (`mcp`, `app`, or `system`) for
    coarse projection.
  - Non-deferred `app__` tools are classified in `app_tool_schemas` separately from built-in
    `system_tool_schemas` and `mcp__` tools (`mcp_tool_schemas`).
  - Wire-sent tool contracts measure `{ name, description, inputSchema }` only.
- **Compact summary separation:** Messages tagged as compaction summaries (`metadata.compactBoundary === true`
  or explicit compaction boundary metadata) are classified under `compact_summary`, separate from ordinary
  conversation `messages`.
- **1M-context wire-safe bounds (Wave 4A-2):** `toContextCompositionCategories` omits zero-token categories,
  sorts items descending by token count, caps each category at `200` items (`CONTEXT_COMPOSITION_MAX_ITEMS`,
  raised from `50`), and truncates item names at `512` characters (`CONTEXT_COMPOSITION_MAX_ITEM_NAME_CHARS`,
  raised from `200`) without exposing raw message bodies or schema text.
- **Pure side-effect-free draft preview with `provider_usage` precedence:** `previewDraftContextComposition`
  operates exclusively on cloned read-only copies of runtime entries, sections, and tool lists. It never calls
  `persistAnnouncements`, never writes to `SessionStore`, and never mutates deferred session persistence.
  Whenever authoritative `provider_usage` is present (explicit `providerUsage` input or the latest committed
  assistant entry's persisted `tokens` plus incremental estimation for trailing entries), `provider_usage`
  takes precedence over local heuristics (`tokenMethod: "provider_usage"`, driving `usedTokens`, `headroom`,
  and `freeTokens`); otherwise it falls back to `tokenMethod: "estimated"`.

## 4. 1M Near-Window Safety Margin and Zero-Output Context-Exceeded Conversion (Wave 4A-2)

- **Near-window safety margin and reasoning-budget headroom (`model-token-limits.ts`):** For non-small
  context windows (`> 16,384` tokens), when estimated utilization exceeds `88%` (`> 0.88`),
  `resolveModelStepMaxOutputTokens` and `resolveContextWindowBudgetDiagnostics` apply a conservative
  dynamic safety margin (`4%` of `contextWindow`, capped at `40,000` tokens, or `1.5%` when anchored on
  `provider_usage`) instead of a flat `1,000`-token margin so `ceil(chars/3)` underestimation on dense
  code or CJK does not overflow 1M-token windows. When `estimatedCurrentUsage < contextWindow` and the
  margin leaves no surplus, output tokens clamp smoothly to a conservative positive floor rather than
  jumping back to the full baseline. Optional `reasoningBudgetHeadroomTokens` exposes a safe recommended
  reasoning cap inside `maxOutputTokens` that preserves an explicit answer reserve. Small windows
  (`<= 16,384`) keep their existing `8%` margin and `4%` smooth floor.
- **Zero-output context-exceeded conversion, `"sensitive"` exclusion, and admission release
  (`runner-diagnostics.ts`, `stream-consume.ts`, `stream-completion.ts`, `generate-attempts.ts`,
  `empty-completion-retry.ts`):**
  - Explicit context-window finish reasons (`context_exceeded`, `context_length_exceeded`,
    `context_window_exceeded`, `model_context_exceeded`, `model_context_window_exceeded`,
    `prompt_too_long`) with zero assistant content and zero tool calls are converted via
    `createEmptyContextExceededError` into `AiSdkModelAdapterError(ModelErrorCode.ModelContextExceeded)`
    (preserving reported `usage` and raw finish metadata) before yielding `finish` or retrying as empty
    completion, so Core triggers Reactive Compact immediately instead of wasting `Continue` turns.
  - `recordStreamChunkDiagnostic` tracks `hasReasoningContent` across `reasoning-*` `providerMetadata`
    (so empty-text signed reasoning blocks are never discarded as zero-output overflows) and records
    `rawFinishReason` from `finish` chunks and `providerMetadata`.
  - `isZeroOutputModelCompletion` excludes context-limit reasons, `refusal`, `content-filter` /
    `content_filter`, and GLM's `"sensitive"` moderation finish reason (checked on both `finishReason`
    and `rawFinishReason`) from generic empty-completion retries.
  - `scheduleEmptyCompletionRetry` combines local backoff with `retryDelayWithAdmissionCooldown` (honoring
    `readAdmissionRetryCooldownMs` and shared process cooldowns) and releases `admission?.release()`
    before sleeping so parallel agents and subagents never starve on occupied admission slots.

### Verification

- `apps/orvlet-cli/packages/core/test/lifecycleStallAndContextComposition.row3324.test.ts`: covers `<system-reminder>`
  and MCS reminder counting, `deferLoading` stub billing vs. full schema, `app__` tool separation,
  `compact_summary` separation, coarse projection parity, 200-item/512-char bounds, headroom classification, and
  strict zero-mutation guarantees in `previewDraftContextComposition`.
- `apps/orvlet-cli/packages/core/test/contextAndReasoningLanding.wave4.test.ts`: covers 1M-context 200-item /
  512-char bounds, first-class `media` classification, `provider_usage` precedence over heuristics, and 1M
  near-window >88% safety margin + reasoning-budget headroom clamping.
- `apps/orvlet-cli/packages/adapters/test/marathonThinkingAndLoopGuard.wave4.test.ts`: covers
  `createEmptyContextExceededError`, `hasReasoningContent` `providerMetadata` preservation, `"sensitive"`
  exclusion, and admission ticket release before empty-completion backoff sleep.
- Existing regression check: `apps/orvlet-cli/packages/core/test/context-report.test.ts`.
