# Orvlet settings, commands and shortcuts reference (part 2)

## Command sandbox — What is allowed

Source: specs/command-sandbox.md § What is allowed

- `allowedDomains` (at most 256 entries) holds exact host names (`registry.npmjs.org`), IP literals
  (`10.0.0.5`, `::1`), `localhost`, and `*.example.com` wildcards. A wildcard matches every
  subdomain at any depth but not `example.com` itself (list both when both are needed). Entries are
  lower-cased, a trailing dot is removed, and `*`, `*.com`-style entries with a single label after
  the wildcard, ports, paths, schemes and user names are rejected by validation.
- `networkPresets` ticks named sets of registry hosts, defined once in
  `packages/shared/src/command-sandbox.ts` (`COMMAND_SANDBOX_NETWORK_PRESETS`):
  - `npm`: `registry.npmjs.org`, `registry.yarnpkg.com`, `*.npmjs.org`;
  - `pypi`: `pypi.org`, `files.pythonhosted.org`;
  - `crates`: `crates.io`, `index.crates.io`, `static.crates.io`, `static.rust-lang.org`;
  - `github`: `github.com`, `api.github.com`, `codeload.github.com`, `objects.githubusercontent.com`,
    `raw.githubusercontent.com`, `*.githubusercontent.com`;
  - `go`: `proxy.golang.org`, `sum.golang.org`, `storage.googleapis.com`.
- Project permission rules `NetworkAccess(<host or *.pattern>)` created by "Always allow" (below)
  or in Settings → Command sandbox → Permission rules. A `deny` rule for `NetworkAccess` refuses the
  host without asking, even when the allowlist lists it. `ask` rules for `NetworkAccess` are ignored
  (every unlisted host already asks).
