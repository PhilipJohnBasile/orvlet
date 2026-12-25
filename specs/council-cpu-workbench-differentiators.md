# Pure-CPU Workbench Differentiators Specification (Rows #3402, #3404, #3406, #3407, #3408, #3411, #3366)

This specification defines the pure-CPU domain modules in `packages/shared/src/workbench/` implementing deterministic workbench state machines, policy engines, diff analyzers, and audit aggregators for parity ledger rows `#3402`, `#3404`, `#3406`, `#3407`, `#3408`, and `#3411`, alongside read-only English-source verification for `#3366`.

## Architecture and Ownership

All five modules live in the `shared` package under `packages/shared/src/workbench/` and remain 100% pure domain logic:

- **Zero runtime side effects:** No filesystem I/O, no synchronous I/O, no network sockets, no Metal/MLX/GPU calls, no Electron/Chromium launches, and no hidden retries or telemetry.
- **Explicit single state owners:** Each stateful domain capability exposes an immutable snapshot type and pure transition functions. Callers (host services or UI stores) own persistence and dispatch commands through these transitions without keeping a second divergent truth.
- **No secret logging:** Environment allowlisting and offline diff review redact or omit secret values; only variable names or masked indicators are emitted.
- **English-only surface:** Every error reason, diagnostic message, and report summary is written in English.

## Module Contracts

### 1. Composer Reclaim, Web-Fetch Scoping, Resilient Automations, and T3 Code Ergonomics (`packages/shared/src/workbench/composer-reclaim-and-scoping.ts`, Rows #3402 & #3404)

