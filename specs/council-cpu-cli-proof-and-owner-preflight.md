# Pure-CPU CLI and Proof Integrity

## Goal

Define the contracts, invariants, single owners, and pure-CPU verification scope for:

1. Context-aware `--profile fast` vs. `strict` engine profile routing and provenance receipts (`#3396`).
2. Claude Code v2.1.332 MCP `server:skill` slash-menu resolution, fail-closed `PreSkillShellCommand` hook dispatch, bounded 20 s named-pipe/FIFO read timeout, and session save/resume notices (`#3400`).
3. Pi v1.7.0/v1.6.1 `OSC 7577` program-resume codec and `OSC7577_TOKEN` child-env scrubbing, codemode `models.classify()` normalization, 4-way transcript notice preferences/classification, and semantic `blockedKind` dialog descriptors (`#3401`).
4. `orvlet bench repo` personal-repo golden-task manifest, isolated runner contract, and multi-model shootout scoreboard (`#3409`).
5. Proof-integrity paired-bootstrap CI + exact McNemar recomputation and per-component receipt validation (`#3362`).

## Ownership & Layer Boundaries

- All TypeScript policy, codec, schema, validation, and harness logic lives in pure modules under `packages/shared/src/cli-and-ops/`:
  - `engine-profile-router.ts`: single pure owner for context-aware profile selection (`fast` vs. `strict`), silent-drift refusal, and HMAC/SHA-256 provenance receipt verification.
  - `mcp-skill-and-hooks.ts`: single owner for `server:skill` parsing/collision detection, fail-closed `PreSkillShellCommand` hook execution, bounded `readFileOrFifoWithTimeout` (`20_000 ms` default, async non-blocking I/O only), and session persistence notices.
  - `terminal-osc7577-and-notices.ts`: single pure owner for `OSC 7577` parse/serialize and `OSC7577_TOKEN` scrubbing, `models.classify()` request/response normalization, 4-way notice classification + legacy preference migration, and `blockedKind` dialog metadata.
  - `packages/services/src/terminal/osc7577StreamInterceptor.ts` + `packages/services/src/terminal/ptyOutputCoalescer.ts`: chunk-boundary-safe `OSC 7577` PTY stream interceptor wired via optional `onOsc7577Resume` into `createPtyOutputCoalescer`, stripping `OSC 7577` control sequences (including rejected secret-bearing payloads) from visible terminal scrollback while bounding unclosed sequences to 4,096 chars; `packages/services/src/terminal/terminalHost/terminalHostServer.ts` scrubs `OSC7577_TOKEN` from child PTY spawn environments via `scrubOsc7577TokenEnv`. The persistent terminal host (`terminalHostServer.ts`) activates the interceptor on every PTY session (row 3401 live qualification): accepted sequences are removed from scrollback and viewer output, the latest coordinates are kept in memory on the session, and `{ t: "osc7577Resume", id, payload }` is forwarded over the terminal host protocol to attached clients and observers; rejected or oversized sequences are removed too and only their reason code is logged, never the payload.
  - Local PTYs in `packages/services/src/terminal/terminalService.ts` scrub `OSC7577_TOKEN` via `scrubOsc7577TokenEnv` before spawn, run `createOsc7577StreamInterceptor` on PTY output before delivering chunks to scrollback/viewers, emit validated `Osc7577ResumePayload` updates via `ITerminalService.onDynamicOsc7577Resume(id)` and `getLatestOsc7577Resume({ id })`, and notify the Local Host bridge (`packages/desktop/src/host/terminalOsc7577Bridge.ts`, wired into `packages/desktop/src/host/index.ts`). The bridge re-validates every payload through `serializeOsc7577Resume` / `parseOsc7577Resume`, never interpolates shell commands or logs secrets, and retains bounded per-terminal/workspace resume handoff coordinates.
  - Desktop renderer terminals (`packages/ui/src/terminal/terminalOsc7577Resume.ts`, `TerminalOsc7577ResumeBanner.tsx`, `TerminalSession.tsx`) register an xterm `OSC 7577` parser handler (`parser.registerOscHandler(OSC7577_CODE, ...)`, always returning `true` so raw frames or smuggled secrets never paint to the buffer), subscribe to `ITerminalService.onDynamicOsc7577Resume?.(id)`, and render an accessible resume-handoff status banner using `DESIGN.md` semantic tokens and `text-ui-*` typography that opens the target session cleanly via structured handoff coordinates (`requestOpenTaskForApproval`) with zero shell command execution.
  - `repo-bench-harness.ts`: single pure owner for `RepoBenchManifest` validation, injected-executor isolated shootout orchestration (no direct `git` spawning; conforms to `specs/git-hardening.md`), and deterministic JSON/Markdown comparison reports.
  - `proof-integrity-validator.ts`: single pure owner for seeded paired-bootstrap CI recomputation (reusing `seededRandom`), exact two-sided McNemar p-value checks, stale/tampered CI rejection, and per-component `loader`/`format`/`codePath`/`sha256` validation.
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeWisp21Eagle3Drafter.swift`: adds `LoRAModel` conformance to `NativeWisp21Qwen2TargetModel` (which already provides `var loraLayers: [Module] { model.layers }`).

### CLI repository episodes and skill dispatch

A repository harness configures its agent runtime through `configureRepositoryToolEpisode` before starting a user turn. Each such turn owns one fresh guard in `apps/orvlet-cli/packages/core/src/tool/repository-episode.ts`. The model request freezes the permitted Token-0 definitions. Streaming, scheduled and nested calls on the same executor spend the same dispatch caps. The existing offered-tool, hook and approval checks still apply. A repeated pytest call consumes no execution. The registered pytest handler reports the number run, number failed, and process exit code. An applied edit invalidates that evidence. Eight model steps with refusals and no edit terminate the episode. After a committed edit, three consecutive duplicate-only steps also terminate it. A parallel burst counts once toward the step limit.

`tool/handlers/edit-files-batch.ts` stages exact replacements through the shared guard, checks syntax before writing, and commits through the workspace file-system port. Symbolic aliases and snapshots that cannot reproduce the original bytes are refused. A failed write restores completed writes in reverse order using revision checks. Independent filesystem readers can observe intermediate writes. If recovery encounters an intervening write or I/O failure, the tool identifies the affected path. The small-batch target is below 2 ms of process CPU for the complete warmed two-file handler. Verification records both process CPU and elapsed time.

`skills/mcp-skill-runtime.ts` exposes collision-checked slash resolution and a command callback reachable only after all registered pre-skill hooks allow it. Shell-expansion owners supply their approved command callback to that bridge. The Skill tool's dependency sidecar uses the shared bounded file/FIFO reader with a 20-second ceiling and propagates cancellation.

### Desktop `/` slash menu for external MCP `/server:skill` entries (#3400)

- **Browser-safe shared resolver (`packages/shared/src/cli-and-ops/mcp-skill-slash-menu.ts`, exported as `@orvlet/shared/cli-and-ops/mcp-skill-slash-menu`)**: holds `parseMcpSkillIdentifier` and `resolveSlashMenuSkills` with zero Node builtins, re-exported unchanged from `@orvlet/shared/cli-and-ops/mcp-skill-and-hooks` so Node and browser/renderer bundles share one canonical identifier parser and collision-quarantining resolver.
- **Catalog & Local Host propagation**:
  - `orvletSkillReferenceCatalogEntrySchema` (`packages/shared/src/orvlet-protocol/index.ts`) carries additive optional `qualifiedName` and `mcpServer` metadata. `AgentRuntime.getSkillCatalog` (`apps/orvlet-cli/packages/core/src/runtime/methods/context.ts`) merges connected `io.modelcontextprotocol/skills` (SEP-2640) servers via `mcpPort.listSkills` without blocking or failing local skills, and `apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/skill-reference-catalog.ts` forwards `qualifiedName` and `mcpServer` to the composer catalog.
  - `ICouncilChannelService` (`packages/services/src/council-runtime/councilChannelContract.ts` and `councilChannelHostService.ts`) exposes optional `getSlashMenu(scope)` delegating to `CouncilRuntimeHub.mcpSkillAndProfile.getSlashMenu(scope)` for workspace-scoped MCP skills registered in the Local Host.
- **Desktop composer `/` panel wiring (`packages/ui/src/hooks/useSkills.ts`, `packages/ui/src/SlashCommandPlugin.tsx`, `packages/ui/src/slashCommandHelpers.ts`, `packages/ui/src/slashCommandPanelSections.tsx`, `packages/ui/src/lib/slashApplyMentionPayload.ts`, `packages/ui/src/lib/skillSourceFilter.ts`, `packages/ui/src/prompt-editor/skillChain.ts`, `packages/ui/src/mentions/mentionMarkdown.ts`)**:
  - `buildSlashMenuSkillCatalog` / `buildSkillSuggestions` passes local skills and external MCP `server:skill` descriptors through `resolveSlashMenuSkills`. Invalid or colliding `server:skill` entries are quarantined and never offered.
  - External MCP entries render in the `/` panel with their canonical `/server:skill` token (distinct from `$skill`) and server label, and selecting one inserts a `/server:skill` invocation mention preserving the leading `/` expected by `loadRuntimeSkill`, subject to the existing six-skill-per-message and duplicate guards.
  - `PreSkillShellCommand` fail-closed hook dispatch and the 20 s bounded FIFO read timeout remain unchanged.

### 4-way transcript notice settings persistence (#3401)

The four independent notice toggles are persisted as `transcriptNoticePreferences` in app settings
(`packages/shared/src/transcript-notice-preferences.ts`, exported as
`@orvlet/shared/transcript-notice-preferences`):

- Keys: `cacheMisses`, `cacheWarming`, `compactionCosts`, `reasoningDrops` — each an independent
  boolean; all default to `true` when absent.
- Reads are field by field and never fail: a missing or non-boolean field takes its default and
  never invalidates the other fields or other settings. Legacy combined toggles migrate through
  `migrateNoticePreferences`: `showCacheNotices` seeds `cacheMisses` and `cacheWarming`,
  `showTranscriptNotices` seeds `compactionCosts` and `reasoningDrops`, and an explicit four-way
  value always wins over a legacy toggle.
- Writes (`appSettingsPatchSchema`) require the complete four-boolean object; partial or
  non-boolean patches are rejected.
- The Settings → General group next to Notifications edits exactly these four switches and writes
  the complete object on each change. No other surface reads or writes this key.

### `blockedKind` dialog descriptors (#3401)

Interactive extension dialogs carry a semantic `blockedKind` so terminal and desktop status
indicators can distinguish why a run is blocked. The canonical kinds, owned by
`terminal-osc7577-and-notices.ts`, are `approval`, `credential`, `sandbox`, `network`,
`policy`, `owner_prerequisite`, and `question` (an interactive question awaiting a user
answer, distinct from an approval request):

- Pi-style aliases normalize on input through `normalizeBlockedKind` (and through
  `blockedDialogDescriptorSchema` / `createBlockedDialogDescriptor`): `permission` →
  `approval` and `login` → `credential`. Canonical kinds pass through unchanged.
- Unknown or non-string kinds fail closed: normalization throws and schema parsing rejects
  the descriptor. No dialog is emitted with an unrecognized kind.
- `emitBlockedDialog` validates through `createBlockedDialogDescriptor`, so stored and
  broadcast `WorkspaceBlockedDialogEvent`s always carry a canonical kind.
- Desktop v4 interaction snapshots (`permissionRequestPayloadSchema` and
  `userInputRequestPayloadSchema` in `packages/shared/src/orvlet-protocol-v4/snapshot.ts`,
  `OrvletPermissionRequest` / `OrvletElicitationRequest` / `OrvletTaskPendingInteraction` in
  `packages/shared/src/orvlet-task-types-core.ts`, and `pendingInteractionAdapter.ts`) accept and
  propagate optional canonical `blockedKind` metadata (normalizing Pi-style aliases on parse).
- Desktop blocking dialogs (`packages/ui/src/lib/blockedKindStatus.ts`,
  `packages/ui/src/BlockedKindStatusBadge.tsx`, `PermissionDialog.tsx`, `ElicitationDialog.tsx`,
  `V4UserInputDialog.tsx`, `components/ai-elements/confirmation.tsx`, and
  `TaskInteractionBadge.tsx`) resolve explicit `blockedKind` through `normalizeBlockedKind`
  (falling back deterministically to the dialog's semantic kind when omitted or invalid—e.g.
  `question` for interactive questions, `credential` for sensitive password/login prompts,
  `network` for network approvals, `sandbox` for sandbox/outside-project approvals, `policy` for
  policy/hook approvals, and `approval` for tool/plan approvals) and render an accessible
  `role="status"` indicator (`data-blocked-kind`) styled with `DESIGN.md` semantic blocking tokens
  (`bg-interaction-confirmation-surface`, `text-interaction-confirmation-foreground`, `text-ui-xs`).

### `models.classify()` in code mode (#3401)

`models.classify()` is available to a RunCode program only when the session supplies a
classify backend. The program context has no provider access by design, so the backend is a
session-side port (`ModelsClassifyPort` in `tool/context-support-types.ts`) plumbed through
`ToolExecutionContext`, `ToolExecutorOptions`/`ToolExecutorDeps`, and `RunProgramOptions`.
The single production construction site, `createPolicyToolExecutor`, injects the runtime
backend; executors built without one fail closed.

- The `models` namespace is defined once at program bootstrap (like `host`). It survives
  kernel cells, which replace only `tools`. `await models.classify(request)` sends a
  `kind: "classify"` stdio message and resolves to a JSON string of the normalized response.
- The program-runner bridge validates the request with the shared
  `modelsClassifyRequestSchema` before any backend call, refuses `multiLabel: true` before
  any backend call (a single decision cannot produce multi-label scores), calls the backend,
  and normalizes the raw response through the shared
  `validateAndNormalizeClassifyResult`. With no backend supplied, the call rejects with a
  `ToolError` and the backend is never invoked.
- The production backend (`createRuntimeModelsClassifyBackend`) makes one runtime `decide`
  request without tools, with the request labels as the enum options and the text as
  context. It reports honest single-label scores: the chosen label scores `1`, every other
  label scores `0`. `model` comes from the actual decision, never from the request;
  `responseId` is minted for the response (a decision carries none). A `model` of the form
  `providerId/modelId` selects that model; any other value
  leaves the session model in charge. A failed decision rejects the classify call.

## Failure & Security Semantics

- **Fail closed by default**:
  - Strict-locked workloads (`verification`, `benchmark_certification`, `sealed_eval`, `financial_deterministic`, `tool_contract_test`, `regression_comparison`, `parity_receipt`) refuse `fast` unless `allowStrictOverride === true` and a non-empty `overrideBy` identity is provided.
  - `PreSkillShellCommand` denies execution if any hook denies, throws, times out, or returns a malformed verdict.
  - Reading an unwritten FIFO fails with `FifoReadTimeoutError` at `timeoutMs` (`20_000 ms` default) without blocking the event loop or leaking file handles.
  - `OSC 7577` rejects control characters (`0x00–0x1F`, `0x7F–0x9F`) and never embeds raw `OSC7577_TOKEN` values; child environments scrub `OSC7577_TOKEN`.
  - Proof-integrity validation rejects claimed CIs whose delta, bounds, or McNemar p-value diverge beyond tolerance, and rejects mismatched component `loader`/`format`/`codePath`/`sha256` tuples.

## Verification Scope

- Pure-CPU TypeScript/Node tests (`tsx --test`), `tsc -b packages/shared`, `oxlint`, `architecture:check --changed` and `spec:lint`.
- Not run in this pure-CPU cycle: `swift test` / `swift run`, Metal/MLX/CoreML/MPS inference or training, and live Electron/Chromium launches.