- Local and private destinations (loopback, RFC 1918, link-local, unique-local IPv6, CGNAT, …

## Command sandbox — Credential masking (row 1809, extends rows 901 and 1739)

Source: specs/command-sandbox.md § Credential masking (row 1809, extends rows 901 and 1739)

A project (or default) policy lists `maskedFiles`: up to 16 `{ "path": "<absolute or ~/ file>",
"spans"?: ["<regular expression>", ...] }` entries (at most 8 patterns of 200 characters; no
wildcards; accepts POSIX `/...`, Windows drive `C:\...` / UNC paths, and `~/` / `~\` home paths). Settings → Command sandbox shows them as "Credential files shown masked" (one file per
line, `path :: pattern` for a span).

## Command sandbox — Shell memory limit

Source: specs/command-sandbox.md § Shell memory limit

Row 1845. Opt-in, in the project (or default) policy and Settings → Command sandbox: `memoryLimitMb`
(256 to 1048576; Settings offers 1, 2, 4, 8 and 16 GB; absent means no limit) and
`reapIdleShells` (default off). Both are ignored by a task's permission profile (the project's
values stay) and apply to Bash commands in every sandbox mode, Full access included.

## Command sandbox — Interface

Source: specs/command-sandbox.md § Interface

- **Settings → Command sandbox** (`commandSandbox`, Agent capabilities group), rendered by
  `packages/ui/src/settings/CommandSandboxSection.tsx`: for the active project a mode picker
  (Read only / Workspace write / Full access (no sandbox)), a network picker (Off / Allowlist / On)
  and, for Allowlist, the preset checkboxes (npm, PyPI, crates.io, GitHub, Go modules) and an
  editable host list that validates entries before saving, the "Run sandboxed
  commands without asking" switch with a sentence explaining that commands that need to leave the
  sandbox still ask, the platform status, and a "Use the default for this project" action; and the
  same controls for the default. With no project open only the default is shown.
- **Status chip**: `packages/ui/src/components/CommandSandboxStatusChip.tsx`, mounted in the
  composer's leading actions, shows the active project's effective mode ("Sandbox: Workspace
  write · network off", "No sandbox" when Full access was chosen explicitly, "Not sandboxed on this
  system", or "Sandbox settings invalid") and opens the Settings section when clicked. It is hidden
  while nothing is configured, so existing users see no new control until they choose a mode.
- **Escape prompt**: the ask for a `dangerouslyDisableSandbox` command carries the reason "This
  command asks to run outside the command sandbox, where it can change files anywhere and use the
  network.", which the permission panel shows as written (`classifyPermissionReason`). The u …

## Command sandbox — Sandbox certificate authority (row 2710)

Source: specs/command-sandbox.md § Sandbox certificate authority (row 2710)

- **Files.** `<orvlet data root>/cli/sandbox-ca/` holds `ca.pem`, `ca.key` (mode 0600) and
  `ca.json` (`createdAt`, common name). The CA is an EC P-256 self-signed root valid for 825 days,
  `CN=Orvlet Sandbox CA`, basic constraints CA:TRUE and key usage keyCertSign/cRLSign. It is
  generated on the Host that runs the agent, only when the user installs trust. `ORVLET_SANDBOX_CA_DIR`
  and `ORVLET_SANDBOX_CA_KEYCHAIN` are test seams; they are not offered in Settings.
- **Status.** `ISystemService.getSandboxCertificateAuthority()` (and, for local macOS desktop
  workspaces, `IPlatformService.getSandboxCertificateAuthority()` backed by Electron Main) reports
  `absent`, `present` (files exist, keychain does not trust them), `trusted`, `unsupported`
  (not macOS) or `error`, with the certificate path, SHA-256 fingerprint, expiry, keychain path and
  a one-line message. Trust is read with `security verify-cert -c ca.pem -l -k <keychain> -p basic`;
  storing the certificate is not enough.
- **Process ownership.** On local macOS desktop workspaces, Electron **Main** (the GUI application
  process, reached through `IPlatformService`) executes Sandbox CA Keychain operations (`get`,
  `install`, `rotate`, `remove`) against `<orvlet data root>/cli/sandbox-ca/` so macOS
  `SecurityAgent` / Touch ID authorization dialogs present reliably instead of failing inside a
  non-GUI Local Host utility process. Remote workspaces (`isRemoteTarget === true`) and non-desktop
  clients continue to ca …

## Commit and pull request instructions — Sources

Source: specs/commit-and-pr-instructions.md § Sources

| Source | Where | Used when |
| --- | --- | --- |
| User commit instructions | Settings → Git → **Commit message instructions** (`gitWorkflow.commitInstructions`) | always |
| User pull request instructions | Settings → Git → **Pull request instructions** (`gitWorkflow.pullRequestInstructions`) | always |
| Project commit instructions | `.orvlet/commit-instructions.md` in the project folder | the folder is trusted (below) |
| Project pull request instructions | `.orvlet/pull-request-instructions.md` in the project folder | the folder is trusted (below) |

## Compact agent system-prompt profiles and Markdown state-file handoff — Goal

Source: specs/compact-prompt-profiles-and-state-handoff.md § Goal

1. **Selectable model-tier system-prompt verbosity profiles**:
   - `frontier-full` — full instruction scaffolding for cloud frontier and `>35B` models (maps to core prompt profile `full`).
   - `local-compact-mid` — compact instruction and tool scaffolding for `14B–35B` local models (maps to core prompt profile `compact`).
   - `local-minimal` — minimal core file/shell instruction set for `<=12B` local models or `<=8,192` token context windows (maps to core prompt profile `minimal`).
   - Every profile projects exact startup-prompt token counts and exact percentage (`%`) of the loaded model's context window.
2. **Explicit Markdown state-file fresh-session handoff mode**:
   - Opt-in trigger via `/handoff-file` or a configurable context-usage threshold (without replacing or deleting lossy `/compact` or existing transcripts).
   - Writes a human-readable, human-editable Markdown state brief containing five structured sections (`goal`, `verifiedTestResults`, `editedFiles`, `blockers`, `nextStep`) plus metadata (`sourceTaskId`, `createdAt`, `workspaceKey`).
   - Starts or prepares a linked fresh-context continuation turn that carries the verified Markdown brief verbatim without lossy summarization.

## Compact agent system-prompt profiles and Markdown state-file handoff — Ownership and architecture

Source: specs/compact-prompt-profiles-and-state-handoff.md § Ownership and architecture

- **Pure domain catalog, compiler, and budget projector (`packages/shared/src/system-prompt-profiles.ts`, exported as `@orvlet/shared/system-prompt-profiles`)**:
  - Single authority for `SystemPromptProfileId` (`"frontier-full" | "local-compact-mid" | "local-minimal"`), catalog metadata (`SYSTEM_PROMPT_PROFILE_CATALOG`), bidirectional mapping to core `PromptProfile` (`toCorePromptProfile`, `fromCorePromptProfile`), model-tier auto-recommendation (`recommendSystemPromptProfile`, `extractModelParameterBillions`), compact instruction compiler (`compileSystemPromptForProfile`), mandatory safety-invariant verification (`verifyMandatorySafetyInvariants`), and startup-prompt context budget projection (`projectSystemPromptBudget`).
  - Zero filesystem, process, or network access; safe in Node, Electron renderer, and Web builds.
- **Pure Markdown state-file brief codec (`packages/shared/src/state-file-handoff.ts`, exported as `@orvlet/shared/state-file-handoff`)**:
  - Single authority for `StateFileHandoffBrief` validation (Zod schema), bounded field lengths, deterministic Markdown serialization (`serializeStateFileHandoffMarkdown`), deterministic Markdown parsing (`parseStateFileHandoffMarkdown`), threshold evaluation (`shouldTriggerStateFileHandoff`), and fresh-context continuation prompt framing (`buildFreshSessionContinuationPrompt`).
- **Core runtime wiring (`apps/orvlet-cli/packages/core/src/runtime/`, `apps/orvlet-cli/packages/core/src/context/`, `apps/orvlet-cli/packages/boo …

## Compact agent system-prompt profiles and Markdown state-file handoff — Verification

Source: specs/compact-prompt-profiles-and-state-handoff.md § Verification

- Pure shared unit tests (`packages/shared/test/systemPromptProfiles.row3280.test.ts`, `packages/shared/test/stateFileHandoff.row3280.test.ts`): token ordering (`frontier-full` > `local-compact-mid` > `local-minimal`), mandatory safety invariants across all profiles, exact context `%` projections, model-tier auto-recommendations, Markdown brief serialization/parsing round-trips, and length bounds.
- Core runtime tests (`apps/orvlet-cli/packages/core/test/system-prompt-profile-runtime.row3280.test.ts`): `ContextBuilder` + runtime profile resolution, budget projection against real built-in tools, and `/handoff-file` command parsing.
- Service tests (`packages/services/test/stateFileHandoffService.row3280.test.ts`): `/handoff-file` and threshold-triggered writes, `0600` file permissions, path-traversal/symlink confinement, user edit re-read, workspace identity separation, and linked fresh-context continuation launch.
- UI tests (`packages/ui/test/systemPromptProfileSelector.row3280.test.tsx`): profile selection, auto-recommendation badge, exact startup-prompt token count and `%` context window display, and zero native `<select>`.

## Compact agent system-prompt profiles and Markdown state-file handoff — Interaction with hash-only ReadFileState and post-compact restore (row 3320)

Source: specs/compact-prompt-profiles-and-state-handoff.md § Interaction with hash-only ReadFileState and post-compact restore (row 3320)

- Small-window profiles (`<= 16,384` tokens, typically `local-minimal`) keep ref-only post-compact file reminders (`maxFileTokens = 0`, at most 2 references) and `<= floor(contextWindow / 4)` summary output reserves so restored context never crowds out the compact startup prompt.
- Mid-window profiles (`<= 32,768` tokens, typically `local-compact-mid`) cap post-compact fresh file restoration at 3 files / 1,500 tokens per file / 3,000 tokens total while preserving `floor(contextWindow / 4)` output reserves.
- Live `ReadFileState` entries restored after compaction or hydrated from hash-only (`contentSha256`) session metadata never serialize raw file bodies into SQLite tool metadata, keeping both in-place compaction and `/handoff-file` sessions bounded in disk and heap footprint.

## Compaction on small context windows (ledger row 2580) — Behavior

Source: specs/compaction-small-window.md § Behavior

- Automatic compaction keeps the most recent rounds whose estimated size fits in half of the
  trigger (`getCompactKeptTailBudget`), leaving the other half for the summary, system prompt and
  tool overhead. On windows of 16,384 tokens or less, active selection further bounds the kept tail
  by the available headroom after the system/meta prefix, target summary and post-compact reminders
  so post-compaction history lands well below the trigger. When even the newest round does not fit,
  none is kept and it is summarized. Manual compaction and non-small-window prompt-too-long retry
  selections are unchanged.
- Post-compact read-state reminders (`buildPostCompactReadStateReminderEntries`) scale down on
  windows of 16,384 tokens or less (at most 2 files, 120 tokens per file inline, 250 tokens total;
  larger files become one-line path references) so re-injected file contents do not immediately
  refill the compacted window.
- Compaction summary requests on windows of 16,384 tokens or less send no tools (`tools: []`), and
  reactive compaction passes the model's `autoCompactThreshold` so kept-tail budgets stay bounded.
  Bounded multi-pass summaries (`compact-bounded-summary.ts`) project media blocks to compact text
  placeholders rather than skipping bounded summarization on small windows.
- Automatic local microcompaction is enabled by default on windows of 16,384 tokens or less when
  `compact.microcompact.enabled` is unset and the compaction strategy is not `"ask"`, trigge …

## Companion pet overlay — Behavior

Source: specs/companion-pet-overlay.md § Behavior

- **Settings → General → Companion pet** (desktop, macOS): a switch (off by default) and, while on,
  **Pet**: Orb, Cat, Robot or Custom image… (PNG, JPEG or GIF up to 5 MB; stored as a PNG at most
  256 px at `{userData}/companion-pet/custom.png`, 0600; a GIF shows its first frame). Settings:
  `companionPetEnabled`, `companionPet`.
- **Overlay window** (Main, `companionPetOverlay.ts`): 240×330, frameless, transparent, always on top
  (floating level, on every Space and over full-screen apps), focusable for the quick-chat field and not in the Dock, window
  list, Mission Control or the main-window list. It opens at the bottom-right of the primary display's
  work area with `showInactive()` so opening it does not take focus; clicking the composer accepts
  keyboard input. The strip above the pet drags it (the position is not saved). It asks macOS to keep it
  out of captures (`setContentProtection(true)`, the window's sharing type "none"). That keeps it out
  of screenshots and legacy window captures, but not verified here: on macOS 15 and later,
  ScreenCaptureKit-based recorders and screen sharing may still capture it, so it is not a privacy
  guarantee; turn the pet off while sharing a screen if task titles are private. Page:
  `companion-pet.html` with the main preload; it reads state and reports clicks and quick-chat messages.
- **Moods:** each main window reports (at most every 500 ms, only on change, only while the pet is
  on) its number of running tasks, tasks needin …

## Composer, Thread, and Sidebar Ergonomics — Detection and URL Validation (`@orvlet/shared/external-mcp-signin`)

Source: specs/composer-and-thread-ergonomics.md § Detection and URL Validation (`@orvlet/shared/external-mcp-signin`)

- `detectExternalMcpSignInPrompt(input)` inspects timeline warning/error text and optional structured metadata (`toolName`, `error.code`, `error.message`, `output`, `text`) for MCP authentication requests.
- Detected prompt fields: `serverName` (bounded, sanitized display label), `authUrl` (optional validated URL), `agentKind` (`"claude-code" | "codex" | "acp" | "generic"`), `reason` (short human-readable summary), and `fingerprint` (stable key for deduplicating status per row/attempt).
- **Strict URL validation** (`validateExternalMcpSignInUrl(rawUrl)`):
  - Accepts only `https://` URLs with a non-empty hostname, OR explicit loopback `http://` URLs whose hostname is strictly `127.0.0.1`, `localhost`, or `[::1]` (with optional port).
  - Rejects all other schemes (`javascript:`, `data:`, `file:`, `ftp:`, custom schemes), non-loopback `http://` URLs, URLs embedding `username`/`password` credentials, control characters, and URLs exceeding 2048 characters.
  - When a warning names an MCP server without a valid URL (for example, "MCP server 'linear' requires authentication"), detection still produces a server-scoped sign-in prompt with `authUrl: undefined` so the user can initiate an Orvlet-managed OAuth sign-in flow or open Settings → MCP.

## Composer, Thread, and Sidebar Ergonomics — 3.5 In-Place `/clear` Fresh Provider Session

Source: specs/composer-and-thread-ergonomics.md § 3.5 In-Place `/clear` Fresh Provider Session

- Protocol: `commandPayloadSchemas.compact` (`packages/shared/src/orvlet-protocol-v4/command.ts`) gains an optional `mode: z.enum(["summarize", "clear"]).optional()` field (default `"summarize"` for full backwards compatibility).
- Runtime (`apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/commands/handlers/manual-compact-handlers.ts` and `apps/orvlet-cli/packages/core/src/runtime/methods/compact.ts`):
  - When `mode === "clear"` (triggered by `/clear`), the runtime performs an in-place durable fresh-context cut without calling a summarization model: bumps `promptCacheGeneration`, clears `readFileState` and `pluginInstructions`, writes a durable `CompactBoundary` + `CompactCompleted` timeline event with `reason: "strategy:clear"`, and replaces in-memory `messageHistory` with the fresh-session prefix marker.
  - All prior transcript rows remain intact on disk and visible above the divider in the UI.
  - CommandInbox admission, `compactOperationLock`, and busy/queue barrier semantics apply identically to `/compact`.
- UI (`slashCommands.ts`, `SessionPane.tsx`, `ConversationRowView.tsx`):
  - Typing `/clear` (with no attachments) is parsed as a visible slash command (`kind: "clear"`) and also listed in the `/` command menu.
  - Dispatches `compact` with `{ mode: "clear" }` through the v4 command channel.
  - Renders a distinct horizontal context-reset divider (`Context cleared — fresh session`) for `timelineMarker` rows where `marker.type === "compact" && marker.strateg …

## Composer, Thread, and Sidebar Ergonomics — 3.5.1 `/clear` Lineage-Boundary Guards Across Fork, Merge-Back, and Scheduled Fresh Turns (row 3301)

Source: specs/composer-and-thread-ergonomics.md § 3.5.1 `/clear` Lineage-Boundary Guards Across Fork, Merge-Back, and Scheduled Fresh Turns (row 3301)

- **Single pure domain guard (`packages/services/src/context-transfer/clearLineageBoundary.ts`, exported via `@orvlet/services/context-transfer/clearLineageBoundary` and `@orvlet/services`):**
  - Establishes an explicit `/clear` context boundary whenever a thread records a completed in-place `/clear` marker (`strategy: "clear"` with `status: "success"`, `reason: "strategy:clear"`, `clearMarker: true`, or a started non-cancelled non-scheduled `freshContext: true` run). Queued, failed, or cancelled-before-start clears never advance the boundary.
  - **Scheduled fresh runs are isolated side conversations (`isScheduledFreshRun`):** A scheduled run with `freshContext: true` (identifying a `scheduledTaskId` / `automationId`) receives an empty prior-history slice (`items: []`) so no pre-clear or prior-thread messages/secrets cross into it, and it never advances the thread's own `/clear` boundary or drops an unapplied fork transfer.
  - **Strict post-`/clear` slicing (`sliceContextAfterClearBoundary`):** Pending forks, merge-back summaries, and state-file handoffs slice strictly after the latest effective `/clear` boundary (and exclude scheduled fresh side-conversation entries by default). Pre-clear messages, tool outputs, attachments, and secrets never leak across the boundary. When a cleared thread or fork has no post-`/clear` items, fork preparation yields an empty context slice and merge-back summary preparation returns `null` (`hasContent: false`) instead of falling back to pre …

## Composer, Thread, and Sidebar Ergonomics — State Ownership Summary

Source: specs/composer-and-thread-ergonomics.md § State Ownership Summary

| Capability | Authoritative Owner | Scope |
| --- | --- | --- |
| External MCP sign-in attempt state | `ExternalMcpSignInController` (`packages/services/src/credential/externalMcpSignIn.ts`) | In-memory per-window attempt lifecycle; OAuth tokens stay in `mcpOAuthCredentialHost` or external agent |
| Auxiliary thread tabs | `workspaceSidePane` / `WorkspaceShellLayout` | Per workspace scope (`workspaceKey`) |
| Side-chat references & quote replies | Composer draft hooks (`useSideChatReferences`, `useQuoteReplyContexts`) | Per task composer draft; serialized into user message on explicit submit |
| Pending upload send | `usePendingUploadSend` | Per task composer draft; cleared on dispatch, cancel, or failure |
| `@model` per-message override | Composer local draft state | Cleared after single message submit |
| Hide tool calls toggle | `useChatReadingStore` | Per viewer (`localStorage`) |
| `/clear` fresh context cut | Core runtime (`AgentRuntimeInternal`) + session store | Durable per-session `CompactBoundary` |
| Automation `targetTaskId` + back-link | `AutomationRepo` (`tasks-index.sqlite`) | Durable per `automationId` within `workspaceKey` |

## Composer, Thread, and Sidebar Ergonomics — Verification

Source: specs/composer-and-thread-ergonomics.md § Verification

- `packages/shared/test/externalMcpSignIn.test.ts`: parser detection across Claude Code, Codex, ACP warnings and strict URL validation.
- `packages/shared/test/composerContextClipboard.test.ts`: structured snapshot chip serialization, validation, and degradation.
- `packages/shared/test/scheduledTaskMove.test.ts`: scheduled-task move validation and back-link helpers.
- `packages/services/test/externalMcpSignIn.test.ts`: browser launch, managed credential delegation, stale-attempt cancellation, and no-secret logging.
- `packages/services/test/automationMoveThread.test.ts`: SQLite migration `0027_automation_target_move`, `targetTaskId` rebinding, `previousTargetTaskId`/`targetTaskMovedAt` back-links, and `context_revision` fencing.
- `packages/ui/test/wave2dComposerAndThreadErgonomics.test.tsx`: UI & pure-logic tests covering `McpSignInAction`, `UnifiedAuxThreadViewer` + side-chat ask-first `@side-chat` reference, non-blocking upload send, `@model` mention override, hover Reply quote card, copy/paste snapshot chips across composers, `/clear` slash command & context-reset divider, "Hide tool calls" toggle preserving visual/answer/mockup/approval rows, `AutomationMoveThreadControl`, sidebar folder drop validation, and Archive view single + multi-select deletion confirmation.

## Composer, chat and task-list rows 3131 to 3208 — Welcome (row 3197)

Source: specs/composer-chat-ui-rows-3131-3208.md § Welcome (row 3197)

- `/welcome` reopens the welcome wizard. It checks Claude Code, Codex and Pi readiness with the
  exact install/sign-in command prefilled in a terminal, discovers projects from those agents'
  histories (git repositories first, 30-day default selection), and imports at most 200 messages
  per conversation. Closing skips without importing.

## Composer context references: `!command`, `!!command`, `@url`, `@diff`, `@git:<ref>`, symbols, diagnostics, MCP resources — Execution and approvals

Source: specs/composer-context-references.md § Execution and approvals

- The runtime handles the references at turn start, after the user message is recorded and before
  the first model request, in message order (`injectComposerContextFromTurn`). Each one is a normal
  tool call through the task's tool executor: permission rules, the mode (plan mode refuses a
  command that changes files), hooks, the command sandbox, folder trust, the secret-file check and
  the approval panel all apply exactly as for a model call. Read-only git commands are therefore
  usually allowed without a prompt; `!` commands and web fetches ask unless a rule or mode allows
  them.
- A denied or failed call does not stop the turn: its note ("The command was not run: <reason>")
  is attached instead of output.
- Stopping the task while a reference waits for approval or runs cancels it and the turn.
- Output is attached once, as one model-only `composer_context` system reminder persisted as a
  synthetic model-only notice (the same mechanism as plugin references), so it survives resume and
  is sent again after compaction only if still in the kept history. Each item is capped at 30,000
  characters and all items together at 100,000; cut text is marked `[truncated]`.
- **Shell-only messages.** A message that is only `!<command>` on one line, without attachments
  (`isShellOnlyComposerMessage`), runs the command as above and then ends the turn without a model
  request: the user's bubble shows `!<command>`, the Bash row shows the command and its output (or
  the denial; pers …

## Composer context references: `!command`, `!!command`, `@url`, `@diff`, `@git:<ref>`, symbols, diagnostics, MCP resources — Verification

Source: specs/composer-context-references.md § Verification

- `apps/orvlet-cli/packages/core/test/composer-context-references.test.ts`: parsing (first-line
  `!`, URLs, `@diff`, `@diff:<ref>`, git refs with rejected shapes, symbols, diagnostics, resources,
  caps), the symbols and diagnostics calls going to the language server tools, execution through the
  executor with denial notes, per-item and total caps, and no expansion of model-only input.
- `packages/ui/test/composerContextMentions.test.ts` (run from `packages/ui`): the `@` panel's
  context items and resource markdown, message-bubble parsing of `@diff` and resource links, and
  the `!` hint detection (including shell-only messages).
- `apps/orvlet-cli/packages/bootstrap/test/composer-shell-only-acp.test.ts`: end to end through the
  ACP server with a scripted model: a `!command` message asks, runs, shows its output and makes no
  model request; the next message's request carries the output.
- `apps/orvlet-cli/packages/core/test/composer-context-references.test.ts` also covers `!!`
  parsing (private only as a whole one-line message) and the private context rule.
- `apps/orvlet-cli/packages/bootstrap/test/v4-composer-private-shell.test.ts`: through the real
  protocol agent with a scripted model: `!!command` asks, runs and shows its output with no model
  request; the next message's model request contains neither the command nor its output, also
  after the conversation is hydrated again from storage (a fork), while a `!command` output is
  still carried; a `UserPromptSubmit`  …

## Composer toolbar controls: names and meters

Source: specs/composer-controls.md § Composer toolbar controls: names and meters

- **Thinking**: the reasoning control's trigger text is "Thinking: {level}" (for example
  "Thinking: On", "Thinking: Off", "Thinking: High"); the same text is its accessible name and,
  when the label is hidden, its tooltip. Menu items keep the bare level names.
- **Thinking (fixed models)**: a selected model that declares exactly one reasoning level (for
  example Apple on-device `disabled`, or `default`), or no reasoning level at all, still shows the
  control as a non-interactive fixed state (`data-thought-level-fixed="true"`): the brain icon plus
  "Thinking: {level}", or "Thinking: Model default" when no level is declared. Its accessible name
  and tooltip say "Thinking: {level}. This model does not offer adjustable reasoning levels." The
  fixed state never opens a menu, never invokes the selection handler and never writes a reasoning
  choice; it exists so the thinking setting is always findable next to the model picker. Adjustable
  levels come only from the model's declared `optionSpecs.reasoningLevel.values` — the UI never
  invents levels a model did not declare.
- **Permission mode**: the mode trigger's accessible name is "Permission mode: {mode}" (for example
  "Permission mode: Ask before changes"), including when only the icon is shown.
- **Context usage**: the meter trigger's accessible name is "Context used: {percent} ({used} of
  {total} tokens)" (`formatContextUsageAccessibleLabel`). The icon is a static meter: a complete
  faint track circle and a filled  …

## /resume: continue an earlier session from the composer (ledger row 1831) — Product rule

Source: specs/composer-resume-session.md § Product rule

Typing `/resume` (alone, no arguments) in the app composer opens a **Resume a session** dialog. It
lists the earlier sessions of this task's project, newest first, and filters them as the user types
by title, folder, conversation text or Git branch. A source filter narrows the list to sessions
**started from the CLI**. Selecting a row shows a preview of where that session left off (its last
message from the user and the last answer). **Resume** opens that session in this pane, with its full
saved context; the next message continues it.

`/resume` with arguments, with attachments, or when the CLI command catalog of this task already
defines a `resume` command is ordinary text, like `/cost` (`specs/model-cost-and-budgets.md`).
Nothing is sent to a model by opening the dialog, searching or previewing.

## /resume: continue an earlier session from the composer (ledger row 1831) — Acceptance scenario

Source: specs/composer-resume-session.md § Acceptance scenario

1. In a project, `orvlet` (CLI) runs a session titled "Fix login redirect" on branch `fix/login`;
   the app's task index learns it through the sessions-index sync, with `origin: "cli"`.
2. In the app composer the user types `/resume`. The dialog lists it with the folder, branch and
   `CLI` label.
3. Typing `login` or `fix/login` keeps it; typing `zzz` shows "No earlier session matches."
4. Choosing **Started from the CLI** keeps it and hides the app's own sessions; choosing **All
   sessions** shows both.
5. Selecting the row shows "You: …" and "Assistant: …" from its last turn; a `!!` shell row is
   never shown.
6. **Resume** closes the dialog and the pane shows that session; the composer sends the next
   message to it.

Verification: `packages/ui/test/resumeSessionPicker.row1831.test.ts` (candidate filtering by origin,
presentation and preview extraction from fixture messages including private and injected rows,
`/resume` parsing), `packages/ui/test/resumeSessionDialog.row1831.test.tsx` (the dialog view under
jsdom: source filter, CLI label, search placeholder, row selection, preview and Resume callback),
`apps/orvlet-cli/packages/adapters/test/session-origin.row1831.test.ts` (the session store stores
`cli`/`app` and defaults an old-style row to `app`),
`apps/orvlet-cli/packages/bootstrap/test/session-origin-index.row1831.test.ts` (stored summaries and
session snapshots carry the origin) and
`packages/services/test/taskIndexOrigin.row1831.test.ts` (the task index keeps and returns it, and a
write without one preserves the stored value).

## Desktop composer additions from ledger v508: cleared-draft restore, several skills, prompt-history search, quoting a selection and plain or rich paste — Several skills in one message (row 1651)

Source: specs/composer-v508-draft-history-quote-paste.md § Several skills in one message (row 1651)

- The `/` menu inserts the chosen skill as a chip where `/` was typed, so typing `/` again after a
  skill chip adds another one. Up to six skill chips can be in one message; choosing a seventh is
  refused with "At most six skills can be used in one message." (a toast) and the typed `/token`
  is removed; a skill already in the message is refused with "That skill is already in this
  message.". The decision is read from the editor state before the menu's update runs.
- The chips are ordinary skill mention chips: Backspace removes one, and the sent text keeps them
  in order (`[$name](path)` each, then the user's text), so the model loads each skill in order
  with the remaining text as the request. Each skill is loaded by its own `Skill` tool call, whose
  result (the skill's instructions) is part of every later request of the turn, so the context
  meter (the provider-reported prompt tokens of the last request) and the `/context` breakdown
  count each loaded skill, as for a single skill. Removing a chip before sending removes that skill
  from the sent text.

## Desktop composer additions from ledger v508: cleared-draft restore, several skills, prompt-history search, quoting a selection and plain or rich paste — Prompt-history search (row 1671)

Source: specs/composer-v508-draft-history-quote-paste.md § Prompt-history search (row 1671)

- The composer-scoped command `composerSearchPromptHistory` (default `Ctrl+r`) opens a search box
  above the editor. Typing filters, case-insensitively by substring, the user's own earlier prompts:
  first the prompts sent from this window in this run, then the current workspace's saved prompt
  history newest first, then other workspaces' saved prompt history newest first; equal texts
  appear once. At most 50 matches are listed.
- `ArrowUp`/`ArrowDown` (and `Ctrl+r` again) move through matches; `Enter` puts the match into
  the composer as an editable draft (replacing it; not sent) and closes the box; `Escape` closes it
  and leaves the draft as it was.
- Saved prompt history is the existing per-workspace local list (`lib/promptHistoryStorage.ts`),
  kept in the renderer's local storage, so prompts of earlier sessions are found after a restart.
  With Settings → Data & storage → Save prompt history off (`historyPersistence: "none"`) only the
  prompts sent from this window in this run are searchable: prompts saved earlier are not offered
  (they stay stored and come back when the setting is on again). The search only reads.

## Desktop composer additions from ledger v508: cleared-draft restore, several skills, prompt-history search, quoting a selection and plain or rich paste — Quote selected reply text into the composer (row 1680)

Source: specs/composer-v508-draft-history-quote-paste.md § Quote selected reply text into the composer (row 1680)

- The transcript selection menu (`SelectionActionMenu`) gains **Quote in reply** next to the
  existing **Add to current task** (which attaches the selection as a context chip, unchanged).
  While the menu is shown, `⌘L` (Ctrl+L off Apple) quotes and `⌘I` (Ctrl+I) adds as context.
- Quote inserts, at the end of the current task's composer draft, the selected text as a Markdown
  block quote (every line prefixed with `> `) followed by a link
  line `[Quoted reply](task://<task id>#row-<row id>)` and a blank line, then focuses the editor.
  Nothing is sent. The selection is bounded by the existing 8,000-character selection limit.
- **Markdown is kept.** The quoted text is rebuilt from the selected rendered nodes
  (`renderedSelectionToMarkdown` in `lib/htmlPasteToMarkdown.ts`): bold `**…**`, italic `*…*`,
  strikethrough `~~…~~`, inline code `` `…` ``, code blocks as fenced blocks, links `[text](url)` (only
  `http:`, `https:` and `mailto:`; other links keep their text), headings `#`, list items `- ` or
  `1. `, nested block quotes `> ` and line breaks. Buttons, copy controls, hidden and `aria-hidden`
  nodes are dropped. When the selection holds no formatting, or the rebuilt text would exceed the
  selection limit, the plain selected text is quoted.
- **Add as context** (**Add to current task**, `⌘I`) attaches the selection to the same composer as
  a selection chip (`data-conversation-selection-reference-count`); nothing is sent and the draft
  text is unchanged.
- In a sent  …

## Desktop composer additions from ledger v508: cleared-draft restore, several skills, prompt-history search, quoting a selection and plain or rich paste — Plain or rich paste (row 1684)

Source: specs/composer-v508-draft-history-quote-paste.md § Plain or rich paste (row 1684)

- **Rich paste (default).** When a paste carries `text/html` (and no files or images, which keep
  today's attachment handling), the composer converts it to Markdown text: links become
  `[text](url)` for `http:`, `https:` and `mailto:` URLs (other schemes keep only their text),
  paragraphs and line breaks become newlines, list items become `- ` lines, everything else is its
  text. Scripts, styles and hidden content are dropped. Without a link the paste is left to the
  editor's own plain-text paste (unchanged). Pasted images and files still become attachments; the
  large-paste-to-attachment rule is unchanged.
- **Plain paste.** `Shift+⌘V` (Shift+Ctrl+V off Apple; composer-scoped command
  `composerPastePlainText`) reads only the clipboard's plain text and inserts it at the cursor,
  with no conversion. Edit ▸ Paste and Match Style does the same through the paste event, which
  then carries only plain text.
- The conversion is bounded (at most 200,000 characters of HTML are read; longer HTML pastes
  as plain text).

## Computer Use — Goal

Source: specs/computer-use.md § Goal

Computer Use is off until the user turns it on in **Settings → Computer Use**. It is supported on
macOS 14 or later in the desktop app with a local workspace. Everywhere else (Windows, Linux, the
web client, remote SSH/WSL/Docker workspaces) it reports "not supported" and registers no tools.

## Computer Use — Input

Source: specs/computer-use.md § Input

A left single click on an indexed control that offers `AXPress` (and is not a text input)
uses that accessibility action without activating or raising the app. A failed `AXPress` returns
an error; it never falls back to pointer events. Choosing an enabled menu item likewise performs
its `AXPress` without activation. Other ordinary input activates the app, raises its window and
confirms it is frontmost; otherwise it fails with `app_not_frontmost` and sends nothing.
Foreground typing stops as soon as another app comes to the front. Pointer input posts CGEvents
at the element centre or the given coordinates. Foreground text uses Unicode keyboard events
in short chunks, line breaks as Return. Key combos use US key positions (`cmd+shift+t`, `return`,
`escape`, `f5`, `⌘S`).

## Computer Use — Approvals and permission modes

Source: specs/computer-use.md § Approvals and permission modes

- App-scoped tools share one permission rule key, `ComputerUse`, whose rule content is the
  normalized app argument (lowercased, `.app` removed). Approving **Always allow in this project**
  on any Computer Use prompt allows every Computer Use action on that app in that project. A rule
  under this key only matches built-in tools that declare it; an MCP tool cannot claim it.
- Apps in **Settings → Computer Use → Allowed apps** are approved in every project without a
  prompt. The runtime receives the list with the session's runtime preferences and refreshes it
  from every Computer Use response.
- Apps in **Settings → Computer Use → Read-only apps** (row 900) can only be looked at, never
  driven. Read-only actions on them (`getAppState`, `findElements`, `findText`, `screenshot`,
  `listMenuItems`, `zoom`, `highlight`, and the app-less `listApps`/`listDisplays` reads) are approved in every project
  without a prompt; every other action on the app (click, type, keys, scroll, drag, open,
  menu selection, window moves, full screen, and a whole batch) is refused with `app_read_only`
  before anything is sent to the app. The classification lives in `@orvlet/shared`
  (`classifyComputerUseAppAccess`, `isComputerUseReadOnlyMethod`); **read-only wins over the
  allowed-apps list and over a per-project always-allow rule**, so an app listed in both places
  stays read-only (fail closed). The runtime refuses from the app the agent names; Main refuses
  again from the resolved app's na …

## Computer Use — Live preview

Source: specs/computer-use.md § Live preview

- **Frames.** Two sources, both of the window the agent already targets and nothing else:
  - every screenshot the agent's own `screenshot` or `get_app_state` request returns (no extra
    capture);
  - while the panel is open and an app is being acted on, one refresh frame about every 1.5 s,
    taken with the helper's `screenshot` method (`maxImageEdge` 800) on the resolved process
    (`pid:<n>`). The refresh stops within one interval after the indicator hides, the panel is
    collapsed or the window closes.
- **One capture process.** Refresh frames are captured by the agent's own helper process, the
  only process that uses ScreenCaptureKit (see "One capture process" below). Main sends a refresh
  only while no agent command is in flight. A refresh already sent when an agent command arrives
  is answered first; the agent command then runs with its full deadline, because Main's deadline
  for a helper request starts when the request is written to the helper. A refresh is bounded by
  the helper's 10-second capture budget and Main waits 12 s for it, so a slow capture comes back
  as `screenshot_failed` and never ends the shared helper; a failed refresh never fails an agent
  action. Window capture (`specs/appshots.md`) captures through the same helper (`frontmostWindow`, then
  `screenshot` with `windowId`). A second instance of the helper binary, started when needed and
  ended 10 s after its last use (and on Stop and quit), still serves demonstration input capture,
  dic …

## Computer Use — Demonstration input observation

Source: specs/computer-use.md § Demonstration input observation

Manual demonstration recording has its own opt-in event-observation session. It starts only from
the demonstration recorder's **Start recording** action; it does not change Computer Use's tool
approval, allowed-app, or control behavior. The helper preflights Accessibility with
`AXIsProcessTrusted()` and Input Monitoring with `CGPreflightListenEventAccess()` and never asks
macOS to show a permission prompt. If either is missing, it refuses to start and directs the user to
System Settings → Privacy & Security. The event listener is removed on Stop, lock, sleep, and helper
exit. It records no typed characters, clipboard data or accessibility values; secure fields and
protected apps are excluded at the helper boundary. Its bounded queue is drained by Main over stdio
and filtered again by the demonstration recorder's Chronicle window policy.

## Computer Use — Composer entry

Source: specs/computer-use.md § Composer entry

- **off** (`computerUseEnabled` is false): a muted "Computer Use: off" chip. Clicking it opens
  Settings → Computer Use through the pending-section intent and changes nothing; it never turns
  Computer Use on and requests no permission. Its label is the first composer label to collapse
  (`COMPOSER_COLLAPSE_PRIORITY.computerUseOff`).
- **needs-permission** (on, Accessibility not granted), **ready** and **active** (an app is being
  acted on; clicking stops the run), as before.

When the Tool settings popover's Computer Use switch is turned on and the Accessibility permission
is not confirmed, the row says so at once with an **Open settings** link to Settings → Computer Use.
The link only navigates; macOS permissions are still granted by the user in System Settings.

## Config inheritance from other agent tools — Sources

Source: specs/config-inheritance.md § Sources

Orvlet's own sources are shown for context and are never toggled here: the project `AGENTS.md`
(or `AGENTS.override.md`, which replaces the `AGENTS.md` of its folder; the replaced file is listed
as Shadowed, `specs/instruction-controls.md`) files found by the runtime's walk (from the repository root down to the working folder, plus nested
files attached when the agent works in a subfolder; `specs/project-knowledge.md`, "Nested AGENTS.md
files") and `~/.orvlet/AGENTS.md`, Orvlet skills (`.orvlet/skills`,
`.agents/skills`, `~/.orvlet/skills`, `~/.agents/skills`), Orvlet rules (`.orvlet/rules`,
`.agents/rules`; always on and passed to the runtime like inherited rules, `specs/scoped-rules.md`)
and Orvlet MCP servers
(`~/.orvlet/cli/config.json`, `.orvlet/config.json`, `.agents/mcp.json`, `~/.agents/mcp.json`).
For MCP servers, each scope (user, project) uses its `.orvlet` file when that file declares at least
one server and otherwise the `mcpServers` of its `.agents/mcp.json`; the two files of one scope are
never merged. Settings → MCP (`mcpSyncService`) and the task runtime (`createConfig` in
`apps/orvlet-cli/packages/adapters/src/config/config-factory.ts`) apply the same rule, so every
server listed there reaches new tasks. The runtime reads `~/.agents/mcp.json` only for the default
user configuration location, never writes it, and reports an unreadable file or invalid entry as a
configuration diagnostic without dropping the other servers. Verified by
`apps/orvlet-cli/packages/ …

"Listed only" items are shown with their source and the status **Not loaded**: Orvlet does not run
another tool's slash commands, subagent definitions, hooks or permission rules. The reason says
exactly what to do: slash commands run only from `.orvlet/commands` / `.agents/commands` (in the
home folder `~/.orvlet/commands` / `~/.agents/commands`), so copying the file there makes it an
Orvlet command (for Claude Code, **Import from other agents…** copies it; `!` shell lines are
refused by Orvlet's command expansion); subagents are read only from `.orvlet/agents`
(`~/.orvlet/agents`), and a copied file's tools, model and permission fields are then checked like
any Orvlet subagent's. They are not loaded in place because Orvlet's command and subagent loaders
have no per-item switch, shadowing report or approval tied to this page yet. Hooks keep their
existing read-only listing in Settings → Hooks and never run; permission allow/deny lists are never
imported (they are shown read-only, as text, so the user can recreate the rules they want in
Orvlet's own approval settings).

## Config inheritance from other agent tools — Ownership and delivery

Source: specs/config-inheritance.md § Ownership and delivery

- **Discovery owner: the Host that owns the workspace.** Each Host (the window's local Host, and a
  remote workspace Host over SSH/WSL/containers) exposes `IConfigInheritanceService`
  (`packages/services/src/config-inheritance`) and resolves only workspaces whose files it holds.
  The local Host returns nothing for a remote workspace identity (`isRemoteWorkspaceIdentity`) or a
  scope with a `remoteSessionId`, and never reads a local folder that happens to have the remote
  path. The UI reaches the service through the workspace's scoped services, so a remote project's
  page shows the remote Host's files and writes the remote Host's settings file.
- **Runtime delivery.** When a session runtime is materialized (create or resume), the owning Host
  resolves the bundle and returns it as `inheritedContext` in the `session/requestRuntimePreferences`
  result, validated on both sides by `inheritedContextBundleSchema` (strict zod,
  `@orvlet/shared/config-inheritance`). For a remote Host whose preferences are answered by the
  desktop (`desktop-attached-remote`), the remote Host adds its own bundle to the answer before
  passing it to its agent; the desktop never adds one for a remote workspace. Forked sessions
  inherit the parent's bundle. Subagents and workflow child runtimes do not receive it (same as
  workspace instructions).
- **Runtime.** The CLI keeps the bundle for the session and:
  - emits `# Inherited instructions` in the user-context message after `agentsMd`/project  …

## Config inheritance from other agent tools — Interface

Source: specs/config-inheritance.md § Interface

Settings → Agent capabilities → **Instructions & rules** (`instructionsRules`), for the active
project. With no project open, or only **No project**, it says "Open a project to see the
instructions and rules it inherits from other tools."

## CLI configuration provenance — Behavior and scope

Source: specs/config-provenance.md § Behavior and scope

`/debug-config [key-prefix] [--json]` is a local inspection command in the interactive TUI and
headless CLI. It reports the runtime configuration snapshot materialized by the existing
`ConfigFactory` for this CLI session, including the contributing layer and file for each effective
key. It never sends a model prompt, changes configuration, executes a command, grants permission or
starts an additional configuration owner. It remains usable without a configured provider.

A prefix limits the displayed configuration paths; malformed arguments refuse locally. A missing
prefix match says no matching configuration key exists. Text and JSON contain the same redacted
information. Existing custom-command precedence, headless routing and busy-TUI local-command
interception remain intact. No literal `/debug-config` text may reach a provider.

## CLI configuration provenance — Acceptance

Source: specs/config-provenance.md § Acceptance

- Real disposable user/project/ancestor config files, supported environment variables and explicit
  CLI overrides produce the correct value and exact origin, including same-value overrides,
  intentional nested replacement/default reset, additive and replacement arrays, MCP fallback,
  invalid/missing files, unknown keys and secret-bearing custom values.
- Existing configuration values and merge tests remain unchanged; comparisons prove provenance
  instrumentation does not alter the configuration result.
- Public report validation, prefix/JSON output, provider-unavailable operation, invalid arguments,
  custom-command collision precedence and busy local-command routing refuse model dispatch.
- Built CLI headless output and actual TUI in a disposable POSIX PTY show truthful origins and
  redacted values; fixture source files remain byte-identical through inspection.
- Focused source coverage: 13/13 tests (8 adapter provenance, 2 CLI command and 3 TUI regression
  tests). The related run including existing MCP discovery and core slash commands passed 24/24.
  Contracts/adapters/bootstrap/TUI/CLI builds passed; adapters/TUI/CLI no-emit checks passed.
- Built provider-free CLI and actual POSIX PTY: `scripts/verify-cli-config-provenance.mjs` passed
  5/5 groups. Receipt: `orvlet-cli-test-8e6224/receipt.json` under the host temporary directory.
  Headless JSON, explicit CLI mode source, invalid argument exit 1, redacted MCP/custom values,
  TUI project origin, source-file byte pr …

## User-defined content policy classification — Where it is offered

Source: specs/content-policy-classification.md § Where it is offered

1. **`/classify <policy file> -- <content>`** in a task (desktop composer and CLI, also
   `orvlet exec "/classify …"`), handled like `/decide`: a local turn of its own, one notice row
   `Classification under <id>@<version>: <label> (<confidence> confidence[, needs review]) (<provider>/<model>)`
   or `Classification failed: <message>`, nothing added to the model's conversation. The path is
   resolved from the task's working folder and must be inside its project. The `decision_reported`
   event carries the record as `policyDecision`. Not available in a subagent or workflow actor task.
2. **`model.classify({ policy, text })`, `model.classify({ policy, conversation })` or `model.classify({ policy, images: [paths], text? })`** in a dynamic
   workflow (`specs/dynamic-workflows.md`), a journaled world read like `model.decide`: the policy path
   is workspace-relative and contained, invalid input rejects with a catchable `DriverError`, and the
   record (including a `failed` one) is the result, so a script can count and review decisions.
3. `AgentRuntime.classifyWithPolicy(policy, content, { selection })` for other callers.

## User-defined content policy classification — Image input (row 2427)

Source: specs/content-policy-classification.md § Image input (row 2427)

`PolicyContent` also has `{ kind: "image", images, text? }`. In a workflow, `images` is a non-empty array of
workspace-relative PNG/JPEG/GIF/WebP paths (at most 5 MiB each, read like `model.decide` images; not
with `conversation`). The images travel as image blocks of the same typed decision, so the configured
classifier model must accept images: a model without image input yields a `failed` record with code
`images_not_supported` and no request is sent. In a task, `/classify <policy file>` with image attachments (and no ` -- text`) classifies the attached images, like `/decide` does; text after ` -- ` rides along as context. With neither text nor an image the usage line is shown. The record's `content` carries `kind: "image"`, the
image count and a digest over the optional text and the image data, never the images themselves.

## /context and /doctor — /context

Source: specs/context-and-doctor.md § /context

- **Total.** Used tokens are the prompt tokens of the last main-session request as the provider
  reported them (the same number as the composer's context meter). The window is the serving
  context window of the model that handled that request. Free is window minus used.
- **Parts.** The runtime measures each part of every main-session request in characters
  (`contextUsageBreakdown` on `model_complete`). `/context` groups them as **System prompt**
  (system sections, date and environment), **Tools** (tool prompt, built-in and MCP tool schemas),
  **Instructions** (`AGENTS.md`, nested `AGENTS.md` reminders of subfolders, workspace and
  inherited instructions, agent profile),
  **Memory** (the memory section and the memory index), **Skills** and **Conversation**, then
  splits the used tokens in proportion to their size. The split always adds up to the measured
  total and is labelled an estimate; the total is not.
- The combined instructions block (`AGENTS.md` plus the memory index) reports its two parts
  (`ContextSection.parts`); the prompt text is unchanged.
- Each main-session `model_complete` also carries `contextUsageDetail`: the auto-compact threshold
  the runtime would use (null when auto-compaction is off), the offered MCP tools, the deferred
  (ToolSearch) tools and the instruction/memory files with their estimated tokens. Tools declared
  with `deferLoading` count as deferred, not as tool schemas. The Session info pane reads it
  (`specs/session-info-panel.md`). …

## /context and /doctor — /doctor

Source: specs/context-and-doctor.md § /doctor

| Check | Desktop (Host) | CLI |
|---|---|---|
| Model providers | Each enabled provider: the Settings → Models **Fetch models** request, with the saved key used for that request only in the Host | Each configured provider: `GET {base}/models` without a credential; any HTTP answer is reachable, 401/403 is reported as reachable with the key unchecked |
| Default model | The stored chat default, and whether its provider and model are set up and on | The session's model and whether the registry accepts it |
| Command sandbox | The effective policy and whether the platform can enforce it (Seatbelt, bubblewrap) | The same, from the agent's sandbox settings store |
| Git, GitHub CLI | `git` and `gh` on `PATH` plus `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`, `~/.cargo/bin`, `~/go/bin` | The agent's executable lookup |
| Language servers | The built-in server binaries of `specs/lsp.md` (a test keeps the list equal to the agent's table) | The same |
| MCP servers | Status-only listing for the workspace (does not connect servers) | The session's MCP statuses |
| Disk space | Free space of the Orvlet data folder's volume: under 1 GB fails, under 5 GB warns | Free space of the CLI storage folder's volume |
| Local runtimes | For each enabled provider on this Mac or the local network: which runtime answers, its version and health, and compatibility hints (below) | The same, for each configured local provider |
| This Mac | Hardware preflight for local models (below) | The same |

- **Local runtimes** (decided 2026-09-29; the analogue of `mtplx doctor`/`inspect` and
  `rapid-mlx doctor`, `@orvlet/shared/local-runtime-inspection`). Only for a provider whose base URL
  is on this Mac or the local network, with GET requests only, each with a 2 s timeout, `redirect: "error"`,
  no credential, and a 256 KiB UTF-8 byte cap enforced incrementally while reading `response.body`
  (cancelling the stream immediately when exceeded, with or without `Content-Length`, plus a UTF-8
  byte-length check when no stream body is exposed): `/api/version` (Ollama, or mlx-serve when `/v1/models` names it in `owned_by`),
  `/api/v1/models` and `/api/v0/models` (LM Studio), `/props` (llama.cpp: build and slots),
  `/v1/mtplx/app/capabilities` (MTPLX: its feature list), `/status` (Inco Splash, also named by
  `owned_by: "splash"`), `/version` (vLLM and servers of its lineage such as Rapid-MLX), `/health`,
  `/cluster` and `/v1/lora/status`. Any echoed model identifier that is an absolute POSIX or Windows
  filesystem path (for example in `health.model` or `cluster.model`) is redacted to its basename,
  while HuggingFace-style `org/repo` IDs are preserved unchanged. The check names the runtime and version it found
  ("unknown OpenAI-compatible server" when nothing identifies it) and reports:
  - `/health` 200 as healthy; 503 as still loading or unhealthy (warn, with the server's message);
    no `/health` route as not reported (info); a server that does not answer is left to the
 …

## Conversation actions: web results, copy, regenerate, model changes, hooks, sketches — Copy picker and rich text (row 1805)

Source: specs/conversation-actions.md § Copy picker and rich text (row 1805)

- **`/copy`** (desktop, local: no model turn) opens the copy picker on the latest assistant message
  of the open task; the same picker opens from the copy menu's **Copy a code block or quote…**.
  `/copy` without an open task, or without a reply yet, only shows a notice.
- The picker lists the **Full reply**, then every fenced **Code block** (with its language) and every
  block **Quote** in order (`buildCopyPickerParts`, `assistantCopyPicker.ts`). Choosing a part and
  **Copy text** (code content or quote text without syntax), **Copy as Markdown** (a code block keeps
  its fences, a quote its `>` markers) or **Copy with formatting** writes it.
- **Copy with formatting** (also an item of the copy menu, for the whole reply) puts `text/html` and
  `text/plain` on the clipboard together (`ClipboardItem`): the HTML is built from the Markdown by a
  small converter that escapes everything first and emits only headings, paragraphs, lists, tables,
  code, block quotes, emphasis and `http(s)`/`mailto` links, and the plain flavor is the Markdown
  source, so apps that accept formatted paste get formatting and plain targets get Markdown.
- Nothing is uploaded; a failed clipboard write shows the existing error toast.

## Conversation actions: web results, copy, regenerate, model changes, hooks, sketches — Send shortcut

Source: specs/conversation-actions.md § Send shortcut

- **Settings → General → Send messages with** offers **Enter** (Shift+Enter adds a new line) and
  **⌘ Enter** / **Ctrl+Enter** (Enter adds a new line). It writes the `composerSend` and
  `composerInsertNewline` bindings of the shortcut registry (`settings.shortcutBindings`), so the
  Shortcuts page shows the same keys. Custom bindings that match neither choice show **Custom** and
  are left untouched until the user picks a choice.
- A third choice, **Enter for one line, ⌘/Ctrl+Enter for multiline drafts**, binds send to Enter and
  ⌘/Ctrl+Enter and sets `composerModEnterForMultiline`. A bare Enter in a draft that already holds a
  line break inserts a new line; ⌘/Ctrl+Enter sends. Shift+Enter inserts a new line in all three modes.
  The option text names the keys, so the choice is visible beside the Shortcuts table.

## Conversation actions: web results, copy, regenerate, model changes, hooks, sketches — Read aloud, annotate page and send in background

Source: specs/conversation-actions.md § Read aloud, annotate page and send in background

See `specs/task-quick-actions.md`: **Read aloud** on assistant turns (local system voices only),
**Annotate page** in the Browser and Preview panes (opens the sketch editor above), and **Send in
background** (⌘Enter in the new-task composer; ⇧⌘Enter when the send key is ⌘Enter).

## Conversation actions: web results, copy, regenerate, model changes, hooks, sketches — Verification

Source: specs/conversation-actions.md § Verification

- `packages/ui/test/conversationActions.test.ts`: web result parsing (JSON and formatted text,
  fetch titles), source deduplication and link eligibility, plain-text and quote copy transforms,
  image text layout, regenerate decision, recent configurations (dedupe, cap, unreadable storage),
  model switch warning decision, marker labels, hook summary, send shortcut mode mapping, failed
  attachment actions and sketch shape history.
- `packages/ui/test/attachmentChipLabels.test.tsx`: thumbnail versus labeled chip decision for
  byte-held and path images and videos, the type label (extension, then MIME subtype), the sent
  tile name and unavailable-preview wording, and a rendered path image chip that shows its file
  name and type.
- `apps/orvlet-cli/packages/bootstrap/test/model-change-marker-config.test.ts`: the projection emits
  the reasoning-level and mode notices and keeps model markers unchanged.
- `apps/orvlet-cli/packages/bootstrap/test/v4-conversation-branches.test.ts` (real protocol agent,
  fake desktop Host, scripted model on 127.0.0.1): the `/side` / `/btw` side chat
  (`createSelectionSideSession` with a first input) sends the parent's conversation plus the side
  question to the model while the parent's rows and later requests never contain it; `editUserQuery`
  on the latest prompt replaces that turn, and on an earlier prompt drops every later turn, and the
  model no longer sees the replaced or dropped prompts; `forkAssistant` on an earlier answer creates a ne …

## Conversation import (Data Migration Wizard) — row 1623 first slice — Third slice: wizard UI + apply + native open

Source: specs/conversation-import-wizard.md § Third slice: wizard UI + apply + native open

Owners: shared contract `packages/shared/src/claude-code-session-import-wizard.ts` (zod
schemas, IO-free), Host owner `packages/services/src/orvlet-agent/claudeCodeSessionImportWizard.ts`
(beside `claudeDataExportImport.ts`), Settings surface
`packages/ui/src/settings/ConversationImportWizard.tsx` mounted in Settings → Migration.

## Conversation import (Data Migration Wizard) — row 1623 first slice — Electron click-through (code only; run separately)

Source: specs/conversation-import-wizard.md § Electron click-through (code only; run separately)

- **Corpus (synthetic only)**: before launch the fixture plants two authored files under the
  fixture home's `.claude/projects/-fixture-proj/` — one convertible session (user +
  assistant text, one inert `tool_use`, one omitted `tool_result`, and one token-shaped
  synthetic secret the bundle redaction must replace) and one malformed file (a non-JSON
  line). No real transcript is read, copied, or logged anywhere; the receipt records check
  names, counts and SHA-256 hashes only, never message text.
- **Path driven (public surfaces only)**: Settings → Migration → the wizard card —
  `conversation-import-discover` lists exactly the two planted files, `…-stage` produces the
  per-file preview (converted: 1 bundle, entry count, redaction count > 0, source unchanged;
  malformed: whole-file refusal), the Import button stays disabled until
  `conversation-import-confirm` is ticked, and apply shows `conversation-import-created`.
  Back in the task list the imported task opens with its messages visible and the synthetic
  secret absent; a composer prompt then continues that same task against the scripted fake
  model (native continue). A second discover + stage in the same run shows the converted
  file as already-imported/skipped with zero bundles ready.
- **Byte-identity**: the fixture hashes both planted files independently before and after
  the whole run; any change fails the run. The malformed file must never produce a task.
- **Honest limits**: source (unpackaged) Electron; …

## Conversation import (Data Migration Wizard) — row 1623 first slice — Verification

Source: specs/conversation-import-wizard.md § Verification

Eighth slice (real-app Open, search and first launch). Settings → Migration passes the wizard an
`onOpenTask` handler that issues the shared open-task request (`requestOpenTaskForApproval` with
the wizard's workspace path and identity); `useOpenTaskFromSettingsRoute` leaves Settings for that
workspace's own tab and the shell selects the task through the normal selection path. Each created
result therefore shows **Open task** (`conversation-import-open-task`). The onboarding
Conversations step passes no handler (the dialog stays modal over the shell), so its results show
the created line only. The Electron fixture now opens the imported task with that button instead
of the task list, finds it by title through the command center's task search (⌘K), and adds a
first-launch leg on a second, fresh fixture profile whose `setting.json` lacks
`settingsSyncFirstRunPromptHandled`: the welcome dialog appears at launch, Migration Guide opens
the import steps, the Conversations step imports one synthetic Codex rollout after confirmation,
closing records the flag, and the imported task is listed. That profile seeds only the fixture
workspace as its last session so the wizard has a target; no real corpus is read.

## Core slash commands

Source: specs/core-slash-commands.md § Core slash commands

The core command set is `/compact`, `/init`, `/status`, `/diff`, `/mention`, `/model`,
`/new`, `/cd` and `/pwd`. Existing compaction, initialization, model selection, and task creation keep their
current runtime owners and admission rules. `/init` intentionally runs a model turn;
`/compact` retains its existing explicit compaction behavior. The additions below are local
inspection or composition actions and never create, queue, or steer a model turn.

## Core slash commands — Local commands and owners

Source: specs/core-slash-commands.md § Local commands and owners

| Command | Desktop | Interactive CLI | Headless CLI |
| --- | --- | --- | --- |
| `/status` | Alias of the existing Context usage dialog | Alias of `/context` report | Prints the same report; unknown usage remains explicitly unavailable |
| `/diff [unstaged\|staged]` | Opens the current workspace's existing Git review pane, default unstaged | Prints the requested tracked Git patch; unstaged also lists untracked names | Same read-only output |
| `/mention` | Replaces the command text with `@` and opens the existing mention picker | Replaces the command with `@` and opens the existing workspace file picker | Reports that a picker needs an interactive client, explains `@path` in a normal prompt, and exits successfully without submitting anything |

`/cd` and `/pwd` are runtime commands, not local ones; see "Working folder" below.

`/meeting-notes` (desktop) is local too: it transcribes a recording on this Mac and sends the notes
message to the open local task (`specs/meeting-notes.md`).

`/align-transcript` (desktop) is local too: Main asks for a recording, its transcript and an output
file, aligns them with the Orvlet Engine on this Mac and saves word timings as SRT, WebVTT, TSV or
JSON; nothing is sent to the task (`specs/local-transcript-alignment.md`).

`/share` (desktop) is local too: it opens the Publish dialog for the open task
(`specs/publishing.md`) and never sends anything by itself; without a task it explains that a first
message is needed.

`/name <title>` (desktop, row 2233) is local: it renames the open task through the same
`renameTask` service the rename dialog uses, so the new title persists like any other rename.
The title is required and validated in place — an empty or over-long title keeps the command in
the composer with a message — and no agent turn is started. Without an open (persisted) task it
is unavailable. `/model <text>` (row 2233) opens the model picker with the text already in its
search field; plain `/model` keeps opening it blank (see "Literal model and new-task commands").

`/copy` (desktop) is local too: it opens the copy picker for the latest reply of the open task
(`specs/conversation-actions.md`, "Copy picker") and never sends anything to the task.

`/decide` is a runtime command too: it asks the task's model to pick one option from a closed set
and replies with a notice row (`specs/typed-decisions.md`).

## Core slash commands — Working folder: `/cd` and `/pwd`

Source: specs/core-slash-commands.md § Working folder: `/cd` and `/pwd`

The task's agent runtime owns its working folder (`AgentRuntime.workingDirectory`): relative paths
of Bash, file tools and search resolve against it, and a Bash `cd` inside the project already moves
it (`bash-cwd-policy.ts`). `/cd` and `/pwd` read and set that same state, so every later tool call
of the task runs in the new folder. The project (workspace identity
`workspaceIdentity?.trim() || workspacePath`, its root, sandbox policy key, task index, permission
rules and owner/lease routing) never changes: `/cd` moves the task inside its project, it does not
turn the task into another project.

- **Who handles them.** The runtime (`apps/orvlet-cli/packages/core/src/runtime/methods/working-folder.ts`),
  as a turn of its own like `/reload`: no model request, not steerable, one notice row with the
  reply (`working_folder_reported` event → `workingFolder` timeline marker). The desktop composer
  sends the text to the task's runtime through its Local Host like any message (the runtime lists
  `cd` and `pwd` among its built-in commands, so the desktop does not handle them itself); the CLI
  command center submits them to its runtime like `/reload`. A remote task's runtime runs on the
  remote host and checks folders there.
- **`/pwd`** replies with the working folder, the project folder and the project's additional
  folders (`specs/multi-folder-projects.md`).
- **`/cd <folder>`** resolves the folder against the current working folder (`~` is the home
  folder; surrounding quotes are removed), then, with asynchronous I/O only, checks that it exists and
  is a folder and that it is inside the project folder or one of its usable additional folders, both
  as written and after resolving links. Then it sets the working folder and replies
  "Working folder: <path>". `/cd` alone returns to the project folder.
- **Refusals change nothing** and say why: a folder that does not exist or is not a folder, and a
  folder outside every project folder ("… is outside this project. To work there, add it in
  Settings → Project folders, or open it as its own project."). Subagents and wor …

Interactive CLI admission recognizes local commands before its busy-turn queue and keeps
pending attachments. `/mention` uses the existing picker and its cancellation/stale-search
rules. Inspection results preserve the active turn and do not replace its abort controller or
stream state. Invalid arguments retain the command text. Headless routing reserves these
commands before prompt submission and prints their local result; failure/unavailable results
use exit code 1, normal reports and explicit `/mention` guidance use 0. Headless `/context`
shares `/status` routing. Other command semantics are unchanged.

## Core slash commands — Qualification

Source: specs/core-slash-commands.md § Qualification

`/cd` and `/pwd`: `apps/orvlet-cli/packages/core/test/working-folder-command.test.ts` (parsing,
resolution, refusals, project folders, the turn and its event) and
`apps/orvlet-cli/packages/bootstrap/test/working-folder-acp.test.ts` (over the ACP server with an
isolated home and a scripted model on 127.0.0.1: after `/cd sub` the model's Bash `pwd` runs in
`sub` and a relative Read reads from it; a refused `/cd` leaves it; `/cd` into an additional project
folder works; no model request is made by either command).

A newer TUI submission invalidates any pending local report, including when the newer action
changes tasks. Disposal aborts the same child/read lease. No stale report is appended to a new
task. Dismissing a file picker suppresses that unchanged trigger; replacing the command or
editing its trigger allows `/mention` to open it again.

## Core slash commands — Literal model and new-task commands

Source: specs/core-slash-commands.md § Literal model and new-task commands

Desktop `/model` opens the existing composer model picker. Selection still uses its current
provider catalog, runtime configuration admission, and persistence. Text after `/model` is a
picker search, not a selection: the picker opens with that text in its search field (row 2233)
and nothing is chosen until the user picks a model. An external agent retains its own
model controls. Desktop `/new` opens an empty, non-submitting draft through Root's existing
new-task event/admission path with an explicit canonical workspace target. It never uses
`/fresh` (which summarizes with a model). The command text is removed from the old task's draft
before navigation; its attachments remain owned by that task and are restored on return. When
already composing an unsent new task, `/new` reports that fact and retains the existing draft.
Temporary-chat and read-only checks remain in Root.

Headless `/model` uses the existing command-center model listing/selection port, including an
honest empty listing without a configured provider. Invalid or unavailable selections exit 1.
Headless `/new` uses the fresh app already created for that invocation, explicitly persists its
empty session through `ensureSessionPersistedForExternalActivity`, and returns the actual ID.
No prompt/message or model call is created. `/new` with `--resume` or `--continue` is rejected
before app creation; omit those flags to create a fresh session. Reloading that ID must find the
persisted empty session. Interactive TUI `/model` and `/new` keep their existing owners; an
active turn or pending attachments produces a local refusal retaining the draft instead of
queueing those commands as a model prompt.

Before desktop `/new` navigation, the composer synchronously commits its pending editor text
replacement. Otherwise Lexical's deferred selection can refocus the old pane after Root has
started the new draft, and the normal pane focus owner would reselect the old task. Root still
owns new-task admission; no timer or second task selection owner is introduced.

The existing `/init` authority is the bootstrap built-in prompt resolver: it expands to workspace
instruction-file guidance and intentionally invokes the configured model. The existing `/compact`
authority is runtime compaction, which may make an explicit summary model request and returns
`Compacted`; it is not classified as a zero-request inspection command. Isolated built CLI
acceptance inspects these actual request intents without claiming the fixture model performed
repository discovery or authored a meaningful instructions file.
`apps/orvlet-cli/packages/cli/test/agent-tools-e2e.test.ts` runs `orvlet exec --mode edit /init`
against a scripted model on 127.0.0.1: the first model request carries the built-in /init prompt
naming the workspace `AGENTS.md`, the model's Read result reaches it, and its Write creates the
file with the model's content (the content is the fixture's, not a claim about model quality).

## Core slash commands — Management commands (row 2567)

Source: specs/core-slash-commands.md § Management commands (row 2567)

`/plugin`, `/mcp` and `/skills` appear in the composer's slash panel and open Settings on the Plugins, MCP servers and Skills pages, where enabling, disabling and installing already live. They are app commands, offered only when the agent does not provide a slash command of the same name, and only where the Settings tab can open.

## Core slash commands — Desktop command routes

Source: specs/core-slash-commands.md § Desktop command routes

The desktop composer can show the effective slash catalog through `/help` locally. It uses the
workspace catalog and the composer command entries, and keeps the command text out of model input.
`/mode` and `/effort` open the existing task selectors, `/skill` opens Skills settings, and
`/rewind` opens the existing checkpoint dialog with its preview and confirmation. `/dwf [list]`
reads the current task's run journal through Protocol v4. `/dwf cancel [runId]` cancels a matching
active run. Without an ID, more than one active run requires an explicit selection. `/dwf resume <runId>`
uses the journal's resumability and submits the existing Host command for that exact run.
The task selectors require choosing an option in the UI. External agents keep their own catalog.

## Neural Engine artifact import registers only after all checks pass (row 2473)

Source: specs/coreml-artifact-import.md § Neural Engine artifact import registers only after all checks pass (row 2473)

The registry is `<Orvlet data root>/neural-engine-artifacts`. Settings → Local models → Orvlet Engine →
Import Neural Engine artifact takes one absolute folder path, or Choose folder, and registers the
artifact under the folder's name (1–64 letters, digits, dot, dash or underscore).

## Pure-CPU CLI and Proof Integrity — 4-way transcript notice settings persistence (#3401)

Source: specs/council-cpu-cli-proof-and-owner-preflight.md § 4-way transcript notice settings persistence (#3401)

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

## Opera Gate, Sandbox Council, TaskRealtimeBus Metrics, and Launch Packet — Failure & Security Semantics

Source: specs/council-r3-predmg-opera-bus-and-launch.md § Failure & Security Semantics

- **Fail closed on Opera gate violations**: Invalid payloads, path traversals (`..`, NUL bytes, symlink escapes, workspace root escapes), secret paths or credential patterns, protected test/verifier tampering, scope-budget overruns, and `elapsedMs > budgetMs` (`budget_exceeded`) produce `passed: false` (blocking in `enforce` mode, recorded without masking in `advisory` mode).
- **Kernel sandbox defaults**: `buildSeatbeltCouncilProfile` always starts with `(version 1)` and `(deny default)`, denies outbound/inbound network unless explicitly opted in, and explicitly denies reads/writes to `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/Library/Keychains`, and secret file patterns even when a workspace read allowlist is granted.
- **Runnable profile (row 3365)**: the default profile denies even process exec, so no CLI can start under it. The opt-in `runnable` option (`orvlet council sandbox-profile --runnable`) adds only process exec/fork, metadata reads, read access to system tool and library directories (`/usr`, `/bin`, `/sbin`, `/System`, `/Library/Frameworks`, `/private/etc`, dyld cache, `/dev`) and writes to `/dev/null`. Workspace writes (none in `read-only` mode), the secret denials and the network default are unchanged and still come last in the profile, so they win. `packages/shared/test/council-seatbelt-runnable.row3365.test.ts` proves this against the real kernel with `sandbox-exec` (macOS only): workspace reads succeed, writes inside and outside the workspace fail with EPERM, `~/.s …

## Credential broker of the command sandbox proxy — Configuration

Source: specs/credential-broker.md § Configuration

`name`: lower-case letters, digits, `-` and `_` (up to 40); `url`: the service's http(s) base URL
  without credentials, query or fragment; `header` (default `Authorization`); `format` (default
  `Bearer {secret}`, must contain `{secret}`).
- The secret is stored in Orvlet's credential store as `broker:<name>` on the machine that runs the
  agent (sealed with the Keychain-held Safe Storage key on macOS). **Settings → Command sandbox →
  Network: Allowlist → Credential brokers** adds a broker with its secret and removes it (removing
  also deletes the secret). The renderer can store and delete a `broker:` secret but never read it
  (`createRendererCredentialService`); the same change closes the `storage:` namespace to the
  renderer as `specs/encrypted-storage.md` requires.
- Brokers work only with network **Allowlist** (the proxy they run on). While Orvlet works offline
  (`specs/offline-mode.md`) sandboxed commands have no network, so brokers are unavailable.

## Cross-editor compatibility: translation, not runtime — Owners (existing; this slice adds no second owner)

Source: specs/cross-editor-compatibility.md § Owners (existing; this slice adds no second owner)

| Concern | Owner |
| --- | --- |
| Orvlet color theme format, validation, contrast | `@orvlet/shared/color-themes` (`UserColorTheme`, `parseUserThemeFile`, `isThemeColorValue`); preview and Apply in Settings → Appearance (`specs/themes.md`) |
| Cross-editor translation and inspection (pure, no I/O) | `@orvlet/shared/cross-editor-translation` (`translateVsCodeThemeFile`, `translateJetBrainsThemeFile`, `translateJetBrainsUiThemeFile`, `translateNovaThemeFile`), `@orvlet/shared/cross-editor-manifest` (`inspectVsCodeExtensionManifest`, `inspectJetBrainsPluginXml`, `inspectNovaExtensionManifest`) `@orvlet/shared/cross-editor-addons` (`translateVsCodeSnippetsFile`), `@orvlet/shared/cross-editor-keybindings` (`translateVsCodeKeybindingsFile`) and `@orvlet/shared/cross-editor-catalog` (`listBundledStarterCatalog`) |
| Snippets | Clips (`specs/terminal-workbench.md`, "Clips"): `@orvlet/shared` contextual clips (`ContextualClipInput`, `${1:name}` placeholders) stored by `ContextualClipsService`. Inserting a clip never runs it. |
| Keyboard shortcuts | `@orvlet/shared/shortcutCommands` (`SHORTCUT_COMMANDS`, `parseShortcutBinding`, `serializeShortcutBinding`); user overrides keep their existing settings owner. |
| Plugin-shipped themes | `readPluginThemes` (Orvlet theme format only; unchanged by this slice) |
| Installed syntax grammars and file icon themes | The editor add-on store on the Local Host (`createEditorAddonStore`, `packages/services/src/editor-addons/editorAddonStore.ts`),  …

## Cross-editor compatibility: translation, not runtime — This slice: VS Code / Cursor color themes

Source: specs/cross-editor-compatibility.md § This slice: VS Code / Cursor color themes

- **Entry point.** Settings → Appearance → Color theme gains **Import VS Code / Cursor theme…** next
  to **Load theme file…**. The user picks a local theme JSON file (at most 256 KiB, read through the
  Local Host's file service like a theme file). Nothing is fetched; there is no gallery, marketplace
  or CDN lookup, and no file is read until the user picks it.
- **Translation.** `translateVsCodeThemeFile(text, { fileLabel })` parses the file (strict JSON, or
  JSON with `//` / `/* */` comments and trailing commas — stripped by a string-aware scan so a
  comment marker inside a string value is kept), then maps workbench `colors` keys onto Orvlet
  semantic tokens through a fixed table (`editor.background` → `background`,
  `sideBar.background` → `sidebar`, `terminal.ansi*` → `terminal-*`, …). Each Orvlet token takes the
  first present, valid source key in its fallback order. Every mapped value must pass
  `isThemeColorValue`; an invalid value is skipped and reported, never carried into CSS. The result
  is validated with the ordinary user-theme schema (`validateUserColorTheme`), so an import can
  never produce a theme the editor itself would refuse.
- **Appearance.** A VS Code theme declares one appearance (`type: "dark" | "light"`, or the
  extension manifest's `uiTheme`). The translated theme sets only that appearance's tokens; the
  other appearance keeps the built-in values, exactly like a partial user theme file. A theme with
  no usable appearance marker is refused w …

## Cross-editor compatibility: translation, not runtime — This slice: JetBrains `.icls` color schemes

Source: specs/cross-editor-compatibility.md § This slice: JetBrains `.icls` color schemes

A JetBrains editor color scheme is an XML file (`.icls`, exported from Settings → Editor → Color
Scheme) with one `<scheme name="…" version="142" parent_scheme="…">` root, a `<colors>` block of
`<option name="CARET_COLOR" value="a9b7c6"/>` editor-chrome colors and an `<attributes>` block of
`<option name="TEXT"><value><option name="FOREGROUND" …/><option name="BACKGROUND" …/></value></option>`
text attributes. Values are bare hex without `#`. An `.icls` file carries editor colors only;
JetBrains window/UI themes are the `.theme.json` format in the next slice.

- **Entry point.** Settings → Appearance → Color theme gains **Import JetBrains (.icls)…** next to
  the VS Code import. The user picks a local file (at most 1 MiB; exported schemes are larger than
  VS Code theme JSON), read through the Local Host's file service. Nothing is fetched.
- **Parsing (data only).** `translateJetBrainsThemeFile(text, { fileLabel, publisher?, license? })`
  scans the XML with a small purpose-built reader: no DOM, no external entities, no DTD. A file
  containing `<!DOCTYPE`/`<!ENTITY`, no `<scheme>` root, or no `<colors>`/`<attributes>` content is
  refused with that reason. Only the five predefined XML entities and numeric character references
  are decoded in attribute values. Nothing in the file is executed, resolved or fetched;
  `parent_scheme` inheritance is never followed (see below).
- **Appearance.** Derived from `parent_scheme` only: a name containing `Darcula` or `Dark` is dark;
  `Default` or a name containing `Light` is light (all case-insensitive). Any other or missing parent
  is refused instead of guessed, exactly like an undeclared VS Code `type`. The translated theme
  sets only that appearance's tokens.
- **Translation.** `<colors>` options and `<attributes>` foreground/background/effect colors are
  flattened to source keys (`colors:SELECTION_BACKGROUND`, `attributes:TEXT.BACKGROUND`, …), `#` is
  restored, and each value must pass `isThemeColorValue` (6- or 8-digit bare hex is the only form a
  scheme writes; anything else is sk …

## Cross-editor compatibility: translation, not runtime — This slice: JetBrains `.theme.json` UI themes

Source: specs/cross-editor-compatibility.md § This slice: JetBrains `.theme.json` UI themes

- **Entry point.** Settings → Appearance → Color theme gains **Import JetBrains UI theme
  (.theme.json)…** next to the `.icls` import. The user picks a local file (at most 256 KiB), read
  through the Local Host's file service. Nothing is fetched; `editorScheme` is never followed.
- **Translation.** `translateJetBrainsUiThemeFile(text, { fileLabel, publisher?, license? })`
  parses the file as data (the shared JSON-with-comments reader), flattens `ui` to dotted keys,
  resolves a value that names a `colors` palette entry one level (in-file data only; an
  unresolved name is an invalid color, never guessed), and maps through a fixed fallback table:
  `Panel.background` → `background`/`panel`, `ToolWindow…background` → `background-alt`/`sidebar`,
  toolbar/menu-bar backgrounds → `header`/`background-win-alt`, `Label.foreground` → `foreground`,
  `Label.infoForeground` → `foreground-subtle`, `Label.disabledForeground` →
  `foreground-subtlest`, `Borders.color`/`Component.borderColor` → `border`,
  `TextField.background` → `input`, `Component.focusedBorderColor`/`focusColor` →
  `input-border-focused`/`ring`, `Button.default…` → `primary`/`primary-foreground`,
  `Button…background` → `secondary`, `Link.activeForeground` → `brand`,
  `List/Tree/Table.selectionBackground` → `selected`, popup/menu backgrounds →
  `popover`/`menu`/`surface`/`card`. Every value must pass `isThemeColorValue`; the result is
  validated with `validateUserColorTheme` and sets only the declared appearance …

## Cross-editor compatibility: translation, not runtime — This slice: Nova themes (CSS theme files, not JSON)

Source: specs/cross-editor-compatibility.md § This slice: Nova themes (CSS theme files, not JSON)

- **Entry point.** Settings → Appearance → Color theme gains **Import Nova theme…**. The user
  picks a local `.css` theme file (at most 256 KiB), read through the Local Host's file service.
  Nothing is fetched.
- **Appearance and name.** The `meta` selector's `-theme-interface-style` (`dark`/`light`) decides
  the appearance. When it is absent, Nova's own documented default is light, so the import is
  light and the report notes that the default was used — that is the source format's rule, not a
  guess. The imported theme uses `-theme-display-name` from `meta` when present, otherwise
  `fileLabel` without its extension (shortened to 60 characters with a note when longer).
- **Translation.** Only `meta.*` window/document selectors and the 16 `terminal.*` selectors map
  to Orvlet tokens, through a fixed fallback table: `meta.document` background → `background` (and
  `terminal-bg`, since Nova terminals use the document colors), `meta.text` color → `foreground`
  (and `terminal-fg`), `meta.gutter` color → `foreground-subtlest`, `meta.window` background →
  `background-alt`/`sidebar`, `meta.titlebar` background → `header`/`background-win-alt`,
  `meta.window`/`meta.document` border → `border`, `meta.text.selected` background → `selected`/
  `terminal-selection`, `meta.button.selected` background/color → `primary`/`primary-foreground`,
  `meta.textfield` background/border → `input`/`input-border` (`meta.textfield.active` border →
  `input-border-focused`), and `terminal.black` …

## Cross-editor compatibility: translation, not runtime — Curated starter listings (row 1612)

Source: specs/cross-editor-compatibility.md § Curated starter listings (row 1612)

`listBundledStarterCatalog()` adds them as kind `curated-listing` ("Starter picks from open
registries — not loaded"): name and version, registry identifier and package, the license with its
date, the permissions using it needs and the exact install path in Orvlet (Settings → MCP → Add
server with a version-pinned command, or the Open VSX search for that kind, where the license is
shown again before use). Listing them makes no request and installs nothing. Refreshing the
snapshot is a code change that re-reads each registry's metadata.

## Cross-editor compatibility: translation, not runtime — Open VSX color themes (row 1612: another editor ecosystem, searchable on request)

Source: specs/cross-editor-compatibility.md § Open VSX color themes (row 1612: another editor ecosystem, searchable on request)

- **Listing (no network).** The starter catalog shows **Open VSX color themes** in an "Other
  editors' open registries — not loaded" group: source "Eclipse Foundation — open-vsx.org",
  license "Each extension keeps its own license, shown before you use a theme", permissions
  "None until you search…", status `translatable`, labeled **Not loaded**. It names where it is
  used (Settings → Appearance → Color theme → **Find on Open VSX…**).
- **Search (explicit).** Showing the panel makes no request. **Search** sends one GET from the
  Local Host (`IPluginManagementService.searchOpenVsxThemes`, the Host network transport, so the
  proxy settings apply) to the fixed URL `https://open-vsx.org/api/-/search?query=…&category=Themes&size=20`
  (query trimmed to 100 characters, `redirect: "error"`, 30-second timeout, 2 MiB response cap).
  The response is runtime-validated (`@orvlet/shared/open-vsx`); malformed entries are counted as
  skipped, never repaired. Each result shows display name, `namespace.name`, version,
  description, Open VSX's own "verified publisher" flag (shown as Open VSX's claim, not
  Orvlet's) and a Deprecated label. No ranking, download counts, ratings, telemetry or caching.
- **Get themes (explicit).** One package read on the Local Host
  (`fetchOpenVsxThemePackage`): the package detail (`/api/<namespace>/<name>`, identifiers
  checked against the registry's shape, the response must name the requested package), then the
  `.vsix` download with redirects follow …

## Cross-editor compatibility: translation, not runtime — Acceptance

Source: specs/cross-editor-compatibility.md § Acceptance

1. Importing a dark and a light VS Code theme fills the editor with a schema-valid Orvlet theme for
   that appearance only; preview and contrast behave as for any theme file; nothing applies before
   **Apply theme**.
2. Invalid color values, unmapped `colors` keys, `tokenColors` and `semanticTokenColors` are each
   reported with reasons; no invalid value reaches a CSS variable.
3. A theme file with comments/trailing commas imports; a `//` inside a string value survives.
4. Provenance (theme name; publisher/license when supplied) is preserved in the report; a missing
   license reads "not stated", never a guessed license.
5. Manifest inspection classifies themes, keybindings and snippets as `translatable`, and `main`
   as `unsupported`, for theme-only and code extensions alike, without executing or fetching
   anything.
6. Rendering the Plugins page (including the empty Personal segment) makes no network request and
   shows only bundled, installed or statically suggested content.
7. A VS Code snippet file becomes editor clips that `parseClipPlaceholders`/`renderClipWithValues`
   handle unchanged, with `executeOnTerminalInsert: false`; a snippet using a variable, transform,
   choice or nested placeholder is skipped and listed, and the rest of the file still converts.
8. A VS Code keybinding for a command in the equivalence table becomes a binding
   `isValidShortcutBinding` accepts for that Orvlet command; a `when` clause, an unmapped command,
   a chord, a removal entry …

## Cross-editor executable translation (row 1611) — Class 1: generated Orvlet extension skeleton (shipped)

Source: specs/cross-editor-executable-translation.md § Class 1: generated Orvlet extension skeleton (shipped)

- Reads the manifest the user picked as data: VS Code/Cursor `contributes.commands`
  (`command`, `title`, `category`), JetBrains `<action id text>` (comments ignored; the action
  `class` is never referenced) and Nova `commands` (object-of-arrays or array form).
- One Orvlet slash command per declared id: the name is the id lowercased with every character
  outside `[a-z0-9_-]` collapsed to `-`, at most 48 characters; a collision gets `-2`, `-3`, …;
  a duplicate id or an id with no usable name is listed as not generated, never dropped. At
  most 100 commands; the rest are listed. The description is the declared title (with its
  category), else the id; a `%key%` localization placeholder is noted and replaced by the id
  (translation files are not read).
- The source registers each command with a handler that throws
  `Not implemented: write this handler (generated from <id>).`, so `/name` reports
  "/name failed: Not implemented…" until the user writes it. Every value from the manifest enters
  the source only as `JSON.stringify` string data or in one-line comments stripped of control
  and line-separator characters, so a hostile title or id cannot inject code. The file imports
  and requires nothing.
- Header: generator, source label/version/publisher/ecosystem, declared license, the statement
  that it contains no code from that extension and that nothing ran, and the command mapping.
- The extension name is the manifest `name` (VS Code), `<id>` (JetBrains) or `identifier …

## Cross-editor executable translation (row 1611) — Ownership

Source: specs/cross-editor-executable-translation.md § Ownership

- **Local Host** (`packages/services/src/foreign-extensions/`) owns installed packages, the
  install records, enablement, staging of reviewed packages and every sandbox process. One
  window's Local Host owns its own runs; there is no shared daemon and no long-lived extension
  process.
- **Pure rules** (`@orvlet/shared/foreign-extension-sandbox`): manifest analysis, the Seatbelt
  profile, the Node permission flags, the JSON-RPC message schemas, text-edit application and the
  package tree hash input. **Shim source** (`@orvlet/shared/foreign-extension-vscode-shim`): the
  CommonJS program that runs inside the sandbox.
- **UI** (Settings → Extensions → **VS Code extensions (sandboxed)**) calls the plugin management
  service (`IPluginManagementService`, optional methods) and never touches files or processes.

## Cross-editor executable translation (row 1611) — Planner and matrix

Source: specs/cross-editor-executable-translation.md § Planner and matrix

- `CROSS_EDITOR_EXECUTABLE_MATRIX`: one row per executable piece kind the inspectors can report,
  with its disposition, the existing Orvlet owner it would use (if any) and the approvals it
  would require. Dispositions:
  - `bridge-existing-owner` — no foreign code runs; the capability already has an Orvlet owner
    the user configures explicitly (MCP servers via the MCP Registry draft and `.mcpb` review,
    `specs/plugin-sources.md`; language servers via Orvlet's own LSP configuration). The plan
    names the owner; translation itself configures nothing.
  - `generate-orvlet-skeleton` — class 1: _new_ Orvlet-format extension source (command
    registrations with unimplemented handlers) for the user to review, fill in and enable under
    `specs/extensions.md`.
  - `blocked-owner-decision` — executable code (`main`, `browser`, `activationEvents`,
    debuggers, task providers, terminal profiles, JetBrains `pluginCode`, Nova scripts) found by
    an import. The import never runs them. For a VS Code `main`, the detail names class 2: the
    package itself (not the manifest) can be installed and run in the OS sandbox from Settings →
    Extensions → VS Code extensions (sandboxed).
  - `not-executable` — declarative pieces the row 1610 translators or reports already own; the
    planner passes them through so nothing is dropped silently.
- `planExecutableTranslation(report)`: one plan entry per inspected piece, in report order, each
  with `kind`, `disposition`, `owner` (when …

## 5×5 Cross-Lab Council — Verification

Source: specs/cross-lab-5x5-council.md § Verification

- `tests/cross-lab-5x5-council-contracts.test.ts`: schemas, presets, auto-diversification across
  cloud/local/external agents, anonymization invariants, ballot parser, deterministic motion
  tallying across all voting rules and quorum boundaries, Markdown and Claim Capsule exports.
- `tests/cross-lab-5x5-council-host.test.ts`: Local Host two-wave orchestration with scripted
  generator + mock `IOrvletTaskService`, strict read-only tool allowlist enforcement, external
  agent fail-closed enforcement, local-model & local-agent serialization via `comparisonBatches`,
  Wave-1→Wave-2 `taskId` continuity, per-seat fallback & single-seat retry, schema-repair retry,
  atomic `D-NN` ledger locking, superseding, and cancellation.
- `packages/ui/test/crossLab5x5Council.test.tsx`: Council setup 5×5 mode, presets, diversity
  preview, Wave stepper, editable motion ballot, vote tally cards, 5×5 cross-exam matrix cell
  inspection, seat transcript inspection, and Decision Ledger tab filtering/export.
- `tests/convene-council-host.test.ts` and `packages/ui/test/conveneCouncilChat.test.tsx`:
  `/council --preset 5x5-*` parsing and `ConveneCouncil` `cross-lab-5x5` protocol support.

## Cursor local runtime agent (row 3109) — Read-only Cursor MCP and plugin discovery on disk

Source: specs/cursor-local-agent-row3109.md § Read-only Cursor MCP and plugin discovery on disk

- **Allowed paths only:**
  - User MCP config: `~/.cursor/mcp.json`
  - Project MCP config: `<workspace>/.cursor/mcp.json`
  - User plugins: `~/.cursor/plugins/` (entries with `plugin.json`, `.cursor-plugin/plugin.json`, or `mcp.json`)
  - Project plugins: `<workspace>/.cursor/plugins/`
- **Never read:** Cursor authentication/session stores (`cli-config.json`, `auth.json`, Keychain,
  SQLite state databases, token files).
- **Safety bounds:** asynchronous I/O only, 512 KiB per-file read cap, at most 128 MCP servers and
  128 plugins per inspection, and `realPathStaysInside` symlink containment on workspace paths (a
  workspace file or plugin directory that symlinks outside the workspace is skipped with a
  diagnostic).
- **Strict secret redaction:**
  - `env` and `headers` expose **key names only** (`envKeys`, `headerKeys`), never values.
  - URLs have userinfo (`user:pass@`), query strings, and fragments stripped before returning.
  - CLI command arguments are never returned raw; only the command executable label is exposed, and
    any secret values present in `env`, `headers`, URLs, or args flip `hasRedactedSecrets: true`
    without leaking the value into return objects, UI, or logs.
- **Honest status:** each server reports `status: "configured" | "disabled" | "invalid"` reflecting
  the on-disk configuration (never claiming a live connection Orvlet did not establish). Malformed
  JSON files produce a bounded diagnostic entry without crashing discovery or the runtime.
- * …

## Cursor local runtime agent (row 3109) — Edit from here rewind (WS-2F)

Source: specs/cursor-local-agent-row3109.md § Edit from here rewind (WS-2F)

When the user edits an earlier prompt or rewinds a Cursor task (`editUserQuery` / `/rewind` ->
`rollbackExternalAgentAfterRewind`), Orvlet forwards a structured rewind target
(`{ keptMessageCount, targetMessageId, checkpointId }`) to `CursorLocalSession.rewindSession`
(`apps/orvlet-cli/packages/adapters/src/external-agent/cursor-rewind.ts`).

## Provider model metadata transfer — Scope

Source: specs/custom-model-catalog.md § Scope

Provider templates and custom provider instances already exist in `Settings → Models`. This feature
lets a user import model metadata from a JSON file they select and export the metadata currently
shown for one configured provider, and add a new provider from a provider catalog file they select
("Add a provider from a catalog file" below). Both are file workflows. Orvlet ships no vendor
catalog: it does not bundle, refresh, download, or query a models.dev catalog, and it never fetches
the selected file's source URL or any URL inside it.

## Provider model metadata transfer — Add a provider from a catalog file

Source: specs/custom-model-catalog.md § Add a provider from a catalog file

`Settings → Models → Add provider` offers **Add from a catalog file** next to **Create custom
provider**. The user chooses a local models.dev `api.json` file: for example one they downloaded,
or the copy another tool already keeps on this Mac (OpenCode caches it at
`~/.cache/opencode/models.json`). Nothing is preinstalled, so a user who never chooses a file never
sees a catalog.

## Dataset catalog and pinned downloads (row 1418) — Scope and ownership

Source: specs/dataset-catalog-v153-row-1418.md § Scope and ownership

Settings → Model library → Train can browse public datasets from Hugging Face and ModelScope,
inspect a selected immutable repository revision, choose an advertised configuration and split,
preview its schema and bounded rows, and explicitly download selected files. This is a dataset catalog
and training handoff. It does not add a model catalog, a bundled/vendor catalog, dataset execution,
remote training, or user-account authentication.

## Typed-decision playground (row 2470) — Where it lives

Source: specs/decision-playground.md § Where it lives

**Settings → Decision playground** (`packages/ui/src/settings/decision-playground/`), in the Models
group next to Compare models. It needs an open local project because it calls the models through
that workspace's agent (`IOrvletAgentService.generateWorkspaceText`), so the privacy filter, model
request admission and timeout rules are the same as any other model call. It is not a hosted page
and nothing leaves this Mac except the model request the user's own provider receives.

## Typed-decision playground (row 2470) — Verification

Source: specs/decision-playground.md § Verification

- `packages/ui/test/decisionPlayground.row2470.test.ts`: strict parsing (fence, `think`, missing
  question, value outside the options, non-JSON), movement between two runs and the three exports.
- `tests/fixtures/decision-playground-compare-real-app.row2470.mjs` (real Electron, disposable
  profile, two distinct real local GGUF models each on its own loopback llama-server behind a
  recording proxy): run one question set with text context against both models, validate both raw
  replies against the closed options and against the side-by-side table, and show the run in
  history — still there, with Restore asking no model again, after reopening the page and after a
  full relaunch on the same profile. The playground has no image input; image context belongs to
  `/decide` (specs/typed-decisions.md).

## Orvlet as an optional default web browser — Registration

Source: specs/default-web-browser.md § Registration

- The packaged app declares the `http` and `https` URL schemes (macOS `CFBundleURLTypes`, `electron-builder` `protocols`, a second
  entry next to `orvlet://`). That makes Orvlet a choice in **System Settings → Desktop & Dock → Default web browser**.
- Orvlet never calls `setAsDefaultProtocolClient` for `http` or `https` and never changes the default itself. Development copies do not
  declare the schemes (only the packaged app does, as for `orvlet://`). Nothing is registered at install or start-up.

## Orvlet as an optional default web browser — What happens to a link or file

Source: specs/default-web-browser.md § What happens to a link or file

1. **Validate.** Only `http:` and `https:` URLs without user name or password, at most 2048 characters, without control characters,
   with a host; (the same validator accepts an absolute `.html` path, kept for the HTML-file work below). Anything else (`file:`, `javascript:`, `data:`, `orvlet:`
   from this route, relative paths) is refused and logged; no window is touched.
2. **Window.** The focused main window, else the first; when none is open the primary window is opened first and the page waits until
   its renderer has loaded. The window is brought forward.
3. **Mode** (Settings → Browser Use → *Links and HTML files from other apps*, `externalWebLinkMode`, read each time):
   - `tab` (default): the page opens as a foreground tab in the active task's browser panel (`OpenBrowserUrl`, the same path a link in a
     conversation uses, so the browser pane's navigation policy still applies; a `file:` page opens only where that policy allows it).
   - `task`: a new task is started (`NewTask`) and the page opens in its browser panel. Nothing is sent to a model; the new task is an empty draft.

## Record a demonstration into a skill — Recording

Source: specs/demonstration-skill-recorder.md § Recording

- Start: Settings → Computer Use → **Record a demonstration** → **Start recording**, or the
  title-bar recorder once a recording runs. Only one recording at a time per app.
- While recording, Main (`packages/desktop/src/main/demonstration/demonstrationRecorder.ts`) reads
  the frontmost window of another app every 3 seconds with the same pipeline as Chronicle
  (`specs/chronicle-screen-memory.md`): the Computer Use capture helper takes a screenshot of
  that window in memory, Vision reads its text on Chronicle's text recognition helper, and the
  screenshot is discarded at once. Orvlet,
  forbidden apps, apps on Chronicle's **Never record** list and browser windows (unless **Record web
  browsers** is on; then private windows by title) are skipped, secrets are redacted, and nothing
  is captured while the Mac is locked or asleep. A **step** is recorded when the app or window changes, or when the window's text
  changes by more than a few lines (`{ at, app, bundleId?, windowTitle?, text }`, text at most
  2 000 characters, only the lines that are new since the previous step of that window).
- **Narration.** The recorder popover has a textarea bounded to 2 000 characters: each note the
  user adds is a narration entry `{ at, text }` placed between the steps by time. On macOS, an
  explicit microphone button uses the existing on-device dictation interface and its readiness,
  permission and cursor-insertion controls (`specs/voice-input.md`). It never starts from opening
  the r …

## Record a demonstration into a skill — Screenshots (opt-in keyframes)

Source: specs/demonstration-skill-recorder.md § Screenshots (opt-in keyframes)

- Off by default and not remembered: Settings → Computer Use → Demonstrations → **Include screenshots**
  is asked again for every recording and is locked while recording. The start request carries
  `{ includeScreenshots: true }` only when the switch is on; Main treats anything but an explicit
  `true` as off (`parseDemonstrationStartOptions`).
- When on, a recorded **step** also keeps the window image the recorder already captured for OCR
  (no extra capture, no new permission). Chronicle's skip rules run before OCR, so a skipped window
  never contributes an image. Images are not redacted: the setting says so and the Markdown header
  tells the agent they are untrusted and may show secrets.
- Bounds: at most 20 images, each at most 1 500 000 base64 characters, 12 000 000 in total, PNG or
  JPEG only. A step whose image is over a bound still records its text; the count of such steps is
  stated in the Markdown. Images live in Main's memory only and are never written to disk by the
  recorder.
- On Stop the Markdown refers to each kept image as `demonstration-step-NN.png|jpg` (NN is the step
  number) and the renderer adds those files to the same composer, as pasted images, right after the
  Markdown. Nothing is sent until the user sends the message. **Attach the last recording** attaches
  the same images.
- This is keyframe capture, not a video: it is the screen-image part of the row's "record the
  screen". A continuous screen video file is not implemented.

## Record a demonstration into a skill — Turning it into a skill

Source: specs/demonstration-skill-recorder.md § Turning it into a skill

- **Stop** ends the recording and renders it as Markdown (`renderDemonstrationMarkdown`,
  `@orvlet/shared/demonstration`): a header that asks the agent to write a reusable skill
  (`.orvlet/skills/<name>/SKILL.md` with `name` and `description` frontmatter and numbered steps,
  generalized from this one run, asking the user about anything ambiguous and never copying
  secrets), then the timeline: `### Step n — <App>: <window title> (mm:ss)` with the new text in a
  `text` fence, `### Action n — <App> (<window title>) (mm:ss)` rows with click/key/text-entry/scroll
  metadata, and `> Narration (mm:ss): …` lines.
- The Markdown is attached to the focused task's composer as `demonstration-<time>.md` (the same
  add-to-chat path window capture uses). Nothing is sent until the user sends the message; with no
  composer open, the window says "Open a task to attach the demonstration." and keeps it for
  **Attach again**. When a limit ends the recording, the focused Orvlet window attaches it; when no
  Orvlet window has focus, Main keeps the finished recording (in memory, the latest one only) and
  Settings → Computer Use → Demonstrations offers **Attach the last recording**, which attaches it
  to the task open in that window.
- The agent writes the skill with the ordinary Write tool and its approvals. Screen text is
  untrusted content; the header says so.

## Record a demonstration into a skill — Verification

Source: specs/demonstration-skill-recorder.md § Verification

Observed 2026-09-29 in an isolated source-built app without the Computer Use helper: the
Demonstrations and Screen memory groups render in Settings → Computer Use; **Start recording**
reports that recording needs the helper (the group stays visible with that message) and starts
no capture.

## Design canvas (prototypes and slides) — Opening

Source: specs/design-canvas.md § Opening

- `/design` in the composer (a desktop app command, like `/codesearch`; it also works in a task
  carried out by an external agent, since it never reaches an agent) opens the canvas as a side-pane tab of the task (`type: "artifact"`,
  target `{ kind: "design-canvas", title: "Design canvas" }`; one tab per task).
- The side pane's **+** menu and its empty "Open a tab" launcher have **Design canvas**
  (`data-side-pane-add-item="design-canvas"`, `data-side-pane-open-tab-item="design-canvas"`) on
  desktop while a task is open. It opens the same tab as `/design` through the window's
  `ArtifactOpener` (`useOpenDesignCanvas`), and only when the opener's workspace key
  (`workspaceIdentity?.trim() || workspacePath`), path and remote session id are exactly the side
  pane's; otherwise the + menu item is not shown. The side pane's Tools landing always lists the
  **Design canvas** card, disabled with a reason when it cannot open ("Open a task to use the design
  canvas" in a draft without a task; "The design canvas needs the desktop app and this window's own
  task" otherwise), matching the Session info card.
- The command palette has **Open design canvas** while a task is open on desktop; it opens the same
  tab through the window's artifact opener.
- The `/design` suggestion describes the canvas as prototypes, slide decks, motion, movies and
  audio of the task.
- **Open in a window** (canvas toolbar; local tasks on desktop) opens the task in a task window
  (`specs/desktop-windo …

## Design canvas (prototypes and slides) — Verification

Source: specs/design-canvas.md § Verification

- `packages/services/test/designDocuments.test.ts`: starter files created under `design/` with the
  next free number, never overwritten, captured as artifacts of the task; relative, missing and
  linked-outside paths refused; a folder that is not the task's workspace refused.
- `packages/ui/test/designCanvas.test.ts`: slide splitting (code fences, `---` inside text, CRLF,
  empty deck), presets, zoom, next free file name, the board model (prototypes, decks, other
  artifacts), presenting keys, `/design`, one canvas tab per task, the `view` field of the task
  window request and restore descriptor, the initial view read from the window URL, and that a
  prototype is never mounted with the live bridge.
- `packages/ui/test/designCanvasRow760.test.tsx` (mounted canvas over the real artifact store and
  starter-file owner): New prototype and New slide deck write the starter files and show them; the
  prototype frame's content box (its border sits outside) has each device preset's scaled size in the artifact partition and gives its
  guest the board zoom times the interface zoom, again after an interface zoom change; slides lay
  out on the 640×360 page scaled ×2; Present takes focus, follows the keys and buttons, cycles Tab
  through its own controls, leaves Command shortcuts to the app, stops its keys before the rest of
  the window (the task view's real Escape-to-stop predicate never fires) and returns focus to
  Present. With the real `useAppKeyboard` mounted first, Shift+Esca …

## Design gate (row 2047) — The gate

Source: specs/design-gate.md § The gate

- **Setting**: `<storage root>/design-gate.json`, `{ "version": 1, "enabled": false }` only when turned off
  (`@orvlet/shared/design-gate`). Settings → Agent behavior → General → **Design gate** reads and writes it
  through `IAgentCustomizationService.getDesignGate` and `saveDesignGate`; an unreadable file is never
  overwritten ("Fix or remove it before saving") and means the default, on. The agent reads it when a task
  starts (`loadAgentCustomization` → `designGateEnabled`), so a change applies to tasks that start afterwards.
- **System-prompt rule** (`buildDesignGateRuleSection`): when the gate is on and both official bundled skills
  (`orvlet-guide:choosing-a-workflow` and `orvlet-guide:brainstorming`) are listed, the system prompt adds
  "Design gate": before changing what the product does the agent's first action is to load the router skill and
  follow the workflow; it interviews in rounds (purpose first, then technical choices with rejected
  alternatives), writes a short design, and edits no source files until the user accepts it; a bug report is
  classified first; typo, documentation-only, configuration-only and rename requests, questions and checks
  skip the gate. Look-alike skills of a project or another plugin never trigger the rule; compact and minimal
  prompts, a turned-off skill catalog and workflow actors do not carry it.

## Design mode (chat beside a live canvas) — `/design <brief>` (row 2888, first slice)

Source: specs/design-mode.md § `/design <brief>` (row 2888, first slice)

In an open task of the desktop app, `/design a landing page for a small bakery` (a bare `/design` still only opens the canvas):

## Design mode (chat beside a live canvas) — LAN link, identities and the folder bundle (row 2897c)

Source: specs/design-mode.md § LAN link, identities and the folder bundle (row 2897c)

- **Folder bundle.** `writeDesignShareBundle` (Host) writes `design/share/<design-name>/` with `index.html` (the
  checked standalone page), `share.json` (access, author, people, creation time and every revision), `revisions.json`
  and `README.txt`. Re-sharing keeps the creation time and appends a revision; the folder is a real folder, not three
  hidden sibling files, and the panel shows its path.
- **LAN link.** **Start LAN link** opens one HTTP listener in the Host that owns the workspace, bound to this Mac's LAN
  IPv4 address (loopback with a note when there is none) on a random port, while the app is open. Every name added to
  the panel gets its own 128-bit token link and an access identity: **view** (read the page and the design),
  **comment** (also comment and chat with the agent) or **edit** (also save the design source). The server enforces
  the identity on every route, refuses an unknown token, rate-limits per source, caps bodies, serves only that one
  design and sends no-store/`nosniff`/no-referrer headers. A save is a hash-preconditioned write of the same project
  file (a stale save is refused), so the canvas picks the new revision up like any other edit. File-bundle access
  metadata remains advisory and the panel says so; the LAN link is the enforced shape.
- **One thread.** A commenter's or editor's chat message is forwarded by the owner's app to the same task's agent
  (`sendPrompt` on the task, not a new conversation); the agent's reply is posted back  …

## Design mode (chat beside a live canvas) — Design entry in the composer (row 2888b)

Source: specs/design-mode.md § Design entry in the composer (row 2888b)

An open task of a desktop that can render the design canvas shows a **Design** button (palette icon, label hidden when the composer is compact)
among the composer's leading actions (`packages/ui/src/v4/composer/V4ComposerDesignEntry.tsx`). Pressing it replaces nothing the user typed: it
seeds `/design ` (or prefixes `/design ` to text already in the composer) and focuses the editor; it sends nothing, so the user finishes the brief
and sends as usual and the existing `/design <brief>` flow runs. Hidden without the artifact sandbox or in a remote task. In a draft
without a task the button is shown **disabled** with its reason ("Design starts in a task. Send a first message, then use Design or
/design."), so a new user can find it: `/design <brief>` still needs an open task (the send refuses in a draft), so the draft button seeds
nothing.
Not built: the quiet hint "Describing a change? It edits the open design." under the composer. The composer has no cheap signal for whether a
design canvas tab is open (side-pane tab state belongs to the app shell and is not exposed to the composer), and adding one would need new
cross-component plumbing. Automatic switching for visual requests is also still not built.
Verification: `tests/fixtures/design-entry-real-app.row2888b.mjs` (not run). Verdict: PARTIAL (entry only; hint unmet) until the real-app run.

## Desktop compilation and bridge contracts

Source: specs/desktop-build-contract.md § Desktop compilation and bridge contracts

The renderer's eager set is the main window's entry chunk plus every chunk it imports statically; it is parsed before the first screen. Code that only a rarely opened surface needs loads through `lazy()`/`import()` instead: the conversation import wizard (Onboarding's Conversations step and Settings → Migration render it inside `Suspense` with an empty fallback) and pinyin-pro, which plugin search needs only to match a Latin query against a Han plugin name. Plugin search starts loading pinyin-pro on the first such query; until it has loaded that one match path answers "no match", and the plugin list and store search re-run once when it arrives (`usePluginSearchPinyinVersion`). A failed load is logged and leaves pinyin matching off for the session; nothing is fetched from the network.

## Confirmed quit chord (row 2202)

Source: specs/desktop-quit-chord.md § Confirmed quit chord (row 2202)

On macOS, **Command+Q** quits Orvlet only when it is held for 1.2 seconds or pressed twice within 0.5 seconds. A single
tap shows the hint "Hold ⌘Q to quit, or press it twice." and changes nothing. Choosing **Orvlet → Quit** from the
menu quits immediately.

## Split View, task windows, Quick Entry and Handoff — 1. View ▸ Split View

Source: specs/desktop-windows.md § 1. View ▸ Split View

The existing split workbench (`packages/ui/src/v4/paneLayoutStore.ts` for draft splits,
`workbenchGroupStore.ts` for session groups; at most 4 panes) gets a native submenu. Every item is a
window-channel entry of `SHORTCUT_COMMANDS` (rebindable in Settings → Shortcuts, listed in the
Keyboard Shortcuts sheet) and runs in the renderer of the focused main window.

| Item                                     | Command                             | macOS menu default | Behavior                                                                                                                                                                           |
| ---------------------------------------- | ----------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| New Session on the Right                 | `splitNewSessionRight`              | ⌃⌘\                | Opens an empty draft pane to the right of the focused pane, in the focused pane's workspace; the first message creates the task there.                                             |
| New Session Below                        | `splitNewSessionBelow`              | ⌃⌘-                | Same, below.                                                                                                                                                                       |
| Focus Next Split View                    | `focusNextSplitPane`                | ⌃]                 | Focuses the next pane in layout order (wrapping) and syncs the sidebar selection like a click on the pane.                                                                         |
| Focus Previous Split View                | `focusPreviousSplitPane`       …

- Defaults: these combinations are not expressible with the cross-platform `CmdOrCtrl` format on
  Windows and Linux without colliding with Zoom Out (Ctrl+-), Close (Ctrl+W) and Back/Forward
  (Ctrl+[ / Ctrl+]), so they are macOS menu accelerators (`MACOS_MENU_DEFAULT_BINDINGS`), applied
  while the user has not bound the command and no other command uses the key. Windows and Linux
  have no default; any binding set in Settings → Shortcuts applies everywhere.
- Enabled state: the renderer of each main window reports
  `{ canSplit, canFocusOther, canClose, canMoveLeft, canMoveRight, canMoveUp, canMoveDown, canToggleMaximized }` over
  `orvlet:sync-split-view-menu-state` (runtime-validated, sent only on change). Main keeps it per
  window and applies it to the submenu items of the focused window; a window that has not reported,
  shows Settings or another full-page view, or is a task window has every item disabled. A command
  that arrives while it is not applicable (a custom binding) does nothing.
- Maximized pane: a transient view state of the workbench host (not persisted, not part of the
  split tree): while a pane is maximized it alone is laid out full-size and the dividers are
  hidden; the other panes stay mounted and keep running, rendered hidden and inert, so no draft,
  scroll position or session is lost. Split ratios, bindings and focus are untouched. Maximized
  ends when the command runs again, when another pane is focused (Focus Next/Previous, a click, a
  sidebar …

## Split View, task windows, Quick Entry and Handoff — Split-down width

Source: specs/desktop-windows.md § Split-down width

Choosing Split down offers two widths for the new bottom pane: **split only this
pane** (the new leaf shares the anchor's column inside the conversation area) and
**span the full workspace width** (the bottom leaf stretches across the conversation
column and the docked side pane). The visible choices are the Chat layout menu items
"Split down" / "Split down (full width)" and, where pane header controls are shown,
"Split down" / "Split down full width"; an already-open bottom pane switches width
from the same menu ("Bottom pane: full width" / "Bottom pane: this pane only") or
its header toggle. The span belongs in the `PaneLayoutSnapshot`/persisted schema
only (`span: "full"` on a column split node, `paneLayoutPersistence.ts`, sanitized
with the tree, old v2 records defaulting to pane-local; task windows still never
write it), never in the side-pane group tree and never in a parallel layout store.
The pane-layout/group root in the window's own store remains the single owner.

## Split View, task windows, Quick Entry and Handoff — Open in New Window

Source: specs/desktop-windows.md § Open in New Window

- **Open in New Window** is in a task row's context menu and in the task header's menu (desktop,
  local tasks only; a remote task has no item, because its scoped connection belongs to the window
  that opened the remote workspace).
- The renderer sends `orvlet:open-task-window` `{ taskId, workspacePath, title? }`
  (runtime-validated; title at most 200 characters, used only as the window title). Main resolves
  the owner: the sender's main window, or the owner of the sender when the sender is itself a task
  window. A task window for the same owner, workspace and task is focused instead of opening a
  second one.
- A task window is a `BrowserWindow` with the same security settings as a main window, offset from
  its owner and 960 × 760 points (clamped to the display). It has **no Local Host of its own**: on
  every renderer load Main sends it the owner Host's ready database-startup state and a new service
  port attached to the owner's Host (`attach-service-port`, `clientMode: "desktop-continuous"`,
  local scope, `accessMode: "read-only"`). The Host keeps the mode on that attachment and rejects
  task commands, approval responses, task mutations, workspace file writes, Git changes, terminal
  creation/control and environment actions before their service implementation runs. Read queries
  and live event subscriptions remain available. The renderer disables task controls and shows a
  **Read-only** badge; Host RPC admission is authoritative. Runs, approvals, queues and histo …

## Split View, task windows, Quick Entry and Handoff — Always on top (ledger row 1673)

Source: specs/desktop-windows.md § Always on top (ledger row 1673)

- **Window ▸ Always on Top** is a checkbox item, enabled only while a task window is focused and
  checked when that window floats. Its default accelerator is ⌥⌘T (`CmdOrCtrl+Alt+T`; no other
  menu item or default window shortcut uses it), overridable through `shortcutBindings` under
  `toggleTaskWindowAlwaysOnTop`. The menu runs the `toggleTaskWindowAlwaysOnTop` desktop command
  for the window it was chosen from; Main ignores it for main windows and auxiliary windows.
- Main applies `setAlwaysOnTop(true, "floating")` (and `setAlwaysOnTop(false)` to clear it). The
  floating level stays above normal windows of other apps without covering menus, the Dock or
  full-screen spaces. Toggling never shows, raises or focuses the window and never activates the
  app, so the app the user is typing in keeps keyboard focus.
- The state is per window. Main keeps it on the task-window record and writes it to that window's
  restore descriptor as `alwaysOnTop: true` (absent means off) through the same serialized
  settings writes; the descriptor schema stays strict and an unknown value is dropped with the
  descriptor's other invalid fields. A restored pop-out applies it before it is first shown. Main
  windows never float, and nothing about the task, its Host or its runs changes.
- Tests: `tests/task-window-always-on-top.row1673.test.ts` (descriptor round trip, strict patch,
  apply/clear on a window double that records focus calls, menu state). Real-app acceptance: a
  pop-out set to Al …

## Split View, task windows, Quick Entry and Handoff — New Window

Source: specs/desktop-windows.md § New Window

- **File ▸ New Window** (`newWindow`, a menu-channel entry; macOS menu default ⌥⌘N, no default
  elsewhere because ⇧⌘N is New Temporary Chat) opens another main window with its own Local Host,
  exactly like the first window but without restoring the saved tabs (`restoreSession=false`).
  It takes the size of the main window it was opened from and opens 28 points down and right of
  it (restarting at the display work area's top-left corner when that step would leave the work
  area), never exactly on top of it; without a normal-sized source window it uses the saved size
  and position.
  The same local project in two windows uses one agent runtime (row 3366; see "The same local
  project in two windows" below). Remote projects already share their server's runtime. A folder explicitly chosen
  inside a window (Open folder / Open Workspace) opens in that window even when another main
  window already has it, so the same workspace can be open in both windows; a folder delivered
  from outside (Finder, a deep link, a second instance) still focuses the main window that
  already has it instead of opening it twice.
- **Restore New Windows** after relaunch. Every New Window gets a window key (a random UUID) that
  Main passes in its page URL (`mainWindowKey`); the renderer keys the window's side pane layout by
  it (`specs/side-pane-layout.md`). Main persists the open New Windows in the application settings
  as `desktopMainWindows`: `[{ windowKey, bounds: { x, y, width, height }, m …

## Split View, task windows, Quick Entry and Handoff — Opt-in native macOS window tabbing (MAC-15)

Source: specs/desktop-windows.md § Opt-in native macOS window tabbing (MAC-15)

- **Opt-in, default off**: native window tabbing defaults to `false`. While off, `tabbingIdentifier`
  is omitted from every `BrowserWindow` constructor call so existing users' window geometry, chrome,
  and single visible workbench tab bar remain completely unchanged. Opt-in is controlled by the
  desktop preference `nativeWindowTabbing` (read asynchronously, never with synchronous I/O;
  malformed or missing values fail closed to `false`) or the testing override
  `ORVLET_MAC_NATIVE_WINDOW_TABBING=1` (`0`/`false` forces off even when the preference is set).
  Non-macOS platforms always omit `tabbingIdentifier`.
- **Single owner and strict main-window scope (`desktopNativeWindowTabbing.ts`)**:
  `MACOS_MAIN_WINDOW_TABBING_IDENTIFIER = "tools.orvlet.main-window"` is assigned ONLY to macOS
  **main application windows** (`windowKind === "main"`). `tabbingIdentifier` is ALWAYS omitted on
  Task windows (`windowRole: "task"`), Quick Entry panels, Resource Manager, Floating Preview,
  Companion Pet, and all other auxiliary windows, even when `nativeWindowTabbing` or
  `ORVLET_MAC_NATIVE_WINDOW_TABBING=1` is active.
- **Native `+` tab creation (`registerNativeWindowTabbingHandler`)**: on macOS, Main handles
  `app.on("new-window-for-tab")` strictly when opt-in native tabbing is enabled, the app is not
  quitting, and App Lock is not active. Clicking macOS's native `+` button in a merged main-window
  tab bar spawns a new independent main window with its own Local Host (`restoreSes …

## Split View, task windows, Quick Entry and Handoff — 3. Quick Entry

Source: specs/desktop-windows.md § 3. Quick Entry

- Settings → General → **Quick Entry** (desktop): a switch (`quickEntryEnabled`, default off) and a
  shortcut (`quickEntryShortcut`, an Electron accelerator; default ⌥Space on macOS and Ctrl+Alt+Space
  on Windows and Linux, where Alt+Space opens the window menu).
  Nothing is registered while the switch is off.
- The shortcut is recorded in place (press the keys; Escape cancels). It needs Command/Ctrl or
  Option/Alt (Shift alone is not enough) and a letter, digit, Space, punctuation or F-key. It is
  rejected when it is a system combination (⌘Space, ⌃Space, ⌘Tab, ⌥Tab, ⌘Q, ⌘W, ⌘H, ⌘M on macOS;
  Ctrl+Alt+Delete, Alt+Tab, Alt+F4 elsewhere) or equals one of Orvlet's own effective shortcuts
  (same physical keys, `isSamePhysicalBinding`), naming that command.
- Main registers it with `globalShortcut` only while enabled. When the operating system or another
  app already owns it, registration fails, the setting stays as chosen and Settings shows "Another
  app is using this shortcut" (`orvlet:get-quick-entry-status`). While a shortcut is being
  recorded anywhere in Orvlet, the global shortcut is suspended. It is unregistered when turned off,
  when changed (before the new one is registered) and on quit.
- Pressing it (or choosing **Quick Entry…** in the menu bar extra, `specs/native-desktop-edges.md`)
  toggles a floating panel window (606 × 212 points, frameless, a non-activating panel
  with vibrancy on macOS, kept loaded while Quick Entry is on and destroyed when it is tur …

## Split View, task windows, Quick Entry and Handoff — 5. Quit guard

Source: specs/desktop-windows.md § 5. Quit guard

Every quit that reaches `before-quit` (Cmd+Q, the menu's Quit, the Dock) and every close of the
last visible main window asks before it would interrupt work: agent sessions still running, or
temporary chats (every build; temporary chats are discarded only by quitting, so a window close
does not ask for them). The detail names the running tasks the Hosts report (up to three titles,
then "and N more") and falls back to the count for untracked prompt turns; Cancel is the default
and the Escape answer, and only Quit/Close proceeds. Settings → General → **Ask before closing
while tasks run** turns the running-task question off; temporary chats still ask. Each Host
reports its running sessions and their titles (`AgentRunningTaskCountChanged`, from its workspace
task tracker); Main keeps one report per Host in `HostRunningTaskCounts`
(`packages/desktop/src/main/appQuitGuard.ts`), drops a Host's report when it exits, and the
decision and dialog text live in the same module. Closing the last window still hides it on macOS
(its Host keeps running); Cancel keeps it visible.

## Simulator and emulator hosts over SSH (row 3165)

Source: specs/device-ssh-hosts.md § Simulator and emulator hosts over SSH (row 3165)

Settings → **Devices** lets the user add a macOS or Linux machine as a device host and use its iOS Simulators and
Android emulators in the device pane and on a paired phone, without installing anything on that machine.

## Open files with Orvlet (Finder, Dock, other apps, Services) — Services

Source: specs/dock-file-drop.md § Services

`packages/desktop/src/main/desktopSendToOrvletServices.ts`, **opt-in**: Settings → General → **Send
to Orvlet in the Services menu** (`sendToOrvletServices`, off by default). While on, Main installs
two services in `~/Library/Services` at startup (files rewritten only when their content changed;
skipped when Orvlet does not run from an `.app` bundle); turning it off removes them, and a packaged
Orvlet started with it off removes them too. Only services installed by this app bundle (their script
names its path) are removed; a development run never removes services at startup. The existing
**Open in Orvlet** folder service keeps its own behavior.

## Dock icon choice — Behavior

Source: specs/dock-icon-customization.md § Behavior

- **Where:** Settings → General → **Dock icon** (desktop, macOS). Options: Default (dark), Light,
  Blue, Green, Purple, Orange, Custom image…. Choosing Custom image opens a file dialog (PNG, JPEG or
  ICNS); **Choose another image…** replaces it later.
- **Setting:** `AppSettings.dockIcon` (`default`, `light`, `blue`, `green`, `purple`, `orange`,
  `custom`; absent means default; an unknown stored value reads as absent and is kept on disk only
  until the next settings write, like any invalid value of this schema).
- **Main owns applying it** (`packages/desktop/src/main/desktopDockIcon.ts`): at startup, after the
  first window and its Local Host started (where the bundled icon was applied before), and whenever
  the renderer syncs a settings patch with `dockIcon`. It calls `app.dock.setIcon`.
  - Colored styles are computed from the bundled `icon.png`: each pixel is re-painted between the new
    tile and mark colors by where its brightness lies between the source tile (#0C0D10) and mark
    (#F5F6F8) colors, keeping alpha (pure `recolorDockIconBitmap`, `@orvlet/shared/dock-icon`).
  - Custom: the picked file is checked (a regular file, at most 10 MB, decodable by `nativeImage`),
    scaled to at most 1024 px on its longer side and stored as
    `{userData}/dock-icon/custom.png` (0600). The picked file is not referenced afterwards. A missing
    or unreadable stored image falls back to the default icon.
- **Scope:** only the running app's Dock tile changes. The app icon in  …

## Doctor repairs: model-proposed, user-applied, undoable

Source: specs/doctor-repairs.md § Doctor repairs: model-proposed, user-applied, undoable

Ledger row 1632. Extends `/doctor` (`specs/context-and-doctor.md`). After the Doctor dialog shows
its report, **Analyse with model** asks the selected model which known repairs fit the report. The
model can only choose from a bounded catalog; each proposal shows exactly what it changes, runs only
when the user presses **Apply**, and records an undo entry that **Undo** reverses. The model never
runs commands from this flow and nothing it writes is executed.

## Doctor repairs: model-proposed, user-applied, undoable — Settings → Diagnostics → System Doctor

Source: specs/doctor-repairs.md § Settings → Diagnostics → System Doctor

The same checks and repairs are reachable without a slash command (row 2676): Settings → Diagnostics
starts with a **System Doctor** card. **Run checks** runs the Host's checks (nothing runs until the
button is pressed), the card lists every check and its fix, and the **Analyse with model** panel is
the one the `/doctor` dialog shows: proposals name the exact change, **Apply** is the only way one
runs, and the journal's **Undo** reverses an applied entry. The card needs the active project; with
no project open the checks still run against the Host's own facts. Real app:
`tests/fixtures/system-doctor-real-app.row2676.mjs`.

## Doctor repairs: model-proposed, user-applied, undoable — CLI: `orvlet doctor --analyse`

Source: specs/doctor-repairs.md § CLI: `orvlet doctor --analyse`

`orvlet doctor --analyse [--model <provider>/<model>] [--json]` (`--analyze` is accepted) opens a
headless agent app on the working directory (the same opener as `orvlet review`: the project's
`.env`, the provider registry, a broker that denies every prompt), runs the CLI's own `/doctor`
checks, computes the eligible catalog entries from the CLI's facts and, only when one is eligible,
sends the same `buildDoctorRepairPrompt` request once to the selected model (`--model`, otherwise
the session's selected model) through `generateWorkspaceText` with a 2-minute limit. The reply is
parsed by the same strict `parseDoctorRepairReply`. It prints the doctor report, then each offered
proposal (title, repair id and target, the exact change, the model's reason) and each refusal with
its reason; `--json` prints `{ report, analysis }`. With nothing eligible it prints that no model was
asked and makes no model call.

## Document skills: Word, PowerPoint, Excel, PDF and LaTeX output — Automatic previews (row 1796)

Source: specs/document-skills.md § Automatic previews (row 1796)

Settings → Appearance → File editor → **Automatic previews** (`autoPreviewGeneratedFiles`, default on;
older stored values without it read as on). With it on, a desktop task pane that is focused opens
the files its **completed** turn's final reply names, in the preview pane, when the task completes:
a document (`.docx`), spreadsheet (`.xlsx`), slide deck (`.pptx`) or PDF
(`AUTO_PREVIEW_FILE_KINDS`, `packages/ui/src/lib/assistantPreviewAutoOpen.ts`). Only files the Host
confirmed exist (the preview-card stat) open, at most the preview-card limit, each request once
(`assistantPreviewPptxAutoOpen.ts` arms only after the pane saw the task running, so reopening an
old finished task opens nothing). Markdown, HTML, video and audio cards never open by themselves, and
with the setting off nothing opens by itself; the cards and **Preview** stay. Files route through the
same `onOpenCodeViewers` owner as a manual open, so a remote workspace's file opens from its own Host.

## Bot feedback on completed work (row 1369) — Behavior

Source: specs/dot-finished-work-feedback-row1369-2026-09-30.md § Behavior

The UI sends only the user's submitted text to the existing `IDotService.addFeedback` operation. It does not copy assistant output, prompts, task transcripts, paths, or project metadata into `dot.json`. Saving is opt-in and does not change the active session's profile snapshot, provider, permission mode, approvals, or project memory. The existing Bot service validates the text and enforces its 500-character item limit, 50 stored preferences, and the prompt's 1,500-character preference budget. The Settings → Bot → Activity list remains the place to review and remove saved preferences.

## Bot: a named personal agent — Settings file and ownership

Source: specs/dots.md § Settings file and ownership

- The bot lives in one user-level file on the machine that runs the agent:
  `~/.orvlet/cli/dot.json` (`DOT_SETTINGS_PATH_SEGMENTS`, next to `approval-reviewer.json`),
  validated by `packages/shared/src/dots.ts` (`dotSettingsSchema`, version 1).
- **Writer:** the window's Local Host, through `IDotService` (`packages/services/src/dots`, RPC
  channel `dots`). Writes are atomic (temporary file and rename) and serialized per Host. A file
  that exists but cannot be read or validated is never overwritten: the service reports the error
  and the user fixes or removes the file.
- **Reader:** the agent runtime reads the file when it creates a session with a bot profile
  (`apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/session-agent-profile.ts`). The
  resolved profile is kept as the session's profile snapshot, so a later edit of the bot never
  loosens a running or reopened task (`specs/agent-profiles.md`).
- **Schedule owner:** proactive research is an ordinary automation in `tasks-index.sqlite`, owned
  by `AutomationService` and claimed by the cron scheduler utility process
  (`specs/scheduled-tasks.md`). The bot file records only its id (`research.automationId`).
- The UI (Settings → **Bot**) reads and writes through `useDot`, never the file.

## Bot: a named personal agent — Profiles

Source: specs/dots.md § Profiles

- the file is missing: "Your bot is not set up. Set it up in Settings → Bot.";
- the file cannot be read or is invalid: "Your bot's settings could not be read.";
- the bot is off: "Your bot is turned off.";
- for `dot-research` only, the bot is paused: "Your bot is paused." or research is off:
  "Proactive research is turned off."

## Bot: a named personal agent — Proactive research

Source: specs/dots.md § Proactive research

- Turning research on (Settings → Bot) creates one automation in the bot's own research
  workspace `~/.orvlet/dot/research` (under the data root; its own workspace identity, so it is not
  the "No project" workspace and has its own project memory), title "<name>: proactive research",
  a fixed prompt (`buildDotResearchPrompt`) that asks for findings, suggested next steps and
  questions for the user, mode `build` (Ask before changes), recurring every `intervalHours` hours,
  catch-up policy `skip`, and **agent profile `dot-research`**.
- `OrvletAutomation.agentProfile` (column `automations.agent_profile`, tasks migration
  `0014_automation_agent_profile`) is new. It is set only when an automation is created by a Host
  service; the agent's `automation/*` protocol requests and the Automations editor cannot set or
  change it, and an update keeps it. An automation with a profile cannot be bound to an existing
  task (`targetTaskId`): creation refuses, and a dispatch of such a row fails. The one exception is
  a research follow-up (below): `dot-research`, one-shot, bound to a research run's own task.
- Only Host code can set it: the agent service's RPC `createAutomation` (reachable from the
  renderer) drops `agentProfile`; the bot service creates the research automation through the
  Host-internal port (`getOrvletAgentInternalPort(...).createProfiledAutomation`), which the
  renderer cannot reach.
- **Downgrade (known limit).** Like `0009_automation_catch_up`, the column is ig …

## Bot: a named personal agent — Verification

Source: specs/dots.md § Verification

- `tests/dots-shared.test.ts`: schema bounds, defaults, parse errors, prompt and
  instructions builders.
- `apps/orvlet-cli/packages/core/test/dot-profile.test.ts`: resolution and refusals; the research
  snapshot is read-only, hides the listed tools and all user MCP servers; the permission service
  denies write tools and writing Bash commands under it in every mode, including Full access, and
  allows read-only ones.
- `apps/orvlet-cli/packages/bootstrap/test/session-dot-profile.test.ts`: the runtime reads
  `dot.json` under `HOME`, snapshots the profile and refuses a missing, invalid, off or paused bot.
- `packages/services/test/automationAgentProfile.test.ts`: migration 0014, create and read back,
  update keeps the profile, a bound automation with a profile is refused.
- `tests/cron-run-agent-profile.test.ts`: `openCronRunTask` passes the profile to `createTask` and
  refuses a bound task with a profile.
- `packages/services/test/dotService.test.ts`: save, feedback, research on/off/interval, pause and
  resume against a real `AutomationService` over a temporary database; an unreadable file is never
  overwritten; an existing research automation is adopted instead of creating a second one, a
  foreign `automationId` is not rewritten, and `checkDotResearchRunnable` turns stale runs off.
- `apps/orvlet-cli/packages/core/test/dot-research-isolation.test.ts`: the secret-file deny
  under a read-only profile (`cat ~/.ssh/id_rsa`, `Read` of `.env`) even with an allow rule; no
 …

## Dynamic workflows: guide plugin, resume and projection robustness — Availability

Source: specs/dynamic-workflows.md § Availability

Dynamic workflows are on by default in every build and can be turned off in **Settings → Agent
capabilities → Subagents → Allow dynamic workflows** (stored as `dynamicWorkflowsEnabled`, default
`true`; a missing value means on). Every workflow still needs the user's confirmation before it
runs; the setting never skips that dialog.

- the workflow tools are not registered for new or reopened tasks (a running task keeps its tool
  set until it is reopened);
- the `/workflow` command is removed from the `/` catalog and refused by name;
- the `dynamic-workflows` skill is hidden from the Skill tool, the composer menus and
  **Settings → Skills** (the Host's skill list applies the same rule as the agent: a plugin skill in a
  `dynamic-workflows` directory is left out);
- the workflow entry points in the interface (Automations → Workflows, resuming a run) are hidden.

Changing the setting takes effect without a restart: the Host re-resolves the mode, sends the
workspace policy (`workspace/updateDynamicWorkflowPolicy`, `enabled` true or false) to every running
agent (the client configuration snapshot waits for that), and the renderer re-reads its
availability and then the workspace's `/` catalog; the composer also leaves `/workflow` out of the
menu while the renderer's availability is off. A policy request an agent does not answer is logged
and changes nothing (fail-closed for that agent).

## Dynamic workflows: guide plugin, resume and projection robustness — Compact prompt size

Source: specs/dynamic-workflows.md § Compact prompt size

A model whose Prompt size resolves to Compact or Minimal (`specs/provider-neutral-models.md`, "Prompt size") is
not offered the workflow tools or the Skill tool. When the user sends `/workflow` with such a model,
the composer does not send it. It keeps the draft and shows an inline notice in the composer, below the input:
"Workflows need Full prompt size for <model>." with **Use Full for this model** and **Dismiss**.
The button stores `promptProfile: "full"` in that model's personal configuration (the same value the
model settings dialog writes for Prompt size → Full), waits 1.5 s so the agent's one-second
configuration poll picks it up, and then sends the command. The notice takes the focus on its
primary button (Enter or Space switches, Tab reaches Dismiss); Escape dismisses it and returns the
focus to the input. If saving fails the
notice stays and names the error. With Full (or Auto resolving to Full) `/workflow` is sent
unchanged.

## Dynamic workflows: guide plugin, resume and projection robustness — Bundled guide plugin

Source: specs/dynamic-workflows.md § Bundled guide plugin

- `commands/workflow.md` provides `/workflow <what the workflow should do>`. Its frontmatter
  declares `skills: dynamic-workflows`, so the expanded prompt asks the model to load the skill
  with the Skill tool before following the body, then to design the subagent topology and call
  `CreateWorkflow` (not the legacy `Workflow` tool and not `Agent`).
- `skills/dynamic-workflows/` (`SKILL.md`, `patterns.md`, `examples.md`) is the authoring guide,
  ported from upstream v3.14.3 (Apache-2.0; modification notice in each file): English only,
  Orvlet paths (`.orvlet/workflow-drafts/`, `.orvlet/workflows/`, `~/.orvlet/workflows/`,
  `/* orvlet-workflow` blocks, `${ORVLET_SKILL_DIR}`), and no description of features Orvlet does
  not have (in-place concurrency retune).
- There is **no hard skill gate**. Upstream v3.14.3 made the workflow authoring tools fail until
  the skill had been loaded; Orvlet does not. The skill is discoverable like any other plugin
  skill (Skills settings, the `$` and `/` menus, the Skill tool), and the tool descriptions remain
  the authority for the tools' contracts.
- The plugin is default-enabled (`defaultEnabled: true`, and listed in the shared
  `DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS`). Its required seed assets are `commands/workflow.md` and
  the three skill files; a missing one keeps the previous usable cache and logs
  `ORVLET_PLUGIN_SEED_INCOMPLETE` instead of silently dropping `/workflow`.
- `/workflow` is a plugin command, not a reserved builtin:  …

## Editable motion (code-authored animated explainers and MP4 export) — Agent tools

Source: specs/editable-motion.md § Agent tools

**Selection entry:** the bundled Orvlet Guide plugin's `/motion <content>` command
(`orvlet-guide-plugin/commands/motion.md`) asks the agent to build an explainer of the selected or
pasted content with CreateMotion, using only its words and numbers, and to point the user to
`/design` → Animations. The design canvas lists documents when it opens and on **Refresh**; a
document changed by the agent while the canvas is open shows as stale on the next user edit, which
offers **Reload latest**.

## Editable motion (code-authored animated explainers and MP4 export) — Interface

Source: specs/editable-motion.md § Interface

The design canvas (`/design`) shows an **Animations** section (`MotionBar`): a document picker,
**New animation** (a labelled starter with sample values), the player (an SVG drawn from
`evaluateMotionFrame`), transport controls (Play/Pause, Restart, a time slider, one button per
scene), a text and chart-value editor that submits scoped operations against the displayed
version, Undo/Redo, and **Export MP4**. The player draws typography with the system font while
the exporter uses its built-in bitmap font, so letter shapes differ; positions, values and timing
are the same. **Export MP4** opens the native save dialog through
`IPlatformService.artifacts.chooseSavePath`; cancelling it never reaches the Host. A running
export shows **Cancel export**. A refusal for a stale edit names the cause and offers
**Reload latest**; a disclosure refusal lists the elements and offers **Export with '?'
substitution**.

## Cross-file edit tracking and next steps (edit flow) — Diffs (`renderFileEditDiff`, pure)

Source: specs/editor-edit-flow.md § Diffs (`renderFileEditDiff`, pure)

For each tracked file: a unified diff of base and latest (the common first and last lines trimmed,
2 lines of context, `@@ -a,b +c,d @@` headers, `-`/`+`/space prefixes), with the file's path
relative to the project folder as `--- a/<path>` / `+++ b/<path>`. At most 4,000 characters per file
(a longer diff is cut at a line and ends with `… (diff shortened)`), 16,000 in all.

## Cross-file edit tracking and next steps (edit flow) — Verification

Source: specs/editor-edit-flow.md § Verification

- `tests/editor-edit-flow.test.ts`: `renderFileEditDiff` (headers, context, limits), request
  validation, the prompt (diffs, dependents), `parseEditFlow` (fences, limits, unsafe paths, empty),
  the prompt sent to the agent.
- `packages/services/test/editorCompletionService.test.ts`: `synthesizeEditFlow` with a fake text
  generator (consent, parsing, cancellation, timeout without retry).
- `packages/services/test/editFlowPaths.test.ts`: `checkEditFlowPaths` and `synthesizeEditFlow` on a
  real temporary project: a `.env`, a key file, a symbolic link to a file outside the project, a
  symbolic link inside the project to `.env`, a hard-linked file and a folder are refused, a normal
  file is accepted with its real relative path, and a request naming a refused file sends nothing.
- `packages/ui/test/editFlowStore.test.tsx` also checks that a refused path is never recorded, the
  5-project bound, clearing on project close, and exactly what **Continue with agent** sends.
- `packages/ui/test/editFlowStore.test.tsx`: tracking (base kept across saves, reverted files dropped,
  10-file and size limits, workspaces kept apart, revisions), stale synthesis answers dropped, the
  automatic-synthesis rule, and the rendered panel (files listed, the request with the diffs, steps
  shown, a step opens its file, Continue disabled without a task, automatic synthesis after the pause).
- `packages/ui/test/agentEditFlowTracking.row1245.test.tsx`: agent edits to files that are not open.
  UI suite …

## Visible editor workspace — Product behavior

Source: specs/editor-workspace.md § Product behavior

The Files pane header carries an **All / Changed** mode switch whenever Git status is
available for the workspace (row 2215). **All** is the usual file tree. **Changed** keeps only
the working-copy changes and their parent folders, with each file showing its status letter
and its added/removed line counts (staged and unstaged totals combined); in both modes the
tree marks changed files and the folders that contain them. The Changed label carries the
number of changed files. A **collapse-all** control in the header closes every folder.
Change paths are matched through their workspace-relative path, so a repository root that Git
resolved physically (for example `/private/var` for a `/var` workspace) never hides a change.
The mode is a view filter only — it changes which rows are shown, never what the tree can
open or edit. The expanded folders and each mode's scroll offset are remembered per workspace
under the identity rule and restored after a mode switch, a workspace switch and a reload;
the lazy children of a restored folder are loaded again.

## Element feedback on documents, sheets, slides and images — Interface

Source: specs/element-feedback.md § Interface

- **Opening.** `/feedback <path>` (a path inside the task's workspace, absolute or relative) opens an
  **Element feedback** side-pane tab for that file in the open task. Like `/comments`, it is an app
  command: nothing is sent to the model, and a CLI command of the same name wins.
- **Feedback pane.** It shows the file's elements as real controls: the text (select text, then
  **Comment on selection**), each sheet as a grid of cell buttons, each slide with its object
  buttons, the image with a drag-to-draw region (or the X/Y/W/H fields), the HTML/SVG elements with
  an id as buttons with a preview (SVG as an image, HTML in a sandboxed frame where scripts do not
  run), and audio/video in a player with Start/End fields, "Start/End at current time" and a
  timeline that shows one marker per time comment at `start / duration` (width `(end − start) /
  duration`); a marker is a button that moves the player to that time. Choosing an element opens
  the comment field; **Save** stores an `element` comment for the task. **Reload** reads the file
  again.
- **Comment list.** Every element comment of this file is listed with its anchor label (for example
  `Budget!C4`, `Slide 2 · Title 1`, `Region 10%,20% 30×25%`), the state badge (**Current**,
  **Moved**, **Changed since the comment**, **Deleted**) and its detail, with **Edit**, **Resolve**,
  **Delete** and, for moved or changed comments, **Re-anchor to current** (reviewed rebase).
  The task's Review comments pane shows the same …

## Element feedback on documents, sheets, slides and images — Keyboard and screen readers

Source: specs/element-feedback.md § Keyboard and screen readers

- Every element control is a native button or field with an accessible name (`Budget!C3: 55`,
  `Slide 2 · Title 2`, `#headline <h1>: Quarterly results`, `Comment at Time 0:02.0–0:04.5: …`); the
  region and time range can be typed in labelled fields. Exact text can be typed instead of
  selected; when it occurs more than once an **Occurrence** field chooses which one.
- Choosing an element opens the comment field with focus in it; Escape cancels, ⌘/Ctrl+Return
  saves, and focus returns to the element control that opened it. Editing a comment returns focus
  to its Edit button.
- The comment list is a labelled region ("Element comments (N, M open)"); each comment is a list
  item named by its element and state, and its state badge is a status.
- The review dialog traps focus, Escape closes it and focus returns to **Create feedback task…**;
  its checkboxes are named "Include <element>".

## Elicitation answer attachments (row 3142) — Ownership

Source: specs/elicitation-answer-attachments-row3142.md § Ownership

The dialog's draft state is the single owner of the answers and their attachments for the live
request. Draft changes are saved through the existing `onFormDraftChange`/session-store draft path
and are removed through that path when the request is no longer pending. The component keeps only
transient references to the picked/pasted `File` objects needed to start/retry an upload; these are
not a second attachment store and are cleared on removal, question replacement, and unmount.

## Clinician-reviewed encounter feedback — Guideline file

Source: specs/encounter-review.md § Guideline file

**Units**: UCUM codes with a small fixed table: `mm[Hg]` (alias `mmHg`), `kg`/`g`/`[lb_av]`
(alias `lb`), `Cel`/`[degF]`, `/min` (aliases `{beats}/min`, `beats/min`), `%`, `mg/dL`, `mmol/L`
(no conversion between mass and molar concentrations). An observation whose unit cannot be converted
makes the rule `not-checked` with that reason.

## Encrypted model vaults — Ownership and flow

Source: specs/encrypted-model-vaults.md § Ownership and flow

- The desktop Main process owns vault metadata, the helper processes and mount state (`encryptedModelVaults.ts`, `encryptedModelVaultMain.ts`). The renderer receives sanitized summaries (ID, image path, state, mount path) through `IPlatformService` and sends typed commands with vault IDs or a selected folder only.
- Helper: `packages/desktop/native/model-vault`, shipped as `Contents/Resources/model-vault/orvlet-model-vault`. One JSON request on stdin, one JSON answer on stdout with stable codes; operations `availability`, `create`, `unlock`, `rotate`, `detach`, `attached`, `isEncrypted`.
- **Settings → Model library → Library tab → Encrypted model vaults → Create encrypted vault…** (the card sits with the library folders, on the Library tab only) asks for a parent folder, then the helper authenticates, creates the key, envelope and a 1 TB sparse (lazily allocated) image named `Orvlet Private Models <id>.sparsebundle`, and attaches it with `--nobrowse` and `nosuid,nodev,noexec` at `<settings dir>/model-vaults/mounts/<id>`. The volume gets `.metadata_never_index`. Main publishes the metadata (`<settings dir>/model-vaults/vaults.json`, ID, image path, creation time; no secret) only after the helper succeeds. If the helper fails it removes what it created; if saving metadata fails Main ejects and removes the new image and envelope.
- Each app run starts with every vault locked. **Unlock** authenticates and attaches; Main first ejects any attachment of that image left behind by a  …

## Encrypted local storage — What is encrypted

Source: specs/encrypted-storage.md § What is encrypted

**Stays plaintext** (metadata, stated in the interface): ids, timestamps, workspace paths and
identities, task status, mode, model and provider ids, token usage and costs (`model_usage`,
`turn_usage`, `tool_usage`, which hold tool names but no content), permissions and settings,
collections, automations and their prompts, dynamic-workflow journals and script-workflow runs
(`dwf_*`, `workflow_*`), goals (`session_target.objective` and `.summary_title`,
`session_target_next.objective`), subagent and workflow-actor labels (`session_task_link.label`),
permission rules (`permission.data`), model rooms (`rooms/v1/<roomId>.json`, `specs/model-rooms.md`: the
whole room transcript), the Host's artifact version store (`artifacts/v1/**`, `specs/artifacts.md`)
and review comments (`review-comments/v1/<taskKey>.json`, `specs/review-feedback.md`: the comment
text and the quoted lines) unless the separate artifact and review encryption below covers them, task outputs
(`task-outputs/v1/**`, `specs/present-deliverables.md`: output titles, paths, descriptions and
redacted link URLs), publishing destinations and publication records (`publishing/v1/**`,
`specs/publishing.md`: folder paths, gist ids and links), and in the task index suggested tasks (`task_suggestions`:
title, prompt, reason), chapter pins (`task_chapter_pins.title`) and historical off-peak task prompts
(`off_peak_tasks.prompt`; that table is retired and nothing writes new rows, `specs/vendor-service-removal.md`),
`session.summary …

## Encrypted local storage — Turning encryption on

Source: specs/encrypted-storage.md § Turning encryption on

Settings → Data & storage → **Encryption** → **Turn on…** opens a sheet that explains what is
encrypted and what is not, warns about losing the key, offers **Also encrypt task titles**, and
requires **I understand that if the key is lost my tasks cannot be read** before **Encrypt**.

## Encrypted local storage — Missing or wrong key

Source: specs/encrypted-storage.md § Missing or wrong key

- An encrypted value whose key is not available, or whose authentication fails (wrong key,
  tampered data), is **never** shown or used as plaintext. The agent raises
  `EncryptedStorageLockedError`: "This task is encrypted and the encryption key is not available.
  Orvlet reads it from your macOS Keychain; if the Keychain item was removed or reset, the task can't
  be read." Writes in encrypted mode without the key fail with the same error.
- The task list shows such a task as "Encrypted task" with its dates; its content does not load.
- Settings → Encryption shows "Key unavailable" and offers nothing that would overwrite data.

## Encrypted local storage — What the user selects

Source: specs/encrypted-storage.md § What the user selects

Settings → Data & storage → Encryption → **Encrypt artifacts and review comments** → **Turn on…**
opens a sheet with two choices (at least one is required) and the key-loss confirmation **I
understand that if the key is lost these files cannot be read** before **Encrypt**:

## Orvlet Engine: MCP tools through the API (ledger rows 650 and 670; row 2571 maps to the opt-in below) — Who may ask

Source: specs/engine-api-mcp-tools.md § Who may ask

- Only a **named API key** with the **`mcp`** scope. Agent keys, the LAN key (devices on the
  network) and requests without a key (Orvlet's own loopback token) are refused (403 "MCP tools
  through the API need a named API key with the mcp scope."). The scope is off by default.
- The key must be **bound to a local project** when it is created (Settings → API keys → Use MCP
  servers from …). Its servers are the ones that project uses in Orvlet (Settings → MCP), local
  projects only; a remote project cannot be bound (a path alone is not a remote identity).
- The key gateway tells the loopback API which key forwarded a request with `X-Orvlet-Api-Key-Id`
  and `X-Orvlet-Gateway-Secret`: a 256-bit secret the engine makes at start and keeps in its own
  memory (never logged, never sent to Main or shown anywhere). The internal token is not enough: it
  can be copied from Settings (Engine API → Copy key), so a program holding it could otherwise name
  any key. The loopback API removes both headers from every request whose secret does not match,
  before any route sees them; the LAN gateway never sends them.
- **Project allow rules** apply to an API key only when the key opts in ("Let this project's allow
  rules run tools without asking", off by default). Otherwise every call asks (deny rules still
  refuse).

## Engine API examples — Surface and ownership

Source: specs/engine-api-snippets.md § Surface and ownership

Settings → **Engine API** is a desktop-only page with OpenAI, Anthropic and Ollama
tabs. It is separate from Model library, whose existing discovery flow starts the
engine. Reading this page, its examples, or its credentials never starts an engine,
loads a model, changes settings, or contacts an external host. An explicit link can
take the user to Local models to start/load the engine.

The current native handshake advertises OpenAI/Anthropic but predates the Ollama
and health capability labels. Main therefore uses bounded, authenticated read-only
`/api/version` and `/health` probes on its owned loopback process to establish those
routes. Redirects are refused, responses have a byte limit and timeout, and the
captured process identity is checked again after every asynchronous snapshot read.
No speculative inference probes are sent. The native backend is unchanged.

## Engine-broker desktop notifications (row 2699)

Source: specs/engine-broker-notifications.md § Engine-broker desktop notifications (row 2699)

- Default (`enabled: true`, `includeRoutine: false`): `refusal` (a request waited too long and was refused), `stuck` (a drained holder did not free its memory) and `unleased` (a model loaded outside the broker's control).
- `includeRoutine: true` also notifies every `drain`, `unload` and `reattach-expired`.
- Content is redacted like the event log: engine label, model name and the event reason only; never prompts or credentials.
- Repeats of the same event type for the same engine and lease are suppressed for 60 s.
- Policy: `packages/shared/src/engine-broker-notifications.ts` (pure). Main wraps the broker's event log
  (`engineBrokerNotifier.ts`, installed by the memory-lease IPC) and shows the Electron notification;
  a notification failure never affects the log.
- Settings (app settings, read by Main at startup and applied on change through
  `setEngineBrokerNotificationSettings`): `orvletEngineBrokerNotifications` (default on) is the master
  switch and `orvletEngineBrokerNotificationsIncludeRoutine` (default off) adds the routine events.
  Both are edited in Settings → Local models → Memory leases, on the broker's own page.

## Engine health and Ollama embeddings — LAN boundary

Source: specs/engine-health-and-ollama-embeddings.md § LAN boundary

The LAN allowlist remains unchanged. Both `/health` and `/api/embed` are known
Engine routes refused with 403 after LAN authentication. Existing LAN
`/v1/embeddings` behavior is preserved.

## Engine model tuning and model-card defaults — Engine knob inventory

Source: specs/engine-model-tuning.md § Engine knob inventory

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
| M …

## Engine model tuning and model-card defaults — Settings (App)

Source: specs/engine-model-tuning.md § Settings (App)

Settings → Local models → Orvlet Engine → the model's row: a **Tune for this Mac** button with a goal picker, progress, a before/after table (prefill/decode tok/s), **Revert**, and the applied profile and its source shown on the model: a **Tuned for this Mac** badge beside Revert (tooltip lists the applied knobs) that appears only while a saved profile exists and disappears on Revert. The loaded-model action bar also exposes a direct **Auto-tune** button and a summary hint inside `orvlet-engine-tuning-disclosure` that jump straight to the dedicated **Auto-tune** destination.

## Engine model tuning and model-card defaults — Auto-tune Lab & Interactive Explainability Suite

Source: specs/engine-model-tuning.md § Auto-tune Lab & Interactive Explainability Suite

Settings → Models → Engine & lab → **Auto-tune** (`autoTune`, desktop-only) provides a dedicated full-page workbench for automated model tuning so users do not need to hunt for tuning under a loaded model row:

## Engine model tuning and model-card defaults — Tuner v2 UI

Source: specs/engine-model-tuning.md § Tuner v2 UI

Contract fields are all optional on the wire (`packages/shared/src/orvlet-engine-tuning.ts`), so a v1 Engine still renders; tv2-engine fills them.
- Request: `start` takes `budget` (`quick` about 2 min, `standard` about 10, `deep` 30+); new action `apply {model, goal}` switches the saved profile to that goal's pick (Host method `tuneApply`, implemented by tv2-engine; a v1 Engine answers with an unknown-method error that Settings shows).
- Progress: `stage`, `stageIndex`, `stageTotal`, `elapsedSeconds`, `budgetSeconds` drive the live stage line and time bar.
- Profile: `pareto` (candidate indexes), `perGoal` (goal → candidate index), `changes` (knob, from, to, reason, gainPercent), `budget`, `stale`. Candidates may carry `stage`, `peakMemoryBytes`, `firstTokenMs`, `qualityScore`.
- UI (Settings → Local models → model row): budget picker beside the goal picker; staged progress; speed-vs-quality SVG chart (decode tok/s at 16K, else short, against `qualityScore`, default 1; the Pareto front is joined and each goal's pick is ringed and labelled; computed from the candidates when `pareto` is absent); changed-settings table (setting, default, tuned, gain, why; derived from `chosen` vs the baseline when `changes` is absent); per-goal **Apply** buttons when goals pick different points; **Re-tune now** when `stale`; **Explain my settings** plain-language panel; existing Revert and the **Tuned for this Mac** badge.
- "Re-tune after updates" is the `stale` flag plus the Re-tune button; t …

## Engine model tuning and model-card defaults — Instruct-mode card defaults (Qwen3.8-27B)

Source: specs/engine-model-tuning.md § Instruct-mode card defaults (Qwen3.8-27B)

The Qwen3.8-27B card gives two sampling sets. Thinking values (temperature 1.0, top-p 0.95, top-k 20) are in `generation_config.json` and keep applying as before. The non-thinking set (temperature 0.7, top-p 0.8, top-k 20, min-p 0, presence penalty 1.5) is card prose, so the engine recognises the checkpoint by shape (`model_type` `qwen3_5`, hidden size 5120, 64 layers) and applies it when a request sets thinking to false. Precedence is unchanged: request > per-model override > model card > engine default. The sampling line in Settings → Local models lists the five values as `reasoning off: <name>` with source `model card`. Other checkpoints are unaffected. Nothing is written to the checkpoint folder.

## Engine model tuning and model-card defaults — Model-card conformance check (row 1989)

Source: specs/engine-model-tuning.md § Model-card conformance check (row 1989)

Product rule: Settings → Local models → loaded model compares the model's effective temperature, top-p, top-k and chat template with the defaults in its local model folder, warns about mismatches known to hurt, and offers one click to apply the card's sampling defaults.

## Engine CPU and GPU utilization timeline (v153 row 1289) — Behavior

Source: specs/engine-resource-utilization-timeline-row1289-v153.md § Behavior

Settings → Model library → Engine shows a rolling CPU and GPU utilization timeline while the Orvlet
Engine is generating. Every plotted percentage names its counter, its scope, its confidence and the
time it was sampled:

## English-only Orvlet — Ownership and compatibility

Source: specs/english-only.md § Ownership and compatibility

The existing settings schema owns persisted locale normalization. The existing UI internationalization provider owns the renderer locale and broadcasts. The CLI internationalization package owns CLI locale resolution. Do not introduce another mutable locale store. Historical locale identifiers may remain as input-compatibility values, but must never select a Chinese catalog or output Chinese copy. Remove the Chinese catalogs and language-selector entries rather than keeping translated duplicates. With a single language there is no language picker, language badge or Language menu in the interface, and no `/locale` or `/language` slash command in the CLI or the shared slash-command help (typing one is reported as an unknown command); normalization of stored preferences remains.

## English-only Orvlet — Verification

Source: specs/english-only.md § Verification

1. Scan every Git-tracked UTF-8 text file and path for Han characters, including supplementary blocks, and for escaped Han literals. Report precise exceptions; do not silently skip first-party modules, tests, comments, prompts, or documentation.
2. Confirm the Chinese catalogs and selectable Chinese locale entries are absent, every existing English message key is retained, and legacy Chinese/automatic locale inputs resolve to English.
3. Preserve literal interpolation placeholders and executable code; reject new parse errors or missing translations rather than inserting empty strings or generic placeholder messages.
   For source-comment repair batches, compare parsed source with the preceding revision after removing comments. Restore any code hidden by a missing comment terminator, and keep JSX comment delimiters balanced. Review diagnostic-message changes and comments inside embedded scripts separately from ordinary source comments.
4. Run identity, standalone, locale-migration and Unicode regression tests, workspace typecheck, lint, architecture checks, desktop bundles, and CLI build/help. Report the separate native-only diagnostic independently.
5. Keep translation tooling and model weights out of application dependencies. Machine-assisted translation is a build-time maintenance operation, not a runtime service.
6. Qualify the preference migration in the real desktop app with the opt-in acceptance `tests/fixtures/legacy-language-cold-restart-real-app.row986.mjs`. It start …

## Evaluations — Benchmark suites

Source: specs/evaluations.md § Benchmark suites

- `aime-style` (**AIME-style math**, 10 cases): original competition-style problems written for
  Orvlet (not taken from AIME papers), each with an integer answer from 0 to 999. The agent must
  write only the answer to `answer.txt`; the assertion is `fileContains` with the pattern
  `^\s*0*<answer>\s*$`. The answers were computed by brute force when the suite was written.
- `agentic-tools` (**Agentic tool use**, 6 cases): multi-step tasks that need several tool calls
  (create files, search them, edit a file in place, compute from a file, keep a file unchanged),
  checked with `fileContains` and `fileUnchanged` assertions. They create everything they need
  under `bench/`, so they run in any Git project.
- `orvlet eval --add-suite <id>` writes `.orvlet/evals/<id>.yaml` in the project root and prints
  its path; an existing file is never overwritten (exit code 2). A `.orvlet` or `.orvlet/evals`
  that is a symbolic link resolving outside the project (or not resolving) is refused (exit code 2)
  before anything is created. `orvlet eval --list-suites` lists
  them. Settings → Evaluations → **Add benchmark suite** runs the same command through the Host
  (`IEvaluationService.addSuite`) and reloads the cases.
- Content: `packages/shared/src/evaluation-suites.ts`.
- **Real-model run**: `apps/orvlet-cli/packages/bootstrap/test/evaluation-suites-real-model.test.ts` is
  the opt-in acceptance path that runs the `aime-style` suite through the production `orvlet eval`
  CLI against a r …

## Evaluations — Baseline comparison with a local skill

Source: specs/evaluations.md § Baseline comparison with a local skill

This one-shot mode is CLI-only. It does not add comparison results to Settings → Evaluations
history; `--json` cannot be combined with `--compare-skill` because that stream is the Local Host's
validated run protocol and has no paired-comparison record yet.

## Evaluations — Verification

Source: specs/evaluations.md § Verification

- `apps/orvlet-cli/packages/bootstrap/test/evals.test.ts`: case parsing and validation, discovery
  (both folders, duplicates, invalid files), lane planning (local vs cloud), assertions (command,
  fileContains text/pattern, fileUnchanged, path escape), worktree creation and cleanup on success,
  failure and timeout with a fake agent command, stream-json usage and cost parsing.
- `packages/services/test/evaluationService.test.ts`: results database migration and queries, run
  recording from `--json` lines, crash handling, cancellation.
- Real app: 2–3 cases against two local models (llama.cpp and Ollama), results visible in Settings →
  Evaluations; `orvlet eval` prints the table and exit code.
- `tests/evaluation-suites.test.ts`: every suite case validates, each AIME-style assertion passes
  for the right answer (also zero-padded) and fails for a wrong one, the agentic cases' assertions
  pass for a correct result and fail for an incomplete one, and `--add-suite` writes the file once.
- `apps/orvlet-cli/packages/bootstrap/test/evaluation-suites-run.test.ts`: all ten `aime-style`
  cases through the built `orvlet eval --json` CLI in a temporary Git repository with an isolated
  test home and scripted OpenAI-compatible model on 127.0.0.1. This exercises the CLI's production
  storage-root and worktree-allocation path, then starts the real headless agent for each case. The
  scripted model writes independently listed expected answers through the real `Write` tool; every
  resul …

## Evaluations — Ownership and invariants

Source: specs/evaluations.md § Ownership and invariants

- **Network capture proxy** (`tests/e2e-harness/network-capture-proxy.ts`): sole owner of loopback
  HTTP and HTTPS `CONNECT` capture state, atomic artifact persistence (write temporary file, then
  rename), deep secret redaction, and deterministic fixture hashing.
  - Redacts sensitive headers (`authorization`, `x-api-key`, `api-key`, `cookie`, `set-cookie`,
    `proxy-authorization`, and matching token/secret header names) and recursively redacts sensitive
    JSON fields and bearer/API-key/JWT token patterns across headers, JSON bodies, raw previews, and
    chunk-level SSE timelines (`{ delayMs, chunk }[]`) **before** any bytes are written to disk.
    Decode streamed UTF-8 across transport boundaries. A secret split across reads must be removed
    from both capture and replay timelines before exposing the recording. Preserve each checkpoint's
    byte count, order and timing. Place a replacement that spans reads in its last contributing read.
    The connected client still receives the original bytes.
  - Strips the local correlation header `x-orvlet-trace-id` before forwarding upstream while
    retaining correlation metadata locally (`specs/standalone-desktop.md`).
  - Computes a canonical SHA-256 `fixtureHash` over normalized request/response payloads (excluding
    volatile timestamps, chunk jitter, ephemeral ports, and random record IDs) for fixture drift
    detection.
  - Exposes `ORVLET_HTTP_PROXY`, `ORVLET_NO_PROXY`, `ORVLET_AGENT_CA_CERT` (when TLS MITM is
    …

## Evaluations — Row 3323 verification

Source: specs/evaluations.md § Row 3323 verification

- `tests/fixtures/desktop-gated-sse.row3323.mjs` uses a disposable desktop profile and a loopback
  capture with synthetic credentials. Check the saved artifact, then use its recorded SSE in the
  desktop. Pause after a real text delta, verify that Stop cancels the waiting request and that
  Continue sends one new turn. At a second gate, queue a prompt and steer the current turn. Verify
  the exposed Read schema and the exact call/result ID before releasing the queued prompt. Queue
  `/compact` during another stream. Verify the summary is committed once and reaches the next turn.
  Reject unmatched or unconsumed requests and dangling gates. Keep benchmark results separate.
  This fixture checks the actual desktop wire behavior against deterministic replay. It gives no
  evidence of inference quality.

## Task evidence graph — Verification

Source: specs/evidence-graph.md § Verification

- `tests/evidence-graph.test.ts`: the authority model and readiness rules.
- `tests/evidence-graph-projection.row1551.test.ts`: schema-valid receipts → ready only with a
  passed clean current-revision receipt; executed versus trusted SHA (dirty tree, HEAD moved);
  stale after a new commit; no declared check; unrun stage; other task or identity on the same
  path left out; a model claim cannot satisfy a check.
- `packages/services/test/evidenceGraphService.row1551.test.ts`: the service with a real Git
  repository and the task loop's real observation port: ready, then an uncommitted change refuses,
  then a new commit makes the receipt stale; memory matched by key only; remote refused.
- `tests/fixtures/task-evidence-real-app.row1551.ts`: the unpackaged Electron app with an isolated
  profile and a scripted loopback model runs `/repair`, opens Task evidence from the command
  palette and checks the view against the receipts.

## Experimental features — Goal

Source: specs/experimental-features.md § Goal

Settings → **Experimental** (`experimental`, Agent capabilities, after Evaluations) lists the
features that are still in beta or experimental and lets the user switch each one on or off, like
Codex's `/experimental` list. Every row switches a real feature: the list is built only from
`EXPERIMENTAL_FEATURES` in `packages/shared/src/experimental-features.ts`, and each entry names an
existing settings key that code already reads.

## Experimental features — Features

Source: specs/experimental-features.md § Features

| Row | Settings key | Default | What reads it |
| --- | --- | --- | --- |
| Dynamic workflows (Beta) | `dynamicWorkflowsEnabled` | on | `resolveDynamicWorkflowClientConfig` in the Host (`packages/services/src/node.ts`): off hides `/workflow`, the workflow tools and the workflow skill (`specs/dynamic-workflows.md`, "Availability"). |
| Fast file search (ripgrep) (Experimental) | `nativeSearchEnhancementsEnabled` | on | The Host passes it to the agent runtime as `nativeSearchEnhancementsEnabled` when a session starts (`packages/services/src/node.ts`, `remoteWorkspaceServiceCollection.ts`): off drops the bundled ripgrep search prelude. |
| Additional workspace tools (Experimental) | `experimentalWorkspaceTools` | off | The workbench shows Agent office, Career workspaces, Rooms, Work chat, Taste profile, Whiteboard and Lessons when the user enables this switch. |

## Extension allowlist — Enforcement

Source: specs/extension-allowlist.md § Enforcement

- Main's local MCP writer and the Host's `IMcpSyncService.saveMcpToUserDirectory` refuse an
  `upsert` the allowlist blocks (`assertMcpServerInstallAllowed`). This covers Settings → MCP → New
  server and import, `orvlet://extension/install` links (`specs/orvlet-links.md`) and MCP bundles
  (whose install writes through the Host writer).
- MCP bundle inspection lists the allowlist refusal as a blocker, so the bundle dialog shows why
  before Install.
- The link sheet evaluates the same decision and disables Add server with the reason.

## Extension allowlist — Interface

Source: specs/extension-allowlist.md § Interface

Settings → MCP → **Extension allowlist**: the switch "Only allow listed extensions and MCP servers",
the entries (id pattern, command pattern, remove), Add entry, Save allowlist, the file path, and the
file's error when it is invalid. Settings → MCP shows "Blocked by allowlist" with the reason on each
blocked server; Settings → Extensions shows the status "Blocked by the extension allowlist" and the
reason.

## Offline test harness for extensions (row 1643)

Source: specs/extension-test-harness.md § Offline test harness for extensions (row 1643)

Extension authors (`specs/extensions.md`) can test an extension without a task, a model or the
network: `orvlet extension test <folder or file>` and **Run tests** on the extension's row in
Settings → Extensions load the extension in a host double, feed it recorded cases and report
pass or fail per case.

## Offline test harness for extensions (row 1643) — Where it runs

Source: specs/extension-test-harness.md § Where it runs

- **CLI.** `orvlet extension test <path> [--json]` prints `PASS`/`FAIL` per case and a total, or
  the report as JSON. Exit code 0 when every case passes (and there is at least one), 1 otherwise,
  2 for a usage error or a path that is not an extension.
- **Settings.** Each row in Settings → Extensions has **Run tests**. The Host runs
  `extensions/test {workspace, id}` on the machine that runs the workspace (remote workspaces
  included) and the row lists each case. A project extension runs only while it loads (trusted
  folder, enabled for its current source); an extension the allowlist blocks never runs. The
  result is bounded (5,000 cases, messages 2,000 characters, the last 200 log lines).
- Adding test files to a project extension's folder changes its source hash (they are `.json`
  files of the folder), so it needs to be enabled again, like any other change.

## Extension model providers — Registration

Source: specs/extensions-model-providers.md § Registration

- At most 4 providers per extension; a repeated `id`, an invalid field or a missing `stream`
  function is a registration error (the extension fails to load, as for every other registration).
- Orvlet names the provider `ext:<extension id>:<provider id>`, for example `ext:user:echo:echo` or
  `ext:plugin:notes@local:bridge:echo`. A model selection is `ext:<extension id>:<provider id>` plus
  the model id; on the command line `/model ext:user:echo:echo/echo-1`.
- Extension models have no reasoning controls. Like configured models without them, each has the
  single reasoning level `default`, which is never sent to the extension.
- Only extensions loaded for a main task register providers that can run (subagents and workflow
  actors load no extensions, `specs/extensions.md` "Loading and isolation").

## Extension model providers — Consent

Source: specs/extensions-model-providers.md § Consent

- Settings → Extensions lists every provider a loading extension registers, under that extension:
  its title, its models and the sentence "Answers the turns of tasks you switch to its models. It
  receives everything those tasks send to a model: the conversation, tool results and file
  contents. The privacy filter does not apply." with a switch **Allow**.
- **Allow** stores the extension's current source SHA-256 (`specs/extensions.md`, the hash used for
  project extensions) in the extension's settings entry:
  `{ "modelProviders": { "<provider id>": { "approvedHash": "<sha256>" } } }` in
  `~/.orvlet/cli/extensions.json` on the machine that runs the agent. Turning it off removes the
  provider's entry. Other keys of the file are kept (`@orvlet/shared/extension-settings`).
- A grant counts only while the extension's source hash equals `approvedHash`. When the source
  changes, the provider is off again and Settings shows "Changed since you allowed it" until the user
  allows it again.
- A grant never loads an extension: the extension must also be enabled, trusted (project
  extensions) and allowed by the extension allowlist. **Allow** is refused for an extension that
  does not load ("Turn the extension on first; …") or no longer registers the provider; turning a
  grant off is always possible. An unreadable settings file grants nothing, and an invalid grant
  entry reads as absent without affecting the extension's other settings.
- The CLI has no grant switch. It reads the …

## Extension model providers — Where the models are offered

Source: specs/extensions-model-providers.md § Where the models are offered

- **Desktop composer model picker** of the project's tasks: after the configured providers, one
  group per allowed provider of the project's extensions, labeled with the provider's title and the
  badge "From extension <extension id>". The renderer reads the providers through
  `extensions/list` (`modelProviders` with `allowed: true`) on the host that runs the workspace and
  adds them to the composer's model selection view (`withExtensionModelProviders`); the Host's
  model selection service and Provider Registry are unchanged. The task's **Regenerate with…** menu
  uses the same view, so a turn can be regenerated on an extension model.
- **CLI and protocol**: `listModels()` and `/model` list the allowed extension models of the task
  after the registry's models, with the description "From extension <extension id>";
  `setModel("ext:…/<model>")` selects one.
- **Not offered**: Settings → Models, default models by role (approval reviewer, shell policy,
  advisor, titles), subagent and workflow model choices, automations and rooms read the Host's model
  selection service, which never lists extension providers. In the composer, the task's advisor and
  task routing pickers and the models `/moa` and `/review` accept leave extension models out.

## Extension model providers — Reply

Source: specs/extensions-model-providers.md § Reply

- Every event is an object with exactly the fields above; anything else is invalid.
- Totals: at most 4,194,304 characters of text and reasoning and 128 tool calls per reply.
- Without `finish` the reply ends when the iterable ends; the reason is `tool_calls` when it made
  tool calls, otherwise `stop`.
- An unknown or invalid event, an exceeded limit, a thrown error or a rejected promise ends the
  reply with the model error "The extension model provider <provider id> failed: <reason>"; the
  failure is recorded in the extension's error log (phase `model`) and shown in Settings →
  Extensions. The turn's error never reads like a transient transport failure (words such as
  "timeout" are rephrased), so the runtime does not retry the extension; the full reason stays in
  the error log.
- Tool calls go through the executor exactly like any model's: offered-tool gate, input validation,
  hooks, approvals, sandbox and result budget. A call of a tool that was not offered is refused there.
- **Bounds**: each step of the iterable (and the first) must arrive within the task's model stream
  idle timeout (`modelStream.idleTimeoutMs`), otherwise the reply fails with "… did not answer
  within <n> seconds". The synchronous part of every call into the extension is bounded by the
  extension call wrapper. Stop aborts `context.signal`, asks the iterable to `return()` and ends the
  reply as cancelled.

## Extensions — Sources

Source: specs/extensions.md § Sources

| Source | Where | Loaded when |
| --- | --- | --- |
| User | `~/.orvlet/extensions/` on the machine that runs the agent | Enabled by default |
| Project | `<project>/.orvlet/extensions/` | The folder is trusted **and** the user enabled that file in Settings → Extensions |
| Plugin | `extensions/` inside an enabled plugin's root | Enabled by default while the plugin is enabled |

- An extension is a file `<name>.ts`, `<name>.mts`, `<name>.js` or `<name>.mjs`, or a folder
  `<name>/` with `index.ts` or `index.js`. `<name>` must match `[a-z0-9][a-z0-9_-]{0,47}`
  (case-insensitive, compared lowercase); other entries are listed with an error and not loaded.
- Its id is `user:<name>`, `project:<name>` or `plugin:<plugin id>:<name>`.
- Plugin extension paths are contained in the plugin root after `realpath`
  (`specs/plugin-sources.md`); a link that leaves the plugin is reported and not loaded.
- **Project trust.** Project extensions never load in a folder that is untrusted or undecided
  (`specs/tool-approvals.md` "Folder trust"; unlike hooks there is no pre-migration exception).
  In a trusted folder each project extension is still off until the user enables it in Settings →
  Extensions. Enabling records the SHA-256 of the extension's source (for a folder, of every
  source file in it); when the source changes, the extension is off again and Settings shows
  "Changed since you enabled it".
- A project and a user extension with the same name are both loaded (their ids differ); their
  tools and commands must not collide (below).
- The extension allowlist (`specs/extension-allowlist.md`) can refuse an extension that would
  otherwise load: it is not loaded, its status is `blocked` ("Blocked by the extension allowlist")
  and Settings shows the reason.

## Extensions — Loading and isolation

Source: specs/extensions.md § Loading and isolation

- Loading happens in the agent process when a main task's runtime is created. Subagents and
  workflow actors get no extension tools, handlers or context. Each extension is loaded
  into its own V8 context (`node:vm`) with its own globals; TypeScript is transpiled to CommonJS
  (types are removed, not checked). Inside, `require` resolves only `node:` built-in modules and
  files inside the extension's own folder; `module`, `exports`, `console` (writes to the
  extension's log) and the standard globals of the process are available (`process` without
  `exit`, `abort` and `chdir`; timers that are cleared when the task ends). The context is not a
  security boundary: an enabled extension is code the user chose to run, with the user's rights.
  Isolation here means that one extension cannot break another or the runtime.
- The module's default export (or `module.exports`) must be a function; it is called with the
  extension API (below). Loading is bounded: evaluating the file and running the function
  synchronously may take at most 2 seconds, and a returned promise must settle within 5 seconds.
- Every call into an extension is wrapped: an exception or a rejected promise is caught, recorded
  as an error of that extension and never propagates into the runtime. Each call has a timeout
  (tool handler: the tool's timeout, at most 5 minutes; event handler 5 seconds; context provider
  2 seconds; command 30 seconds).
- The last 20 errors of each extension (time, phase, message) are  …

## Extensions — The API

Source: specs/extensions.md § The API

- `orvlet.registerTool({ name, description, inputSchema, rating, handler, timeoutMs? })`
  - `name` matches `[a-zA-Z][a-zA-Z0-9_-]{0,63}`. The model sees the tool as
    `ext__<extension name>__<name>`. A name that collides with another tool is an error of the
    later extension.
  - `inputSchema` is a JSON Schema object (`type: "object"`).
  - `rating` is `"read"`, `"write"` or `"exec"`. Extension tools are approved like MCP tools:
    they ask unless a rule allows them. `read` is low risk and read-only (plan mode allows it),
    `write` is medium risk with workspace side effects, `exec` is high risk with system side
    effects (never allowed by plan mode; high risk always asks unless the mode auto-approves high
    risk). The rating is the author's claim, shown in Settings; it cannot lower an approval
    below "asks".
  - `handler(input, ctx)` returns a string, or `{ content: string, isError?: boolean, display? }`,
    or any JSON value (sent as indented JSON). `ctx` has `cwd`, `workspaceRoot`, `sessionId`,
    `signal` (aborted by Stop or timeout) and `log(...)`.
  - **Result display** (a result renderer for people, not the model): `display` is either
    `{ markdown: string }` (at most 50,000 characters, rendered by the same Markdown renderer as model
    text, so raw HTML is not executed) or `{ table: { columns: string[], rows: unknown[][] } }`
    (1–20 columns, at most 200 rows, every row as long as `columns`, each cell shown as plain text of
    at most 1,000 chara …

## External agent commands in the composer (row 3096) — Ownership and path

Source: specs/external-agent-composer-commands-row3096.md § Ownership and path

1. The ACP session is the only owner of the announced list. `AcpSessionState` keeps the latest
   validated commands for the connection's open session.
2. `AcpExternalAgent` exposes that list through the existing
   `ExternalAgentOptionDiscovery.subscribeSessionOptions` contract; no second polling loop or
   parallel discovery request is added.
3. The task runtime is the only projection owner. It subscribes to the current port's option
   notifications, fences them by binding identity and generation, and appends a
   `ExternalAgentCommandsChanged` session event (or carries the current list in
   `ExternalAgentChanged` when a binding or turn publishes the binding).
4. The v4 conversation projection validates the event and writes
   `config.externalAgent.commands`. The conversation snapshot is the only public composer path.
5. The composer reads the snapshot through existing hooks/props. `SlashCommandPlugin` renders the
   agent group in the `/` panel and inserts raw `/name` text; `MentionPlugin` merges `$` names into
   the existing skill group and inserts raw `$name` text. The UI keeps no accepted command cache.

## Orvlet MCP tools for external ACP agents (row 3100) — Setting

Source: specs/external-agent-mcp-tools.md § Setting

- `external-agents.json` (`~/.orvlet/cli/external-agents.json`) may carry a top-level
  `mcpTools` map: `{ "version": 1, "agents": [...], "mcpTools": { "<agent-id>": ["<tool>", ...] } }`.
- An absent or empty entry is off. The Settings → Coding agents card shows the switch and the
  selected tools; "Use read-only tools" selects `list_workspaces`, `list_tasks`, `get_task`,
  `read_transcript`, `list_models`, `get_usage` and `read_project`. Write tools, including
  `start_task` and the project tools, stay opt-in.
- An unknown tool name is refused; an unreadable file offers no tools and is never overwritten
  silently. Removing the last tool deletes the agent's entry.

## External coding agents (ACP client) — ACP Registry (row 3093)

Source: specs/external-agents.md § ACP Registry (row 3093)

Settings → Coding agents → **ACP Registry** lists agents from the public Agent Client Protocol
registry (`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`).