- **Esc-to-reclaim composer undo (#3402):**
  - Tracks `draft` (`text` and `attachments`) and the active/queued `pending` turn submission.
  - Pressing `Escape` reclaims the pending turn back into `draft` (restoring exact text and image/file attachments) only when no assistant tokens or tool calls have arrived and the composer has no unsaved edits.
  - Unsaved composer edits are never overwritten silently; assistant activity locks reclaim so `Escape` only stops generation without mutating the draft.
  - Stashing an edited queued message (#3404) updates the draft and records the superseded queued turn ID in `cancelledQueueTurnIds` so stale queued sends are cancelled.
- **Per-site `"Always Allow"` web-fetch scoping (#3402):**
  - Normalizes URLs to canonical `protocol + host + non-default port` origins (`http:` / `https:` only).
  - Rejects wildcards (`*`, `*.domain`), malformed URLs, embedded credentials, and non-HTTP schemes.
  - Grants never match sibling subdomains or alternate schemes; revoking an origin removes only that origin and appends an audit record.
- **Resilient scheduled automations and auto-unarchive (#3402):**
  - Recording a run failure isolates the failing schedule ID so healthy siblings remain runnable on schedule.
  - Transient errors and hard-killed command timeouts keep the schedule enabled with bounded exponential backoff and append a capped dead-letter entry (`hardKilled: true` on timeout).
  - Only unrecoverable setup failures (`invalid_session`, `invalid_directory`, `invalid_setup`) pause the offending schedule.
  - Auto-unarchive policy returns `shouldUnarchive: true` on incoming replies, user messages, skill invocations, shell commands, or scheduled triggers, and leaves archived state intact on read-only inspection.
- **T3 Code desktop ergonomics (#3404):**
  - **Structured chat table serializer:** Exports tabular data to clean TSV (embedded tabs/newlines flattened), RFC-4180 CSV (exact quote escaping and CRLF lines), and column-aligned Markdown tables (`|` escaped).
  - **Plain-text composer mode:** Disables automatic Markdown delimiter wrapping around selections and disables auto-list continuation on newline, normalizing CRLF to LF.
  - **Persistent PR diff file-expansion store:** Keys expansion state by canonical `repo#prNumber:normalizedPath`, survives diff refreshes for retained files, and serializes/deserializes deterministically.
  - **Login-shell CLI config forwarding allowlist:** Forwards safe CLI config directory and locale/terminal variables (`GH_CONFIG_DIR`, `GLAB_CONFIG_DIR`, `AZURE_CONFIG_DIR`, `XDG_*`, etc.) while stripping secret-bearing environment variables (`*_TOKEN`, `*_SECRET`, `*_API_KEY`, etc.) and reporting only stripped variable names.
  - **NetBird mesh VPN peer-address validator:** Validates NetBird CGNAT (`100.64.0.0/10`), IPv6 ULA (`fd00::/8`), and `.netbird.cloud`/`.netbird.selfhosted` FQDNs, rejects loopback/unspecified/link-local/multicast/malformed inputs, validates optional port/CIDR routes, and ranks pairing candidates alongside Tailscale/LAN hints.

### 2. Battery, Thermal, and Overnight Power-Budget Governor (`packages/shared/src/workbench/power-budget-governor.ts`, Row #3406)

- Pure policy engine mapping `(powerSource, batteryPercent, lowPowerMode, thermalState, profile, localHour, overnightApproved, previousState)` to a deterministic `PowerBudgetDecision`.
- **AC-vs-battery auto-downshift:** Scales down `maxConcurrency`, `maxContextTokens`, `speculativeDecodeEnabled`, `quietFanPowerCapWatts`, and `recommendedModelTier` on battery, Low Power Mode, `quiet` profile, or elevated thermal states (`fair`, `serious`).
- **Battery-floor pause/resume with hysteresis:** On battery, pauses at `batteryPercent <= pauseAtOrBelowPercent` (default `20%`) and remains paused until `batteryPercent >= resumeAtOrAbovePercent` (default `28%`) or immediate AC restoration.
- **Thermal-critical protection with hysteresis:** Pauses immediately on `critical` thermal state and resumes only when thermal state recovers to `nominal` or `fair`.
- **Overnight sleep-assertion guard:** Grants `holdSleepAssertion: true` strictly when `profile === "overnight"`, `overnightApproved === true`, the current local hour falls inside the configured overnight window (supporting midnight wrap-around), and neither battery-floor nor thermal-critical pause is active. Emits `checkpointRecommended: true` on pause transitions.

### 3. Visual Prompt-Cache Break Inspector (`packages/shared/src/workbench/prompt-cache-inspector.ts`, Row #3407)

- Compares turn `N-1` and turn `N` prompt token sequences (numeric or string tokens) with optional labeled segments (`system`, `tools`, `history`, `reasoning`, `user`).
- Computes exact `firstDivergenceIndex`, `reusedPrefixTokens`, `wastedReprefillTokens`, `freshlyPrefilledTokens`, `cacheHitRatio`, `previousPrefixRetentionRatio`, `wastedPrefillMs`, `totalPrefillMs`, and `extraKvBytes`.
- Classifies root cause deterministically into `static_hit`, `tools_schema_mutation`, `system_prompt_mutation`, `dropped_reasoning_content`, `timestamp_or_nonce_drift`, `history_compaction`, or `prefix_mismatch`, and aggregates multi-turn timelines.

### 4. Interactive Agent Trajectory Time-Travel and Fork-Diff Replay (`packages/shared/src/workbench/trajectory-time-travel.ts`, Row #3408)

- Maintains an immutable tree/DAG of `TrajectoryTurnCheckpoint` nodes and `TrajectoryBranch` heads.
- Supports branching from any historical `turnId` with explicit `TrajectoryOverrideSpec` (`modelId`, `quantization`, `temperature`, `systemPromptDelta`, `toolPolicy`) without mutating parent turns or sibling branches.
- Provides linear lineage reconstruction, backward/forward checkpoint scrubbing with cumulative file-patch state, and side-by-side fork-diff computation (lowest common ancestor, divergence turn index, tool-call sequence diff, file-patch diff summary, and token/latency/outcome deltas).

### 5. Zero-Egress Verification Badge, Local Cloud-Savings Meter, and Offline Local PR/Staged Review Hook (`packages/shared/src/workbench/zero-egress-and-savings.ts`, Row #3411)

- **Zero-egress badge aggregator:** Evaluates session `NetworkAuditEntry` records (reusing `isLoopbackHost` from `packages/shared/src/offline-mode.ts`). Flips fail-closed to `egress_observed` on any allowed non-loopback event or non-local AI handoff, reports `verified_zero_egress` only when audit logging is active with zero observed external egress, and reports `local_only_unverified` otherwise.
- **Local cloud-savings meter:** Computes exact session and cumulative avoided cloud API spend from local uncached-input, cached-input, and output token counts against static, editable reference rate cards (zero telemetry).
- **Offline diff review planner (`orvlet review --staged` / `--branch <ref>`):** Parses unified git diffs into bounded review hunks purely on CPU, inspects added lines for leaked secrets (masked in reports), merge-conflict markers, debug statements, TODO/FIXME markers, and oversized hunks, and returns deterministic exit codes (`0`, `1`, `2`) and structured reports.

- **Verification Boundary & Live Wiring (`#3402`):**
  - **Esc-to-reclaim live wiring (`#3402`):**
    - `SessionPane` passes `reclaimIfUnstarted: true` on the v4 `stop` command strictly when `source === "escape"` and the composer draft has no text or attachments (`!composerDraftStateRef.current.hasContent`). Clicking Stop or pressing `Escape` with unsaved composer content omits `reclaimIfUnstarted` and only stops generation.
    - Single owner (`apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/commands/handlers/session-flow.ts` + `AgentRuntime`): `stopActiveForegroundExecution` returns the cancelled `turnId`. After stopping and waiting for the cancelled turn to settle (`waitForSessionIdle`), the host resolves the latest real-user turn in the active conversation branch (`resolveUnstartedTurnForReclaim`) and verifies against both `sessionStore` messages and the v4 projection that the stopped turn produced zero non-empty assistant text/reasoning parts and zero tool calls. The projection lookup uses the permanent product turn id, which for a real user turn is the persisted user message id (`getProjectedTurnReclaimState(sessionId, userMessage.info.id)`), with the runtime `turnId` only as a legacy fallback; keying it by the runtime turn id alone returns no rows and would silently drop the recovered attachments and hide streaming assistant activity from the guard. Only then does it invoke `rewindConversationToMessage` for that turn's user message and return `{ type: "stopReclaimed", reclaimedTurnId, inputKind, text, attachments }`. Any assistant output, tool call, mismatching turn, or failure to rewind falls back gracefully to a normal `stop` (`undefined` result).
    - When `SessionPane` receives an accepted `stopReclaimed` result and the composer is still empty, it dispatches a `ComposerRestoreRequest` into `ConversationComposer`, restoring the exact text and session-owned attachments and focusing the editor.
  - **Resilient scheduled automations live wiring (`#3402`):**
    - `isBashAutoBackgroundEligible` refuses auto-backgrounding whenever `context.automationTurn === true`, so timed-out foreground shell commands inside automation runs hard-stop with `timedOut: true` / `status: "timed_out"` failure instead of moving to the background.
    - `dispatchCronRun` (`packages/desktop/src/host/index.ts` + `packages/desktop/src/host/cronRunTask.ts`) throws `CronRunPermanentSetupError` (`invalid_directory`, `invalid_session`, `invalid_setup`) only when the local workspace directory is missing/not a directory, a bound `targetTaskId` does not exist or is deleted, the stored automation no longer exists, or its setup/execution target is unreadable/invalid. `HostMessageTypes.CronRun` maps `CronRunPermanentSetupError` to `failureKind: "permanent"` (pausing only that automation); transient dispatch errors and failed run outcomes keep recurring schedules enabled and firing on schedule.
  - **Send-to-archived auto-unarchive live wiring (`#3402`):**
    - Accepted user sends (`sendText`, `sendGoalCommand`, `sendDesignImplementation`, and `createSession` with `firstInput` in `orvletAgentService.ts`) invoke `onUserMessage`, and `packages/services/src/node.ts` unarchives the target task through the single task-index owner (`orvletTaskService.unarchiveTask`) whenever the indexed task row is currently archived (`archived === true`, `deleted === false`). Read-only task inspection never alters archived state.
- **Verification Boundary & Live Wiring (`#3404`):**
  - **NetBird mesh VPN remote pairing (`#3404`):** `remoteControlInterfaceKindSchema` adds `"netbird"`; `listRemoteControlInterfaces` / `classifyRemoteAddress` (`packages/services/src/remote-control/remoteControlNetwork.ts`) detects NetBird virtual interfaces (`wt0`, `netbird*`, `nb*`) carrying CGNAT IPv4 (`100.64.0.0/10`) or IPv6 ULA (`fd00::/8`, excluding Tailscale's `fd7a:115c:a1e0::/48`) and offers them alongside LAN and Tailscale in `RemoteControlSection.tsx` and `useRemoteControlToggle.ts`, including NetBird addresses in TLS SANs (`remoteControlController.ts`).
  - **Structured chat table multi-cell copy (`#3404`):** `markdownTableSelectionCopy.ts` wired into `markdown-table.tsx`'s `onCopy` intercepts multi-cell (`>= 2` cells) DOM selections inside rendered chat Markdown tables and places clean TSV (`text/plain`), aligned Markdown (`text/markdown`), and minimal HTML (`text/html`) on the clipboard while preserving native copy for single-cell selections.
  - **Plain-text composer mode (`#3404`):** Wired through `PlainTextComposerSetting.tsx`, `MarkdownEditingPlugin.tsx`, and `MarkdownStylingPlugin.tsx`.
  - **Persistent PR diff expansion (`#3404`):** `pullRequestDiffExpansionStore.ts` persists per-PR expanded file sets in `localStorage` keyed by `(workspaceIdentity?.trim() || workspacePath, pullRequestUrl || workspacePath, number)` and is wired into `ReviewDiffFile` in `SubmitPullRequestReviewDialog.tsx`.
  - **Login-shell CLI config forwarding (`#3404`):** `INHERITED_LOGIN_SHELL_ENV_KEY_PATTERNS` in `packages/services/src/runtime-tools/runtimeCommandEnv.ts` forwards non-secret CLI config paths (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`, `COPILOT_HOME`, `GH_CONFIG_DIR`, `GLAB_CONFIG_DIR`, `AZURE_CONFIG_DIR`, `DOCKER_CONFIG`, `AWS_CONFIG_FILE`, `AWS_SHARED_CREDENTIALS_FILE`, `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM`) while strictly excluding secret-bearing keys (`*_API_KEY`, `*_TOKEN`, `*_SECRET`, `*_PASSWORD`) and `NODE_OPTIONS`.
- **Verification Boundary & Live Wiring (`#3411`):**
  - **Zero-egress badge live feed (`#3411`):** `useCouncilEgressFeed` (`packages/ui/src/workbench-council/useCouncilEgressFeed.ts`) polls `systemService.getNetworkAudit` and reads `networkAuditLog` / `offlineMode` settings into `WorkspaceCouncilHeaderSlot`.
  - **Local cloud-savings meter live feed & custom pricing (`#3411`, `#3467`):** `useCouncilCloudSavingsFeed` (`packages/ui/src/workbench-council/useCouncilCloudSavingsFeed.ts`) reads local-only token usage from `usageStatsService.getAppUsageSnapshot({ range: "all" })`, configured loopback provider endpoints from `providerSettingsService.getView()`, and active-session usage from `orvletTaskService.getTaskTokenUsage` (scoped by `workspaceIdentity?.trim() || workspacePath`). It strictly filters out cloud API providers and `apple-private-cloud-compute`, prevents double-counting active-session tokens against cumulative totals, and supplies `LocalTokenUsageSample[]` to `WorkspaceCouncilHeaderSlot` / `ZeroEgressAndSavingsHeader` against static editable reference rate cards (zero telemetry). `ZeroEgressAndSavingsHeader` exposes inline numeric Input/Output USD-per-1M-token custom price inputs (`parseCustomUsdPer1M` / `buildCustomCloudRateCard` / `resolveEffectiveCloudRateCard` in `packages/shared/src/workbench/zero-egress-and-savings.ts`), validating finite non-negative numbers, recalculating session and cumulative totals immediately, and persisting both preset selection and custom rates per canonical workspace key in local browser storage (`cloudSavingsPricingStorage.ts`) across offline reloads.
  - **Offline pre-commit / local PR diff review (`#3411`):** `apps/orvlet-cli/packages/cli/src/review/offline-diff-review.ts` implements `orvlet review --staged --offline` and `--branch <ref> --offline` using `@orvlet/shared/workbench/zero-egress-and-savings`.

## Verification Boundary

- **Executed (pure CPU):** Unit and behavioral tests in `packages/shared/test/council-seat4-workbench.test.ts`, `apps/orvlet-cli/packages/bootstrap/test/esc-reclaim-and-automation-bash.row3402.test.ts`, `packages/desktop/test/cronRunResilienceAndUnarchive.row3402.test.ts`, `tsc -b packages/shared`, `oxlint`, `node scripts/architecture/architecture-check.mjs check --changed`, `pnpm run spec:lint`, and read-only `node scripts/check-english-source.mjs` audit (`#3366`).
- **Not run in this pure-CPU pass:** Live macOS `IOPMAssertion` acquisition/release, live Electron UI rendering, live NetBird OS interface enumeration, and live local-model GPU inference for `orvlet review`.
