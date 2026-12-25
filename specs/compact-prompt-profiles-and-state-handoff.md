# Compact agent system-prompt profiles and Markdown state-file handoff

Ledger row `#3280` (`r/LocalLLM` Engineering Council Lane `LLM-P1-D`). Extends `specs/prompt-profiles.md` with model-tier compact system-prompt profiles, exact startup-prompt context budget projection, and an opt-in explicit Markdown state-file fresh-session handoff workflow.

## Exact replies on local models

The runtime adds a short instruction to both local identity profiles. When a user requests
just a value, the model should return the verified value alone without adding prose or Markdown.
Tool approvals and honest reporting still apply. Test with an unpredictable value read from a
file and compare the saved assistant text with that value. Keep the existing prompt size limits.

For the bundled engine's Qwen3-1.7B-4bit model, the compact and minimal interactive profiles
also place a short native tool reminder just after the current user message. After a successful
read, remind the model to follow the requested format and to report uncertainty honestly.
Keep these reminders in the outgoing request only. Preserve the original user message, saved
prompt snapshot, conversation history, model answer, available tools and approval policy.
Verify the tool call and the exact answer independently. A printed JSON example or a sentence
containing the right value fails the check.

## Goal

Local models running on 8K–64K context windows lose substantial usable context and tool-calling reliability when fed frontier-sized system prompts, and suffer silent fact loss under in-place auto-compaction. Orvlet provides:

1. **Selectable model-tier system-prompt verbosity profiles**:
   - `frontier-full` — full instruction scaffolding for cloud frontier and `>35B` models (maps to core prompt profile `full`).
   - `local-compact-mid` — compact instruction and tool scaffolding for `14B–35B` local models (maps to core prompt profile `compact`).
   - `local-minimal` — minimal core file/shell instruction set for `<=12B` local models or `<=8,192` token context windows (maps to core prompt profile `minimal`).
   - Every profile projects exact startup-prompt token counts and exact percentage (`%`) of the loaded model's context window.
2. **Explicit Markdown state-file fresh-session handoff mode**:
   - Opt-in trigger via `/handoff-file` or a configurable context-usage threshold (without replacing or deleting lossy `/compact` or existing transcripts).
   - Writes a human-readable, human-editable Markdown state brief containing five structured sections (`goal`, `verifiedTestResults`, `editedFiles`, `blockers`, `nextStep`) plus metadata (`sourceTaskId`, `createdAt`, `workspaceKey`).
   - Starts or prepares a linked fresh-context continuation turn that carries the verified Markdown brief verbatim without lossy summarization.

## Ownership and architecture

- **Pure domain catalog, compiler, and budget projector (`packages/shared/src/system-prompt-profiles.ts`, exported as `@orvlet/shared/system-prompt-profiles`)**:
  - Single authority for `SystemPromptProfileId` (`"frontier-full" | "local-compact-mid" | "local-minimal"`), catalog metadata (`SYSTEM_PROMPT_PROFILE_CATALOG`), bidirectional mapping to core `PromptProfile` (`toCorePromptProfile`, `fromCorePromptProfile`), model-tier auto-recommendation (`recommendSystemPromptProfile`, `extractModelParameterBillions`), compact instruction compiler (`compileSystemPromptForProfile`), mandatory safety-invariant verification (`verifyMandatorySafetyInvariants`), and startup-prompt context budget projection (`projectSystemPromptBudget`).
  - Zero filesystem, process, or network access; safe in Node, Electron renderer, and Web builds.
- **Pure Markdown state-file brief codec (`packages/shared/src/state-file-handoff.ts`, exported as `@orvlet/shared/state-file-handoff`)**:
  - Single authority for `StateFileHandoffBrief` validation (Zod schema), bounded field lengths, deterministic Markdown serialization (`serializeStateFileHandoffMarkdown`), deterministic Markdown parsing (`parseStateFileHandoffMarkdown`), threshold evaluation (`shouldTriggerStateFileHandoff`), and fresh-context continuation prompt framing (`buildFreshSessionContinuationPrompt`).
- **Core runtime wiring (`apps/orvlet-cli/packages/core/src/runtime/`, `apps/orvlet-cli/packages/core/src/context/`, `apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/server-operations.ts`)**:
  - `resolveSessionRuntimePreferences` (`packages/services/src/node.ts` and `orvletSessionRuntimePreferencesResultSchema`) forwards non-default `settings.systemPromptProfile` overrides (`local-compact-mid` / `local-minimal`) into session startup preferences and `AgentRuntimeConfig.systemPromptProfile`.
  - `helpers/prompt-profile.ts` and `context/builder.ts`: maps explicit `systemPromptProfile` selections onto `PromptProfile` (`full` / `compact` / `minimal`) while ensuring the default `frontier-full` setting never overrides a narrower `agentProfile.promptProfile` or local `model.promptProfile` (`compact` / `minimal`), compiles non-default profile identity instructions via `compileSystemPromptForProfile`, and exposes `resolveRuntimeSystemPromptSelection` and `projectRuntimeStartupPromptBudget` using live `ContextBuilder` output and projected tool contracts.
  - `helpers/commands.ts` and `methods/turn-command-preparation.ts`: parses and dispatches `/handoff-file` commands (`parseHandoffFileCommand`) cleanly alongside `/compact`, `/fork`, `/rewind`, `/reload`, and `/reset-cache`.
