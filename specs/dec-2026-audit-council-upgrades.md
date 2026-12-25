# December 2026 Audit Council Upgrades (Security, Protocols, Tensor Delta & Engine Pin Queue)

## Purpose

Track and implement the verified December 9, 2026 5-Seat Audit Council findings across Orvlet's
security boundaries, reasoning/context hygiene, MCP/ACP protocols, local model storage/transfer
efficiency, comparator inventory freshness, and native engine pin updates. All local
implementation and verification stay CPU-only.

## Track 2A: Pure-CPU Security, Reliability & Reasoning Hygiene

1. **Unattended Turn Capability Attenuation (`packages/shared/src/dec2026-audit-hardening.ts`, `apps/orvlet-cli/packages/core/src/tool/executor/unattended-capability-guard.ts`, `apps/orvlet-cli/packages/core/src/tool/executor/permission-flow.ts`):**
   - Every turn carries an explicit origin (`human-interactive`, `routine-cron`, `remote-bridge`,
     `subagent`), derived at tool-permission admission from live execution context (`automationTurn`
     → `routine-cron`, `runtimeScope === "subagent"` → `subagent`, `turnOrigin === "remote-bridge"`
     → `remote-bridge`, and `permissionBroker.unattended` → `routine-cron` fallback).
   - Unattended origins (`routine-cron`, `remote-bridge`, `subagent`) structurally deny pushes to
     protected branches (`main`, `master`, `release/*`), merges, git tag/release creation, and
     unsandboxed allow-all/YOLO execution regardless of shell syntax or whether the session's
     permission broker is interactive.
   - **YOLO latch.** An unattended turn keeps the permission mode it started with. Once a
     routine-cron, remote-bridge or subagent turn (model or external-agent) has applied its own
     submission (the mode the user stored for the schedule, or the mode a subagent inherited within
     its parent's ceiling), nothing
     can raise the task to Full access (`yolo` or `turbo`) until that turn ends:
     - a mode command (`setExecutionState`, `set_mode`) and the Full access grant are refused with a
       `PermissionDenied` error that names the origin;
     - a steer or guide submitted during the turn keeps its text and other choices, but its raise to
       Full access is dropped and logged;
     - a live configuration update that would raise the mode leaves it unchanged and logs a warning;
     - a tool call that would switch another task to Full access (`app_set_task_config` with mode
       `yolo` or `turbo`) is refused by the executor before approval or execution, under the same
       rule id as the shipping-command lock (`unattended_turn.capability_lock`).
     Lowering the mode, entering or leaving Plan mode within the current mode, and every change in an
     interactive turn are unchanged. The command-sandbox auto-approve policy only runs commands inside
     the OS sandbox and is a user setting the agent cannot change (`specs/app-control-tools.md`), so
     it is not part of this latch.
   - **No Full access in an unattended turn.** Keeping the mode is not enough: a schedule saved in
     Full access, or a cron, remote-bridge or subagent turn on a task that is already in Full access,
     must not run unsandboxed without approvals. While an unattended turn runs, its tool calls are
     evaluated in Ask before changes (`build`) instead of `yolo` or `turbo`
     (`resolveUnattendedPermissionMode()` in `packages/shared/src/dec2026-audit-hardening.ts`):
     - The runtime's permission mode port and the tool executor's mode read return `build` for the
       active unattended turn (`activeTurn.unattendedOrigin`), and the executor applies the same rule
       to an unattended origin it derives itself (`automationTurn`, `runtimeScope === "subagent"`,
       an explicit `turnOrigin`, an unattended permission broker). An external agent started by an
       unattended turn is given `build` as its permission mode and its permission requests are not
       auto-answered by Full access. Calls that need approval ask the task's approval client as in
       any Ask turn; where nobody can answer (a deny broker) they are refused.
     - A headless command (`orvlet exec`, `orvlet -p`, `orvlet --target`) with an explicit
       `--mode yolo` keeps Full access: the person chose it for that run on its command line
       (`specs/headless-cli.md`). Its broker says so (`fullAccessChosen`); the push, merge and tag
       lock still applies to the run, and a run without the flag stays in Ask before changes.
     - Nothing is rewritten: the stored schedule keeps `yolo`, the task keeps its mode, and the next
       interactive turn runs in Full access again. Only the unattended turn's evaluation changes.
     - The run says so plainly. When the stored mode is Full access, the turn records a durable
       `unattended_full_access_attenuated` event (origin and stored mode) that the transcript shows as
       a notice row: "Full access does not run unattended. This <scheduled run / remote message /
       subagent> used Ask before changes; the saved mode is unchanged." The runtime also logs a warning.
       The notice is kept with the task as a session entry (`runtime/unattended_full_access_notice`)
       and read back when the task is opened again, so the run's record still shows it after a restart.
     - The Automations editor stops offering Full access for schedules: a new schedule cannot pick
       it. A schedule already saved in Full access keeps showing (and saving) that value, and the
       editor shows a warning under the Mode menu: "Full access does not run unattended. Runs of this
       schedule use Ask before changes; each run's task shows a notice. The saved mode is kept."
     - The OS-sandboxed auto-approve policy is unchanged (see above).
   - **Turns the runtime starts itself.** A background command or subagent finishing (the wake-up
     turn, also when its stored notification is replayed after a restart), a subagent's message to
     its parent, and goal continuation start turns that nobody submitted. Each carries the origin
     stamp (origin and automation ID) of the turn it comes from: a wake-up the stamp of the turn
     that started the task (the runtime records each turn's stamp by turn ID; the background
     notification keeps the stamp in its stored `backgroundNotification` input so a replay after a
     restart keeps it), a goal continuation the stamp of the turn or wake-up it follows. A turn
     started this way from a scheduled run, a remote message or a subagent is that kind of turn
     again: Ask before changes instead of Full access, the push/merge/tag lock, and for a schedule
     the automation's tool limits. A runtime-started turn with no stamp (an older stored
     notification, a worker completion, a turn whose record is gone) fails closed to the
     `automatic` origin ("automatic turn"): unattended, with the same lock and Ask before changes.
   - **A wake-up from a person's own interactive turn stays interactive.** The row asks that
     unattended entry points (schedules, remote bridges, subagents) not run with Full access; a
     person who put their own task in Full access and started a background command chose that mode
     for the work it continues. So the wake-up, subagent message or goal continuation that follows
     a person's interactive turn keeps that turn's mode, as it did before. Effect on a person who
     is watching: nothing changes; Full access continues without prompts. Effect on a person who
     has left: their own Full access work continues as they set it up. Changing this would need an
     owner ruling.
   - **Subagents and workflow actors keep the origin of the turn that started them.** A subagent
     runs with the push/merge/tag lock in every case (`subagent` origin). Its Full access is kept
     out only when the turn that started it was unattended (or unknown): a subagent of a person's
     attended interactive Full access turn keeps that turn's mode, so interactive Full access is not
     made worse. Nested subagents pass the same root origin on. A dynamic-workflow actor gets the
     origin of what started its run, fixed when the run starts: a run a turn started (the
     `CreateWorkflow` or `AmendWorkflow` tool) has that turn's origin, found by the turn ID of the
     submit trace; a run a command started (`startSavedWorkflow`, `resumeWorkflowRun`,
     `amendWorkflowRunSettings`) has the command's origin, which is the person's own
     (`human-interactive`) unless the command came with `turnOrigin: "remote-bridge"`; a run the
     `ResumeWorkflowRun` tool resumes has the origin of the turn that called it. An actor from a
     scheduled or remote turn has that origin, so it gets the lock and Ask before changes; an actor
     from a person's interactive turn is interactive; an actor whose origin is not known fails
     closed to `automatic`. Actors of a resumed run never get Full access (the explicit choice is
     not kept across a resume), so for them the origin decides only the lock.
   - **Remote entry points.** Every way a message reaches a task from outside this Mac's own window
     marks its turn `remote-bridge` with `turnOrigin: "remote-bridge"` on `sendText` (the Host window
     that relays it sets it; the agent also treats `runPrincipal` as remote). The origin is carried in
     the submission intent, so a remote message that is queued keeps it when it starts later, and a
     remote message delivered as guidance into a running turn makes the rest of that turn
     unattended. Audited entry points: messaging channels (`MessagingChannelsHost`), project sharing
     (`ProjectShareHost`), live collaboration guests (`CollabHost`), the MCP bridge
     (`McpBridgeTaskSend`, `McpBridgeOrchestratorRequest`) and remote control from another device
     (`remote-control-policy/ownerAdapter`). Scheduled, webhook, message, comment and Linear triggers
     run as automations (`routine-cron`). A reply typed into this Mac's own notification
     (`NotificationActionHost`), Quick Entry and the composer are interactive.
   - **New tasks from outside.** A task started from a paired phone (`RemoteStartWorkers`, the
     client-side `remoteControlLocalHost`), a messaging channel (`MessagingChannelsHost`) or the MCP
     bridge (`McpBridgeConversationWorkers`) sends its first message with
     `firstInput.turnOrigin: "remote-bridge"` on `createSession` (also accepted on
     `createSelectionSideSession`), so the first turn is a remote-bridge turn like the follow-ups.
   - **The web connection.** The owner has not ruled whether a person using the web connection
     counts as present. Until then the stricter rule applies, isolated in one block of
     `packages/server/src/webRpcAdmission.ts` (`WEB_CONNECTION_TURN_ORIGIN`): every conversation
     command from a public web connection reaches the agent with `turnOrigin: "remote-bridge"` on
     its command envelope, and the agent applies it to every turn and run the command starts (the
     submission intent of messages, new tasks, side tasks, goals, edits, retries and queued
     messages, the goal continuation of `resumeGoal`, the resumed turn of `resumeInterruptedTurn`
     and `recoverWorkerAssignment`, and the actors of `startSavedWorkflow`, `resumeWorkflowRun` and
     `amendWorkflowRunSettings`): Ask before changes instead of Full access, and the push/merge/tag
     lock. No web command is refused for this reason. A client cannot choose its own profile: the
     server stamps the envelope (overwriting whatever the client sent), and the only value the
     envelope accepts is `remote-bridge`. A verified OrvletMac loopback session
     (`verifyOrvletMacLoopbackSession`, profile `orvlet-mac-loopback`) is the person at their own
     Mac, so its commands are not stamped and its turns stay interactive; every check of that
     verification fails closed to `public-web`. The HTTP server's `/ws` route does not pass a
     session to the admission today, so every `/ws` connection, OrvletMac included, is public web
     until that route verifies sessions.
   - Tests: `apps/orvlet-cli/packages/core/test/unattended-capability-guard.test.ts` and
     `apps/orvlet-cli/packages/core/test/unattended-yolo-latch-executor.row3453.test.ts` (real
     `ToolExecutorImpl` in build and Full access mode: push, tag push, `gh release create` and the
     Full access switch are refused for each unattended origin even under a full-access auto-approve
     policy) and
     `apps/orvlet-cli/packages/core/test/unattended-mode-latch.row3453.test.ts` (mode command, Full
     access grant, guide intent and live config update during an unattended turn),
     `apps/orvlet-cli/packages/core/test/runtime-started-turn-origin.row3453.test.ts` (wake-ups,
     batches, stored wakes, subagent messages and goal continuation),
     `apps/orvlet-cli/packages/bootstrap/test/v4-unattended-wake-origin.row3453.test.ts` and
     `v4-relayed-origin.row3453.test.ts` (real protocol agent),
     `apps/orvlet-cli/packages/bootstrap/test/workflow-actor-origin.row3453.test.ts`,
     `apps/orvlet-cli/packages/bootstrap/test/workflow-run-origin.row3453.test.ts` (real protocol
     agent: actors of a person's run, a web-started saved workflow and a web resume) and
     `packages/server/test/webConnectionTurnOrigin.row3453.test.ts` (public web and verified
     loopback).
2. **Terminal Reply C0 Control-Char Sanitizer & Per-Host OSC 52 SSH Clipboard Consent (`packages/services/src/terminal/terminalReplySecurity.ts`, `packages/services/src/terminal/osc52HostConsentPersistence.ts`, `packages/services/src/terminal/terminalService.ts`, `packages/ui/src/terminal/osc52ClipboardGuard.ts`, `packages/ui/src/terminal/TerminalSession.tsx`):**
   - Terminal reply payloads written back to a PTY (Kitty graphics acknowledgements, drag-and-drop
     responses, window-title reports) strip all unsafe C0/C1 control characters and escape openers
     so hostile file content cannot inject shell commands.
   - Row 3476 applies this rule to payloads before Kitty adds its fixed APC and ST framing.
     Only printable ASCII belongs inside that frame, including any file service error.
     The Local Host normalizes custom titles before storing them or sending a rename.
     The persistent terminal host also filters labels at wire admission. Reattached labels
     from an older host receive the same filter. Labels retain up to 200 UTF-16 units
     without cutting a surrogate pair. An empty name clears the label.
   - Xterm title reporting stays disabled. A terminal does not convert dropped files or
     text into shell input. Keep ordinary keystrokes, explicit paste, terminal control
     sequences and protocol framing intact. Check both PTY backends with a raw reader.
   - Remote SSH OSC 52 clipboard writes require remembered per-host consent (`allow`, `deny`, or
     `prompt`) keyed by canonical host identity, owned by `ITerminalService` (persisted atomically
     under `<dataDir>/terminal/osc52-consent.json`, zero sync I/O) and enforced in
     `TerminalSession.tsx` via a custom `@xterm/addon-clipboard` `IClipboardProvider` with an inline
     per-host consent banner (`Allow once`, `Always allow`, `Deny once`, `Always deny`), 256 KiB
     byte-bound check, and fail-closed remote OSC 52 clipboard read protection. Consent grants
     writes only. The renderer answers every remote SSH clipboard query with an empty payload
     without reading the clipboard or consulting write consent, even for a previously allowed host.
     Existing saved decisions remain valid for writes. Local terminal behavior is unchanged.
3. **AgentData Bounded Query Cancellation & HTTP 200 SSE Overload Classification:**
   - `SqliteAgentDataStore` (`apps/orvlet-cli/packages/adapters/src/storage/agent-data-store.ts`)
     supports `AbortSignal` cancellation before/during store operations and enforces bounded SQLite
     busy/execution limits so stalled or cancelled tool turns cannot wedge the agent DB queue.
     The production path carries the signal: the AgentData tool passes the tool call's signal through
     `bindAgentDataPort()` to every store call, and when that signal aborts during a call it calls
     `interruptAgent(agentKey)` on the store. A locked database is waited for asynchronously (the
     SQLite busy timeout is 0 and the store retries every 25 ms up to the bounded 5 s limit), so a
     cancelled call stops waiting at once instead of blocking the agent's event loop. A write takes
     the write lock (`BEGIN IMMEDIATE`) before it checks limits and writes, and rolls back if the call
     was cancelled, so a cancelled write leaves nothing behind (details in `specs/agent-data.md`).
   - `failure-provider-business-codes.ts` classifies HTTP 200 SSE `server_is_overloaded` as
     `provider_overloaded` and `rate_limit_exceeded` as `rate_limited` (retryable fallback triggers).
     A real turn whose provider answers HTTP 200 and then sends such an error event in the stream is
     retried within the turn's bounded retry policy, the retry is visible as the model network
     status (attempt number, the fixed maximum of 11 attempts, the next retry time and the provider
     server-error reason), the waits between attempts grow, and the turn completes when a later
     attempt succeeds; Stop ends a turn that is still waiting between attempts. Verified end to end by
     `apps/orvlet-cli/packages/bootstrap/test/v4-sse-overload-retry.row3453.test.ts` (real protocol
     agent, loopback OpenAI-compatible server).
4. **Cross-Model Reasoning Hygiene & Strict-Thinking EOS Guard (`packages/shared/src/dec2026-audit-hardening.ts`):**
   - `relocateDemotedReasoning` strips or converts foreign-provider thinking/reasoning blocks when a
     conversation switches models mid-thread (preventing provider `reasoning_extraction` refusals).
     The live provider-request path now applies the same semantics to `ModelInputMessage[]`:
     `relocateForeignReasoningInProviderMessages`
     (`apps/orvlet-cli/packages/core/src/runtime/helpers/foreign-reasoning-relocation.ts`) drops
     `reasoning` blocks from assistant messages whose `providerId` differs (case-insensitively,
     after trimming) from the target provider, prefixing the first text block — or inserting a
     text block when none remains — with
     `[Prior reasoning from <provider> omitted for provider compatibility]`. Same-provider and
     provider-less messages, string content, and non-assistant messages pass through by reference;
     `toolCalls`, `cacheControl`, `signedReasoningReset`, `providerId`, and `modelId` are preserved.
     `buildProviderRequestMessages` applies it via an optional `targetProviderId` after
     `reorderPromptContextForWire` and before cache-control finalization, and
     `buildRuntimeProviderRequestMessages` passes `input.model.providerId`. Without a target
     provider the projection is unchanged. This is request-time relocation only: stored history is
     not rewritten, and the strict-thinking EOS guard remains the Swift-side primitive below.
     Verified by `apps/orvlet-cli/packages/core/test/foreign-reasoning-relocation.row3454.test.ts`
     (unit and projection integration); a live multi-turn provider-switch session is not claimed.
   - `shedContextBeforeCompaction` drops older thinking blocks (Stage 1) and spills oldest
     historical inline user media handles into `[spilled-media:<id> (<mimeType>)]` stubs (Stage 2)
     before falling back to lossy full compaction, reporting exact tokens/blocks shed. Both
     microcompact and pre-auto-compaction now apply this ladder live without silent data loss:
     - **Microcompact Stage 1:** `shedStaleAssistantReasoning`
       (`apps/orvlet-cli/packages/core/src/compact/reasoning-shedding.ts`), run by
       `maybeLocalMicrocompactMessages` (`apps/orvlet-cli/packages/core/src/compact/microcompact.ts`)
       on TokenPressure before clearing tool results, preserving recent turns and never touching
       opaque provider-bound reasoning items in the active turn, so verbatim code and diffs stay in
       context longer and KV prefix reuse improves. When reasoning shedding saves at least
       `minTokenSavings`, `maybeLocalMicrocompactMessages` keeps the shed result even if no
       clearable tool results exist, and `maybeLocalMicrocompactRuntimeEntries`
       (`apps/orvlet-cli/packages/core/src/runtime/helpers/compact.ts`) writes shed assistant
       content back copy-on-write onto runtime entries and reduces subsequent assistant token
       baselines accordingly.
     - **Pre-auto-compaction two-stage ladder:** before `autoCompactIfNeeded`
       (`apps/orvlet-cli/packages/core/src/runtime/methods/compact.ts`) invokes heavy lossy LLM
       summarization or local truncation (skipped for `ask` and `clear`),
       `shedRuntimeEntriesBeforeAutoCompact` calls `planAndApplyProgressiveShedding`
       (`apps/orvlet-cli/packages/core/src/compact/progressive-shedding.ts`), which projects
       eligible older messages into `ConversationMessageBlock[]` and invokes
       `shedContextBeforeCompaction` from `@orvlet/shared/dec2026-audit-hardening` as the single
       deterministic ladder planner. Protected boundaries are never touched: the last
       `DEFAULT_KEEP_RECENT_REASONING_TURNS` (2) assistant turns, turns carrying opaque
       provider-bound reasoning (`openaiReasoningBinding`), the latest real user message and its
       attachments, tool-result media blocks (preserving microcompact's media-tool-result
       protection), and reasoning-only assistant messages that would otherwise become empty.
       Changes commit only when shedding brings the effective token count strictly below
       `decision.threshold`: active runtime entries are updated copy-on-write, subsequent assistant
       token baselines are reduced, a `MicrocompactBoundary` session event is persisted, persisted
       SQLite history messages remain untouched, and heavy compaction is avoided. When context
       still exceeds the threshold after shedding, `activeEntries` remain untouched and normal
       compaction proceeds unchanged.
     - **Request-time wire byte guard:** `projectMessagesForMediaBudget`
       (`apps/orvlet-cli/packages/core/src/runtime/helpers/media-budget.ts`) remains the orthogonal
       40 MiB encoded byte budget over image/video/file blocks (newest-first retention, latest real
       user message protected, hard error when protected media alone exceeds the budget), applied
       non-mutatingly by `runtime/methods/model.ts`, `runtime/methods/compact-active-model.ts`,
       `memory/memory-agent-loop.ts`, and `runtime/methods/target-completion-verification.ts`.
     Verified by `apps/orvlet-cli/packages/core/test/reasoning-shedding.test.ts`,
     `apps/orvlet-cli/packages/core/test/progressive-shedding.row3454.test.ts`, and
     `apps/orvlet-cli/packages/core/test/media-budget.row3454.test.ts`.
   - `evaluateStrictThinkingEosGuard` blocks premature `<eos>` inside an unclosed `<think>` block
     and enforces hard thinking-token caps for looped/reasoning local models. The Swift
     `StrictThinkingEosGuard` primitive (`packages/desktop/native/orvlet-engine/Sources/OrvletEngine/StrictThinkingEosGuard.swift`)
     mirrors it exactly and is now bound into OrvletEngine decoding:
     - Process CLI flag `--strict-thinking` (parsed in `OrvletEngineMain.start` before subcommand
       dispatch, default off) sets the process-wide default; per-request OpenAI field
       `strict_thinking` (`LocalInferenceRequest.strictThinking: Bool?`) overrides it per request.
     - Single owner: `NativeReasoningBudgetLoopProcessorRow1703`
       (`NativeTensorFoldRows1702To1705.swift`) evaluates `StrictThinkingEosGuard.evaluate(_:)` on
       the active thinking span using the model's stop/EOS token IDs (`NativeRingTokenLoop.stopTokenIDs`).
       While an open `<think>` span has not closed under strict-thinking mode, EOS tokens are masked
       out of the sampling distribution; when the model's top candidate is a premature EOS, the
       guard records the blocked attempt and forces the closing delimiter (`</think>`) so the model
       transitions cleanly to its answer (`thinking_closed_by: "strict_thinking_eos_guard"`). Once
       `</think>` completes (naturally or forced), EOS is unmasked immediately. Hard `thinking_budget`
       and `TokenIterator.maxTokens` bounds guarantee finite termination so decoding can never loop
       infinitely. Alternate speculative/block routes that bypass `NativeReasoningBudgetLoopProcessorRow1703`
       defer to the plain target decoding path when strict-thinking is active.
     - Pure-CPU unit tests (`StrictThinkingEosGuardRow3454Tests`) verify CLI/request parsing,
       logit-level EOS suppression, premature-EOS forced `</think>` closing, post-close EOS
       admission, thinking-budget close, and bounded max-token termination; live M5 Max GPU
       acceptance remains a separate verification gate.
   - `canonicalizeMcpToolListForCache` sorts tool descriptors deterministically so MCP tool-list
     ordering never busts provider or local KV prompt caches. Registration canonicalization alone
    does not fix the final provider-visible list: `registerMcpTools` may run once per server, and
    re-registering an existing tool keeps its registry insertion position, so reconnect order
    could still reorder the list sent to the model. `orderProviderVisibleToolContracts`
    (`apps/orvlet-cli/packages/core/src/tool/provider-visible-order.ts`, the final boundary in
    `filterRuntimeVisibleTools`) therefore also sorts every non-reference tool — including
    `mcp__<server>__<tool>` names, which sort by server then tool — deterministically by name,
    with a code-unit tie-break for names that compare equal under locale collation. The
    provider-visible order is thus a pure function of the visible tool set, independent of
    registry insertion or MCP reconnect order.

## Track 2B: Protocol & Tensor Storage Upgrades

1. **Client-Side SEP-3415 `events/poll` & `events/stream` + MCP v2.5.0 Hygiene (`packages/services/src/session/automationMcpEventsClient.ts`):**
   - Extend `McpEventsClient` with NAT-friendly `pollEvents({ name, arguments, cursor, maxEvents })`
     (opaque cursor pagination) and `streamEvents({ name, arguments, cursor, signal })` (SSE push
     with bounded 1 MiB chunk framing and strict abort teardown).
   - Propagate W3C `traceparent` (SEP-414) on outbound MCP requests and validate strict
     `x-mcp-header` header constraints cleanly without logging credentials.
2. **ACP `v1.35.0` Contract Additions & Desktop/CLI Bindings (`specs/acp.md`, `specs/external-agents.md`, `packages/shared/src/dec2026-acp-v135.ts`):**
   - Clean-room Zod schemas from the official Apache-2.0 ACP `v1.35.0` specification covering
     `session/plan_update`, ACP subagent delegation records, `AuthMethodTerminal` + `auth/logout`,
     structured ACP elicitation responses, and `additionalDirectories` workspace attachment.
   - Wired across the Desktop Host sign-in manager (`packages/services/src/external-agents/agentSignIn.ts`),
     CLI ACP client adapters (`apps/orvlet-cli/packages/adapters/src/external-agent/acp-v135.ts`,
     `acp-connection.ts`, `acp-wire.ts`, `acp-elicitation.ts`, `acp-subagent.ts`, `acp-sign-in.ts`),
     external-agent workspace folder binding (`apps/orvlet-cli/packages/bootstrap/src/app/external-agent-binding.ts`),
     and CLI ACP server (`apps/orvlet-cli/packages/bootstrap/src/acp/v135.ts`, `protocol.ts`,
     `session-updates.ts`, `agent.ts`, `sdk-agent.ts`, `client-protocol/capabilities.ts`), preserving
     single state ownership, approval boundaries, truthful auth/capability advertisement, and
     `workspaceIdentity?.trim() || workspacePath` isolation. Live third-party ACP agent and packaged
     Electron acceptance remain separate verification gates.
3. **Tensor-Level Delta Downloads, Edit-Safe Hub Refresh, exFAT `._*` Filter & `F_NOCACHE` Cold KV (`packages/services/src/model-foundry/tensorDeltaSync.ts`, `hubSafetensorsDelta.ts`, `hubModelVaultSync.ts`):**
   - Compare local and remote safetensors/GGUF tensor headers by `(name, sha256, byteLength)` so
     partial checkpoint updates (e.g., an updated MTP sidecar) download only changed byte ranges
     and reuse unchanged tensors locally (up to 97% bandwidth savings).
   - Preserve user-edited `chat_template.jinja` during Hub refreshes and report conflicting files
     before overwriting.
   - Ignore macOS AppleDouble `._*.safetensors` / `._*.gguf` sidecar files on exFAT volumes and
     mark segmented cold KV SSD files for `F_NOCACHE` I/O to avoid evicting active weights from
     macOS unified page cache. The planners reject negative or non-finite byte geometry and
     duplicate tensor names instead of emitting a silently wrong fetch plan.
   - **Live TypeScript Hub Delta Sync & Edit-Safe Refresh (`hubSafetensorsDelta.ts`, `hubModelVaultSync.ts`, `orvletEngineModelCard.ts`):**
     - `downloadSafetensorsWithTensorDelta` parses local safetensors headers asynchronously
       (`parseSafetensorsIndex` + `filterModelWeightEntries`), fetches remote safetensors headers
       via HTTP `Range` requests (`206 Partial Content` + `Content-Range` validation), invokes
       `planTensorDeltaDownload(localHeaders, remoteHeaders)` when verified remote per-tensor
       SHA-256 metadata is present, copies unchanged tensors directly from the local file and
       fetches only changed/added byte ranges into a sibling temp file, verifies per-tensor and
       optional full-file SHA-256, and atomically renames into place. Whenever the server does not
       support HTTP byte ranges (`200`, `416`, `501`, or mismatched `Content-Range`) or omits
       verifiable remote tensor hashes, it falls back cleanly to an atomic full download with an
       explicit `fallbackReason`, never corrupting the existing local file.
     - `refreshModelVaultFromHub` scans local model folder files asynchronously (ignoring `._*`
       AppleDouble sidecars), flags files whose on-disk SHA-256 differs from the recorded baseline
       as `userModified`, and calls `planEditSafeHubRefresh`. If incomplete required PLE/ngram
       tables or conflicting non-template user edits are detected, it refuses the refresh cleanly
       without modifying any file on disk. Otherwise it preserves user-edited `chat_template.jinja`
       and `tokenizer_config.json` untouched on disk and updates only planned files (routing
       existing `.safetensors` shards through `downloadSafetensorsWithTensorDelta`).
     - Desktop `reviewEngineModelUpgrade` (`packages/desktop/src/main/orvletEngineModelCard.ts`)
       also invokes `planEditSafeHubRefresh` against the remote Hub file listing so incomplete
       required PLE/ngram tables are flagged in `unavailableReason` before download admission.
     - Verified by `packages/services/test/hubDeltaDownloader.row3456.test.ts` (real loopback HTTP
       server + mock fetch covering tensor delta >90% reuse, 200-OK full-download fallback,
       `chat_template.jinja` preservation, incomplete PLE table refusal, conflict refusal, and
       atomic failure preservation).
   - **Native OrvletEngine Cold-KV `F_NOCACHE` I/O (`packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeColdKVStoragePolicy.swift`):**
     - `NativeColdKVStoragePolicy` mirrors `resolveColdKvStoragePolicy` (`useFNocache` on macOS when
       cold KV is active, 4 MiB segments) and applies `fcntl(fd, F_NOCACHE, 1)` on cold-KV SSD
       read/write file descriptors across `LabPagedKVSpillStore` (`NativePagedKVSpillRow2532.swift`),
       `NativeColdKVBlocks` (`NativeColdKVBlocksRow2237.swift`), `NativeAutomaticPromptCache`
       (`NativeAutomaticPromptCache.swift`), `PromptCacheSnapshotSeal` (`PromptCacheSnapshotSealing.swift`),
       and `PromptCacheSlots` GGUF state slots (`PromptCacheSlots.swift`). Failures from `fcntl`
       are logged cleanly without leaking paths or secrets and degrade safely to buffered I/O.
     - Pure-CPU unit tests (`ColdKVStorageNoCacheRow3456Tests`) verify policy resolution, `F_NOCACHE`
       application across cold-KV read/write/spill paths, error-logging fallback on invalid descriptors,
       and CPU round-trip integrity. Live HuggingFace Hub and real M5 Max GPU/SSD receipts remain
       separate verification gates.

## Track 3: Comparator Inventory Freshness & Dead-Watch Retirement

- Refresh `docs/parity-data/comparator-inventory.json` to verified December 9, 2026 releases, fix
  renamed repository slugs (`Neywa-Labs/*`, `OrchestratorInc/*`, `ACE-Music/*`), add missing active
  comparators (`T3 Code`, `Kapitsa`, `GitHub Copilot CLI`, `Thinking Machines Lab (Tinker)`,
  `Qwegn`, `Qwen Code`, `lithos-metal`, `JetBrains ThinkRail`, `OpenHuman`, `Command Code`), and
  mark 8 archived/dormant watches (`Hyper`, `Roo Code`, `UI-TARS Desktop`, `Unsloth-MLX`,
  `GPT4All`, `Aider`, `Apple Core ML / coremltools`, `Nova`) as retired from active tracking.
- Add `scripts/check-comparator-freshness.mjs` (pure CPU, read-only) to flag stale comparator pins
  (>45 days old on active entries) before they drift silently.

## Track 4: Model-Fit KV Math, 4-Way Shard Exporter, Dec 2026 Catalog & Engine Pin Queue

- **Pure-CPU Now:**
  - Wire `emitFourWayIsolatedShardPlan()` and `computeMixqKlCardReceipt()` (`packages/services/src/model-foundry/mtplxAndFrontierPack.ts`) into live Model Foundry runtime export (`packages/services/src/model-foundry/quantExportRuntime.ts`, `packages/services/src/model-foundry/index.ts`) and the pure-CPU atomic 4-way safetensors shard writer (`packages/services/src/model-foundry/fourWaySafetensorsWriter.ts`):
    1. 4-way isolated safetensors shard emitter & binary safetensors writer (`model-*.safetensors`, SSD-mmapped
       `ngram-table.safetensors`, pre-quantized `4-bit g32` / `8-bit g64` Switch-MoE
       `mtp.safetensors`, and lazy-mapped BF16 `model-vision.safetensors` saving `0.83 GiB` wired
       UMA on text-only turns, plus `model.safetensors.index.json` and `four-way-shard-plan.json`,
       `#3451`).
    2. Standardized `KL(BF16 || quant)` + 256-position top-1 agreement MixQ model-card receipt
       emitter (`4-bit g32` routed experts + `8-bit g64` QSA/GDN/embed/lm_head/shared-experts/routers,
       wired directly into `buildMixqExportCard` and `buildCrossOsRuntimeExport` in
       `quantExportRuntime.ts`, `#3452`).
    3. `NVFP4` 4-bit KV (`+71%` slot capacity vs INT8) and `FP8 E4M3` KV memory-fit estimators +
       Adaptive-Looped `commit_p1` 1x cache sizing.
  - Record Dec 2026 frontier open-weight catalog metadata (`Qwen4-35B-A3B` GA, `MiniMax M4`,
    `SOV-Omni-1-Mini`, `cohere-transcribe-2.0` + `Nano`, `Granite Docling V2`, `Amazon-FMR/Ergo`,
    `MiniCPM5-15B-A2.5B`, `HeartMuLa-3B`).
- **Not run yet (each needs a GPU verification run):**
  - Bump `packages/desktop/scripts/build-orvlet-engine.mjs` `llama.cpp` pin from `e50c254a` to
    `v1.1.1` / `b13132` (+529 commits).
  - Bump `packages/desktop/native/orvlet-engine/Package.swift` `mlx-swift` (`0.32.4 -> 0.33.1`),
    `mlx-swift-lm` (+176 commits: `MLXDecisions`, post-image KV reuse `#873`), and
    `argmax-oss-swift` (`1.1.0 -> 1.1.1` + vDSP sampling).
  - Run live uncontended M5 Max GPU verification across Qwen4-35B-A3B GA, Adaptive-Looped
    `commit_p1`, NVFP4 KV, `RadixArk` DFlash2 and `Nonian 1.0`.

## Verification

- Pure-CPU automated unit tests covering every Track 2A, 2B, 3, and 4 module, plus `pnpm typecheck`,
  `pnpm lint`, `pnpm architecture:check`, `pnpm spec:lint`, `node scripts/check-parity-ledger.mjs`,
  `node scripts/check-comparator-freshness.mjs`, `pnpm test:public-export`, and
  `node scripts/licenses.mjs check --strict`.