- **Service coordinator & UI slash command dispatcher (`packages/services/src/session/stateFileHandoffService.ts`, `packages/ui/src/v4/sessionContinuation.ts`, `packages/ui/src/v4/useSessionContinuationCommands.ts`)**:
  - Single owner (`createStateFileHandoffService` / `StateFileHandoffService`) of workspace-confined handoff brief file persistence and fresh-session continuation launch, registered in the slash command catalog (`STATE_FILE_HANDOFF_COMMAND`, `/handoff-file`) and continuation dispatcher.
  - Keys every record by `workspaceIdentity?.trim() || workspacePath` (never merging remote and local workspaces by path alone).
  - Writes editable `.md` briefs into a confined workspace/task storage subdirectory (`.orvlet/handoffs/` by default, or caller-supplied confined relative path) with `0600` file permissions, rejecting path traversal and symlinks escaping the storage root.
  - Reads back user-edited `.md` briefs cleanly before launching the linked fresh-context continuation turn via an injected session launcher port.
  - Logs lifecycle events exclusively through `createServiceLogger("StateFileHandoff")` without credentials or raw user prompt secrets.
- **Settings UI (`packages/ui/src/settings/SystemPromptProfileSelector.tsx`, mounted via `packages/ui/src/settings/agent-behavior/SystemPromptProfileSettings.tsx` in Settings → Agent behavior)**:
  - Persists the default system-prompt verbosity selection under `AppSettings.systemPromptProfile` (`"frontier-full" | "local-compact-mid" | "local-minimal"`, default `"frontier-full"`).
  - Renders the three selectable profiles using Orvlet's `SegmentedControl` (zero native `<select>`), displays the auto-recommended tier for the active model, and shows exact startup-prompt tokens plus `%` of the loaded context window (`DESIGN.md` `text-ui-*` scale and semantic tokens).

## Invariants and safety boundaries

1. **Mandatory safety and approval preservation**:
   - Every compiled profile (`frontier-full`, `local-compact-mid`, `local-minimal`) MUST retain:
     - Authorized-use and malicious/destructive refusal rules.
     - Tool permission-mode compliance (a denied call means the user declined it; never retry verbatim).
     - Explicit confirmation before irreversible or outward-facing actions.
     - Truthful outcome reporting (never claim an action not taken or imitate an unavailable tool).
   - `verifyMandatorySafetyInvariants` validates all four invariants programmatically.
2. **Monotonic token reduction**:
   - For the same workspace and tool inputs, compiled prompt footprint strictly satisfies:
     `tokens(frontier-full) > tokens(local-compact-mid) > tokens(local-minimal)`.
3. **Byte-stable prefix caching**:
   - Compiled profile text is deterministic for identical inputs with no timestamps or random IDs in the stable prefix.
4. **Lossless, human-editable state-file handoff**:
   - Every handoff brief round-trips deterministically through Markdown (`parse(serialize(brief))` equals the normalized `brief`).
   - Bounds on each section prevent unbounded prompt inflation while returning explicit validation errors rather than silently dropping sections.
   - Fresh-session continuation explicitly links `sourceTaskId`, `handoffFilePath`, and `workspaceKey`, and leaves the source task history untouched.
5. **Local-first and privacy**:
   - Zero telemetry, zero network calls, zero credential logging, and `0600` permissions on written handoff files.

## Failure semantics

- Invalid profile IDs fail validation rather than silently switching to another profile; `fromCorePromptProfile(undefined)` defaults to `frontier-full` only when no profile was set.
- Handoff paths escaping the workspace/task storage root, traversing via `..`, or resolving through symlinks outside the root are rejected with `StateFileHandoffPathError` before any filesystem write or read.
- Malformed or missing required sections in an edited `.md` handoff file return a structured `StateFileHandoffParseError` naming the missing or invalid field so the user can fix the file without losing edits.
- If the continuation session launcher fails after the brief file is written, the written `.md` file remains intact on disk and the error surfaces to the caller with the saved file path.

## Verification

- Pure shared unit tests (`packages/shared/test/systemPromptProfiles.row3280.test.ts`, `packages/shared/test/stateFileHandoff.row3280.test.ts`): token ordering (`frontier-full` > `local-compact-mid` > `local-minimal`), mandatory safety invariants across all profiles, exact context `%` projections, model-tier auto-recommendations, Markdown brief serialization/parsing round-trips, and length bounds.
- Core runtime tests (`apps/orvlet-cli/packages/core/test/system-prompt-profile-runtime.row3280.test.ts`): `ContextBuilder` + runtime profile resolution, budget projection against real built-in tools, and `/handoff-file` command parsing.
- Service tests (`packages/services/test/stateFileHandoffService.row3280.test.ts`): `/handoff-file` and threshold-triggered writes, `0600` file permissions, path-traversal/symlink confinement, user edit re-read, workspace identity separation, and linked fresh-context continuation launch.
- UI tests (`packages/ui/test/systemPromptProfileSelector.row3280.test.tsx`): profile selection, auto-recommendation badge, exact startup-prompt token count and `%` context window display, and zero native `<select>`.

## Interaction with hash-only ReadFileState and post-compact restore (row 3320)

When in-place compaction runs alongside compact system-prompt profiles (`local-compact-mid`, `local-minimal`) on small or large windows (detailed in `specs/model-context-compaction.md`):

- Small-window profiles (`<= 16,384` tokens, typically `local-minimal`) keep ref-only post-compact file reminders (`maxFileTokens = 0`, at most 2 references) and `<= floor(contextWindow / 4)` summary output reserves so restored context never crowds out the compact startup prompt.
- Mid-window profiles (`<= 32,768` tokens, typically `local-compact-mid`) cap post-compact fresh file restoration at 3 files / 1,500 tokens per file / 3,000 tokens total while preserving `floor(contextWindow / 4)` output reserves.
- Live `ReadFileState` entries restored after compaction or hydrated from hash-only (`contentSha256`) session metadata never serialize raw file bodies into SQLite tool metadata, keeping both in-place compaction and `/handoff-file` sessions bounded in disk and heap footprint.
