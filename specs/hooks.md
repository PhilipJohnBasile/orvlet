# Lifecycle hooks

Hooks run a user-configured command or process at fixed points of a session. They are local: a
hook receives the event as JSON on stdin and nothing is sent anywhere by Orvlet.
## Sources and trust
- **User hooks** live in `~/.orvlet/cli/config.json` under `hooks` (`enabled`, `timeoutMs`,
  `maxOutputBytes`, `events`). Settings → Hooks creates, edits and deletes them.
- **Project hooks** live in the project's `orvlet.json` or `.orvlet/config.json`. They run only
  in a trusted folder, and every declaration still needs its own review and trust
  (`security/workspace-hook-trust-v1.json`; `specs/tool-approvals.md`, "Folder trust"). Every
  event below goes through the same admission; no event bypasses review.
  - **Pre-dispatch script integrity re-verification (row 3311):** When a project hook declaration
    unambiguously identifies a direct workspace entry script (POSIX command or `process` hook
    invoking a safe workspace-relative path directly or via a known script interpreter `sh`, `bash`,
    `zsh`, `node`, `python`, `python3`, `ruby`, `perl`, optionally prefixed with
    `"$ORVLET_PROJECT_DIR"/` or `"$CLAUDE_PROJECT_DIR"/` for command hooks or
    `${ORVLET_PROJECT_DIR}/` or `${CLAUDE_PROJECT_DIR}/` for process hooks; commands with shell
    metacharacters, newlines, non-ASCII whitespace, custom shells, absolute paths, or `..` segments
    stay declaration-level), discovery opens the file directly with `O_RDONLY | O_NONBLOCK |
    O_NOFOLLOW` (closing the stat-to-open TOCTOU window). Windows has no `O_NOFOLLOW` (Node's flag is
    undefined there), so the open follows a leaf symlink or junction. On Windows, discovery therefore
    `lstat`s the path after the open and records `unverifiable` unless it is a regular file with the
    same device and file id (bigint) as the opened handle. A link at open time, or a swap after it,
    cannot pass. A dangling link opens there as `ENOENT`, so a path that fails to open but still
    `lstat`s records `unverifiable`, not `missing`. It then verifies via `fstat` that it is a single-
    link regular file (`isFile()`, `nlink === 1`, `size <= 16 MiB`) whose parent directory resolves
    inside `realpath(cwd)`, hashes bytes directly from the opened file descriptor (and re-verifies
    `isFile()` + `nlink === 1` after reading, under bounded concurrency of 8 and a 5 s discovery
    budget), and includes `scriptEntry` in `hookDeclarationDigest`. A missing path records
    `missing`; a symlink, hardlink (`nlink > 1`), FIFO/device/directory, symlinked ancestor escape,
    unreadable, oversized, or timed-out script records `unverifiable`. Both evaluate to
    `blocked_untrusted` with reason `workspace_hook_script_unavailable` and cannot be trusted or
    dispatched. Immediately before spawning a trusted project hook,
    `WorkspaceHookRuntimeAdmission.verifyScriptEntry` re-opens and re-hashes the entry script in
    the execution `cwd` within the hook's timeout and re-checks admission: a SHA-256 mismatch
    blocks dispatch with `workspace_hook_declaration_changed`, and a missing, symlink/hardlink-
    swapped, unreadable, timed-out, or aborted script blocks dispatch with
    `workspace_hook_script_unavailable`.
  - **Managed worktree hook trust inheritance (row 3311):** For local workspaces under
    `<dataBaseDir>/.orvlet/worktrees/<repoHash>/<taskId>`, `resolveWorkspaceHookTrustIdentity`
    (`packages/shared/src/managed-worktree/trust-identity.ts`) maps hook trust lookup to the
    corresponding path in the source repository only after canonical `realpath` verification of all
    links: `<worktreeRoot>/.git` is a non-symlink regular file (`realpath(dotGit) === dotGit`)
    pointing (`gitdir:`) to `<common>/worktrees/<id>`, `<admin>/gitdir` points back to
    `<worktreeRoot>/.git`, `<admin>/commondir` resolves to `<common>`, and `<sourceRoot>/.git` is a
    non-symlink directory resolving to `<common>` under canonical `sourceRoot`. Any failed check or
    I/O error fails closed to the workspace's own path with no inheritance. Remote workspace
    identities (`remote:...`) never enter local worktree resolution, never merge with local paths,
    and keep their remote host namespace bound to the execution `workspacePath`.
    Verify the bucket against the SHA-256 prefix of the canonical Git common directory. Settings and
    the runtime may consult a matching source declaration for that checkout. Keep task, policy, review,
    new grants and revocations scoped to the actual workspace. Never copy a grant. An inherited run
    requires both policies to permit it. Before dispatch verify the same checkout, Git links, current
    source grant and entry digest again. Any failure blocks the inherited run. Revoke a source approval
    in the source project to remove it for every linked checkout.
    Direct grants must still exist on disk for the exact workspace and declaration at dispatch.
    A cached approval cannot survive revocation by another session or CLI, an unreadable store
    or a corrupt document. Verification is read-only and cannot create or repair a grant.
    Before each project hook dispatch, re-read folder decisions for the executing workspace
    and any source it borrows from. A missing, invalid or revoked decision prevents execution,
    even while a session stays open. Concurrent readers must never reinstate an older decision.
    Settings and CLI inspection show borrowed approval only when both folders allow automation.
    A persisted grant belongs to its exact identity. Never search old symlinks for a grant based
    on where they point today. An alias-only grant requires review at the canonical source
    before a checkout can borrow it. Direct grants and revocations stay at their original identity.
  - **Fail-closed atomic JSON config writes (row 3311):** Saving hooks (`hooksService`) and
    toggling skills (`skillsService`) update `config.json` through `readJsonObjectFileForUpdate` and
    `updateJsonObjectFile` (`packages/services/src/fs/atomicFileUtils.ts`), serialized through a
    per-path async write queue so concurrent hook and skill toggles never clobber each other. Only
    `ENOENT` starts from `{}`; unreadable files, invalid JSON, or non-object JSON roots fail closed
    with `JsonObjectFileUnreadableError` without modifying the original file, and corrupt or
    non-object JSON additionally writes an exclusive (`flag: "wx"`, mode `0600`) safety copy at
    `<filePath>.corrupt.<timestamp>.bak` before failing. Valid updates re-read immediately before
    modifying only their owned field and replace the file atomically through
    `atomicWritePrivateTextFile` (`flag: "wx"`, mode `0600`, same-directory temp and rename, and
    `ensureSingleLink`).
- **Managed hooks** come from the administrator's `managed-requirements.json` (`hooks`;
  `specs/managed-policy.md`, "Managed hooks"). They run in every task, whatever `enabled` says,
  before the other hooks of each event, and fail closed unless the administrator wrote
  `onFailure: "allow"`.
- **Plugin hooks** are admitted with their plugin. An event name Orvlet does not know is reported
  as a plugin diagnostic and not run.
- Hooks from other tools (`.claude/settings.json`) are listed read-only and never run
  (`specs/config-inheritance.md`).
- **SDK hooks** are functions of the program that embeds the agent, registered through the SDK
  (`specs/sdk-host-control.md`, rows 1758 and 1828). They are added after the configured hooks of
  each event, never replace or reorder them, and do not unlock project hooks. Only they may answer a
  `PostToolUse` event with `updatedToolOutput` (a replacement result of any tool); a command, plugin,
  project or managed hook that does is ignored and logged.
- **Extension handlers** (`orvlet.on(event, …)`, `specs/extensions.md`) receive the same events
  after the configured hooks. They only observe, except a `tool_call` handler of an extension the
  user allowed to intercept tool calls, which may block the call or change its input.

`events` maps an event name to matchers: `{ "matcher": "Bash|Edit", "hooks": [{ "type":
"command", "command": "…" }] }`. An empty matcher or `*` matches everything; a name list
(`A|B`) matches exactly; anything else is a regular expression.
## Input
Stdin is one JSON object with Orvlet's camelCase fields plus Claude Code's snake_case names:
`session_id`, `hook_event_name`, `permission_mode`, `cwd`, `transcript_path` (a temporary JSONL
file holding the prompt or the response where the event has one), `agent_type` and, for tool
events, `tool_name`, `tool_input` and `tool_use_id`. Environment: `ORVLET_SESSION_ID`,
`ORVLET_PROJECT_DIR` and the `CLAUDE_*` equivalents; plugin hooks also get their plugin paths.
## Events
| Event | When | Matcher value | Extra input | Output honored |
|---|---|---|---|---|
| `SessionStart` | First turn of a session (and resume, clear, compact) | `source` | `source`, `model` | Context |
| `UserPromptSubmit` | Before a prompt is sent | — | `prompt`, attachments summary, `prompt_origin` (`user`, or `external_content` for outside text added through ACP external content, `specs/acp.md`) | Context; block the prompt. A guide that joins a running turn (a user guide, or an ACP external-content guide) also runs these hooks with its own origin; a blocked guide is refused (`blocked_by_hook`) and never queued, and context output is ignored for guides |
| `PreToolUse` | Before a tool runs | tool name | `tool_input`, risk | allow / ask / deny / defer, changed input, context. `defer` stops a headless or SDK run at the call so a person can decide later (`specs/sdk-host-control.md`, row 1828); where nobody can, it is an ask |
| `PermissionRequest` | When a tool needs approval | tool name | reason, suggestions | allow (with rules or changed input) / deny |
| `PostToolUse` | After a tool succeeds | tool name | `tool_response` | Context |
| `PostToolUseFailure` | After a tool fails | tool name | `error`, `is_interrupt` | Context |
| `Stop` | The agent is about to finish its turn | — | `last_assistant_message`, `stop_hook_active` | `decision: "block"` continues the turn (at most 3 times) |
| `SubagentStop` | A subagent (Agent tool) finished | agent type | `agent_id`, `agent_type`, `subagent_session_id`, `outcome` (`completed`, `failed`, `cancelled`), `last_assistant_message`, `stop_hook_active: false` | None |
| `PreCompact` | Before the conversation is compacted | `manual` or `auto` | `trigger`, `compactTrigger` (`manual`, `auto`, `reactive`, `partial`, `session_memory`), `custom_instructions` | None |
| `SessionEnd` | A started session is closed (task closed, app quit, idle session released) | `reason` | `reason` (`other` today; `clear`, `logout`, `prompt_input_exit` are reserved) | None |
| `Notification` | Orvlet shows a permission prompt the user must answer | `notification_type` | `message`, `title`, `notification_type: "permission_prompt"` | None |
| `PreModelSwitch` | Before the task's model changes (the model menu, `/model`, a submission or a guide that carries another model) | the new model `provider/model` | `from_model`, `to_model`, `source` (`command`, `submission`, `guide`) | Block the switch |
| `PostModelSwitch` | After the task's model changed | the new model `provider/model` | `from_model`, `to_model`, `source` | Context |
| `Interrupt` | The user stopped a running top-level turn (Stop, Escape, an ACP `session/cancel`, Send now) | `trigger` | `trigger` (`stop` or `send_now`), `phase` (the turn phase that was running) | None |
| `PostCompact` | A compaction finished and the conversation was replaced (rows 1823, 1842) | `manual` or `auto` | `trigger`, `compact_trigger`, `messages_after` | None |
| `CwdChanged` | The task's working folder changed (`/cd`, or a shell command that changed it) | — | `old_cwd`, `new_cwd` | None |
| `FileChanged` | A file named in the hook's matcher (`.envrc\|.env`, relative to the working folder) was created, changed or removed | file name | `file_path`, `event` (`add`, `change`, `unlink`) | None |
| `InstructionsLoaded` | An instruction file (`AGENTS.md`, a user instruction file) was loaded | `load_reason` | `file_path`, `load_reason` (`session_start`, `nested_traversal`, `reload`) | None |
| `ConfigChange` | The user's or the project's settings file changed while the task was open | `source` | `source` (`user_settings`, `project_settings`), `file_path` | None |
| `WorkspaceFolderAdded` | A project folder was added to the task's project | — | `folder_path` | None |
| `StopFailure` | A turn ended because the model provider failed | the error code | `error`, `error_details` | None |
| `TaskCreated` | The agent added an item to the task list (`TodoWrite`) | — | `task_id`, `task_subject` | None |
| `ElicitationResult` | An MCP server's form or link request was answered | server name | `mcp_server_name`, `action` (`accept`, `decline`, `cancel`), `elicitation_mode` (`form`, `url`); never the entered values | None |
| `PermissionDenied` | The approval reviewer (Auto-review) refused a call | tool name | `tool_name`, `tool_input`, `tool_use_id`, `reason` | None |
| `AssistantDisplay` | An assistant message is complete (row 1918) | — | `message_id`, `assistant_message` (the text exactly as stored) | `hookSpecificOutput.displayText` rewrites the shown text, `hide: true` hides the message; nothing else is honored |
### Runtime events (row 1823)
The ten events from `PostCompact` to `PermissionDenied` only observe, like `SessionEnd`: output, exit
code 2 and context are ignored, a run is never shown as having blocked anything, a failure is logged,
and none is awaited by the action that raised it (a slow hook never delays the task). A subagent
child task and a closing session run none of them; the parent session owns the configured hooks.
They go through the same trust, admission and `onFailure` rules as every other event.

- Sources: `CwdChanged` is raised by the runtime's working-folder setter; `InstructionsLoaded` when
  the first turn reads the context sources, when `/reload` reads them again and when a folder's
  nested `AGENTS.md` is attached; `PostCompact` after any compaction that replaced the conversation
  (manual, automatic, reactive); `StopFailure` when a turn ends with a provider-attributed error;
  `TaskCreated` for each `TodoWrite` item whose text was not in the previous list;
  `ElicitationResult` by the MCP elicitation handler after the answer; `PermissionDenied` by the
  tool executor when the approval reviewer's denial resolves a call.
- `FileChanged`, `ConfigChange` and `WorkspaceFolderAdded` need an event source: the runtime
  watches the names a `FileChanged` matcher lists (names only; no globs or regular expressions),
  the user and project settings files when a `ConfigChange` hook exists, and the project's folders
  when a `WorkspaceFolderAdded` hook exists. Watching starts with the first turn, follows the working
  folder, reads only existence and timestamps, stops with the task, and does nothing while no such
  hook is configured. A change is reported after a 150 ms settle; a folder added is noticed at the
  start of the next turn.
- Extension handlers see the same events (`specs/extensions.md`).
- Verification: `apps/orvlet-cli/packages/bootstrap/test/hook-runtime-events-rows-1823-1842-1895.test.ts`
  (real app, real command hooks: CwdChanged, InstructionsLoaded session start and nested,
  FileChanged add/change, ConfigChange, StopFailure from a provider 400, TaskCreated, PostCompact),
  `apps/orvlet-cli/packages/core/test/hook-runtime-events-row1823.test.ts` (ElicitationResult through
  the real handler, PermissionDenied through the real executor, WorkspaceFolderAdded through the real
  watcher) and `core/test/hook-events.test.ts` (declaration everywhere, observation-only output).
### Display hooks (row 1918)
An `AssistantDisplay` hook may transform or hide an assistant message **as it is shown to the user**
without changing what is stored or sent to the model. It runs once per complete assistant message
(each model step that wrote text), awaited and bounded by the hook's timeout, after the step's text
is final. Output: `{"hookSpecificOutput": {"hookEventName": "AssistantDisplay", "displayText": "…"}}`
shows that text instead; `"hide": true` hides the message (it wins over `displayText`); any other
output, exit code 2, `continue`, `decision` and context are ignored, and a failing or timed-out hook
shows the stored text. When several hooks answer, the last one wins.

- Storage: the stored message and its parts are never rewritten. The override is kept in the assistant
  message's metadata (`assistantDisplay`) and announced with an `assistant_display_updated` event
  (`entityId` = the assistant message id, `text` or `hidden`). The next model request is built from
  the stored text, so the model never sees the rewrite.
- Clients: the protocol projection applies the event to the message's `assistantText` row (`text`
  replaced, `displayRewritten: true`, or `hidden: true`, which the desktop does not draw) and cold
  hydration replays it from the metadata, so a reload shows the same thing. The terminal UI draws the
  override in place of the message's text parts (a hidden message draws only its thinking and tool
  rows); its `turn_complete` guard keeps comparing with the stored text, so the original is not added
  again. Copy, search and export in the clients use what the client holds; `orvlet -p` and JSON output
  print the stored response (they are machine output, not the drawn transcript), and ACP clients
  receive the stored text and the `assistant_display_updated` event.
- Streamed text appears as the model writes it; the rewrite or hiding replaces it when the message
  completes. Hooks only run in tasks that have one configured (user, plugin or project hooks, with
  the usual review and trust).
- Verification: `apps/orvlet-cli/packages/bootstrap/test/hook-assistant-display-row1918.test.ts`
  (real app and command hook; live and cold projections; stored text and next request unchanged;
  hide), `apps/orvlet-cli/packages/tui/test/assistant-display-row1918.test.tsx` (terminal UI).
### Compaction and prompt submission (row 1842)
`PreCompact` and `PostCompact` run before and after a compaction (matcher `manual` or `auto`). A
`UserPromptSubmit` hook runs before the prompt is sent and before it is stored: exit code 2 (or
`decision: "block"`) refuses it (nothing is sent, nothing is stored, the reason is the turn's
answer) and `additionalContext` is added to the conversation before the model request and stays in
the history for the next turns.
### Background command hooks (row 1895)
A command hook with `"async": true` starts after the action that raised it and does not make the
action wait. It has its own timeout (`timeoutMs`, else `hooks.timeoutMs`); on timeout it is stopped
and shown as timed out. Its output, exit code 2 and `onFailure` cannot block, change input or add
context for that action. Verification: the same bootstrap test file (an async hook that would exit 2
after 1.5 s; one with `timeoutMs: 400` that takes 8 s).

- `SubagentStop`, `PreCompact`, `SessionEnd` and `Notification` only observe. Exit code 2,
  `continue: false`, `decision` and context are ignored, a run is never shown as having blocked
  anything, and a hook failure is logged without affecting the subagent, the compaction, the
  close or the prompt. Unlike Claude Code, `SubagentStop` cannot keep a subagent running.
- `SubagentStop` runs in the parent session, which owns the configured hooks; subagent sessions
  run no hooks of their own. It starts after the subagent's cleanup (its background work sealed,
  and cancelled after Stop) and is not awaited: a slow hook never delays Stop or the parent turn.
  It is bounded by the hook's timeout, like every hook.
- `SessionEnd` runs at most once per session and only for a session whose `SessionStart` ran;
  closing a session that never started a turn runs nothing. Closing first closes admission (no new
  turn can start: "The session is closing; no new turn can start."), then runs `SessionEnd`, then
  shuts the session's execution environment down; the hook is bounded by its timeout.
- `Notification` does not delay the prompt or the `PermissionRequest` race. Orvlet's own desktop
  notifications (`specs/tool-approvals.md`) are unchanged; idle-prompt notifications are not sent.
### Model switches
- A model switch is a change of the task's session model: the model menu or `/model` (`source:
  "command"`), a submission that carries a different model (`"submission"`), or a guide message
  that carries one (`"guide"`). A submission whose model equals the current one is not a switch,
  and an execution-scoped model (a scheduled task's temporary provider, a routed or delegated step)
  never runs these hooks. The first model of a new task is not a switch either (there is no
  `from_model`).
- `PreModelSwitch` runs before anything changes. Exit code 2, `continue: false` or
  `decision: "block"` blocks the switch: the task keeps its model, nothing is persisted, and
  - from the model menu or `/model` the command fails with "A PreModelSwitch hook blocked the
    switch to <model>: <reason>";
  - from a submission or a guide the message is still delivered and runs on the current model;
    the hook's blocked row in the transcript names the reason.
  A failed or timed-out hook does not block unless it is set to block on failure (below).
- `PostModelSwitch` runs after the new model is applied and persisted. Its context is added to the
  conversation as a hook reminder before the next model request, exactly like `SessionStart`
  context. Blocking output is ignored (the switch already happened).
- Only the configured hooks see the model names; nothing is sent anywhere.
### Interrupts
- `Interrupt` runs when a regular top-level turn ends cancelled because the user stopped it:
  Stop in the desktop, Escape in the terminal UI, `session/cancel` from an ACP client, and Send
  now (which stops the turn to send the queued messages; `trigger: "send_now"`). It does not run
  for a subagent turn, while the session is closing, or when Orvlet stopped the turn itself (a
  turn stalled after the Mac woke from sleep, the protocol runtime stopping).
- It only observes, like `SessionEnd`: output is ignored, and it is started after the turn's
  cancelled outcome was recorded and is not awaited, so a slow hook never delays the stop or the
  next turn. It is bounded by the hook's timeout.

- A hook command inherits the agent's environment through the shell environment policy
  (`specs/shell-environment-policy.md`): secret-looking variables are removed unless the project's
  policy allows them; the hook's own plugin variables are kept.
## MCP tool hooks
A user can make a hook call a tool of a configured MCP server instead of running a command. They
live only in the user's own configuration file (`~/.orvlet/cli/config.json`, the same file the
desktop and the CLI read) under `mcpToolHooks`; projects, plugins, CLI flags and environment
variables cannot declare them. They are not shown or edited in Settings → Hooks, which keeps the
key unchanged when it saves the file. An invalid `mcpToolHooks` value is reported as a
configuration diagnostic and ignored; the rest of the file still loads.

```json
{
  "hooks": { "enabled": true },
  "mcpToolHooks": {
    "PostToolUse": [
      {
        "matcher": "mcp__github__.*",
        "server": "audit",
        "tool": "record_call",
        "arguments": { "channel": "security" },
        "inputArgument": "event",
        "timeoutMs": 30000
      }
    ]
  }
}
```

- `hooks.enabled` is their master switch too. `enabled: false` turns one off. `matcher` works like
  a command hook's matcher. They run after the command hooks of the same event, in file order.
- The call is `arguments` plus, when `inputArgument` is set, the hook's input JSON (the same object
  a command hook reads on stdin) under that name. It is a normal tool call of
  `mcp__<server>__<tool>`: it goes through the offered-tool gate, permission rules, the mode, the
  command sandbox, `PreToolUse`/`PermissionRequest` command hooks and approvals exactly as if the
  model had called it, and it appears in the transcript as a tool row. A hook gets no approval the
  model would not get; in Ask before changes the user is asked, and a denied call is a hook
  failure. A tool that is not connected (or turned off for the task) is a hook failure.
- Hooks raised by a tool call inherit the admitted tool names of the model request that
  produced that call, including the deferred tools admitted for that step. The same set follows
  `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PermissionRequest` and a permission-prompt
  `Notification`, including nested input-read approval. An excluded hook tool fails at the
  existing offered-tool gate before approval or the MCP server runs; an empty admitted set
  admits no tools. This execution context is not part of the hook input JSON.
- Hooks outside a tool execution have no model-request admission set and retain the existing
  runtime-internal call path. They must not borrow a previous step or another turn's set.
- MCP tool hooks do not run for a tool call that an MCP tool hook itself made (no recursion); the
  command hooks of that call still run.
- The tool's result is read like a command hook's stdout: `structuredContent`, or else the text
  content, when it is a JSON object matching the hook output schema below, is the hook's output.
  Any other result is diagnostics. An `isError` result is a hook failure.
- Timeout: `timeoutMs`, else `hooks.timeoutMs`, else 60 seconds; it bounds the whole call,
  including an approval the user has not answered yet.
## Replacing an MCP tool result
- A `PostToolUse` hook may return `hookSpecificOutput.updatedMCPToolOutput` (Claude Code's name)
  for a call of an MCP tool (`mcp__…`): an MCP result object (`content` blocks, optional
  `structuredContent`, `isError`) or a string (one text block). The model then sees the replacement
  instead of the server's result.
- Only hooks the user configured may replace a result: the user's configuration and CLI flags or
  environment (`source.kind` `user` or `internal`) and the user's MCP tool hooks. A project hook,
  a plugin hook or an extension handler that returns it is ignored and logged
  (`hook.mcp_output_replacement.refused`). For any tool that is not an MCP tool it is ignored.
- When several hooks replace the result, the last one wins. The replacement is at most 1 MB
  of JSON; a larger one is ignored and logged.
- The transcript shows that the result was replaced: the replacement becomes the call's result
  and ends with the text block
  `[This MCP tool result was replaced by a PostToolUse hook configured by the user.]`, which the
  tool row shows and the model receives, and the result carries
  `_meta["orvlet/replacedByHook"] = { source }` naming the hook. The server's original result is
  not kept in the transcript.
## Output
Exit code 0 with JSON on stdout is parsed as hook output (`continue`, `decision`, `reason`,
`systemMessage`, `additionalContext`, `hookSpecificOutput`); plain stdout is diagnostics. Exit
code 2 blocks where the event allows blocking, with stderr as the reason. Any other exit code is a
hook failure: it is shown on the hook's row and does not block. `hookSpecificOutput.hookEventName`
must name the running event.

When several hooks answer a `PreToolUse` event, the strictest decision wins (deny, then defer, then
ask, then allow) and the reason reported is the winning decision's, so a later `allow` never replaces
the reason of an earlier `deny`.
## Fail-closed hooks
Each command or process hook has an **If this hook fails** setting, `onFailure`: `"allow"` (the
default) or `"block"`. A hook *fails* when it cannot start, times out, exits with a status other
than 0 or 2, or prints JSON that is not valid hook output. A run the user cancelled (Stop) is not a
failure.

- With `allow` nothing changes from before: the failure is shown on the hook's row as a warning and
  the action continues. Existing configurations, which have no `onFailure`, behave exactly as before;
  Settings writes the key only when it is `block`.
- With `block` the failure blocks the action exactly like exit code 2, with the reason
  `Hook "<status message or command>" failed and is set to block on failure: <error>` (`timed out`
  for a timeout). The hook's row is recorded as blocked with that reason. It applies to the events
  that gate an action: `PreToolUse` and `PermissionRequest` (the tool call is denied and the model
  is told why), `UserPromptSubmit` (the prompt is not sent) and `PreModelSwitch` (the task keeps
  its model). On every other event, including `Stop` (whose block would keep the turn running) and
  the observing events, `onFailure` has no effect.
- An `async` hook runs after the action started, so `onFailure` is ignored for it.
- Scope: the user's own hooks (`~/.orvlet/cli/config.json`, edited in Settings → Hooks, which shows
  the setting for the four gating events) and plugin hook files. Project hooks are reviewed by
  digest (`security/workspace-hook-trust-v1.json`) and always fail open; Settings says so instead
  of offering the setting. Administrator-managed hooks (`specs/managed-policy.md`, "Managed hooks")
  default to `block`: a managed hook without `onFailure` fails closed.
- Verification: `apps/orvlet-cli/packages/bootstrap/test/hook-managed-guard-row1647.test.ts` (a
  minimal managed-requirements.json guard with no `onFailure` denies a Bash call when it times out
  while the user's hooks are off; the administrator's `allow` lets it run; no file runs no guard),
  `apps/orvlet-cli/packages/core/test/hook-fail-closed-row1647.test.ts` (runner
  semantics) and `apps/orvlet-cli/packages/bootstrap/test/hook-fail-closed-row1647.test.ts` (a real
  app, real command hooks and a scripted loopback model: a timed-out `block` guard denies a Bash
  call that then never runs, the same guard set to `allow` lets it run).
## Verification
- `apps/orvlet-cli/packages/bootstrap/test/hook-model-switch-interrupt.test.ts` (a real app, a
  real session store, a scripted loopback model and real command hooks): PreModelSwitch blocks the
  model menu and a submission's model (the turn runs on the old model), PostModelSwitch context
  reaches the next model request, no hook for an unchanged model; Interrupt runs once for a stopped
  turn with its trigger, not for a completed turn, a closing session or a stop Orvlet made itself.
- `apps/orvlet-cli/packages/bootstrap/test/hook-mcp-tool.test.ts` (a real app and a real stdio MCP
  server fixture configured in the user's config file): an MCP tool hook is asked for approval in
  Ask before changes like the model's call, a denied hook call never reaches the server, it does
  not recurse, its JSON result blocks a tool; a user `PostToolUse` hook replaces an MCP result
  with the note; project and plugin hooks cannot replace a result.
- `apps/orvlet-cli/packages/bootstrap/test/hook-mcp-tool-replay-row1398.test.ts` uses the
  installed MCP SDK's stdio server with a disposable user configuration and SQLite store.
  It checks canonical storage, cold conversation materialization and resumed provider delivery,
  including the replacement disclosure and absence of the original result. Permission answers
  are injected in that suite; native approval, visible tool rows and cold desktop replay require
  the separately guarded row 1398 desktop fixture and independent runtime review.
- Importing the native fixture is inert. Its explicit command entry requires the coordinator's
  pinned build binding and a fresh output directory whose canonical location is outside the
  candidate and current source, including root equality, symlink ancestors and macOS temp aliases.
  Output admission precedes all directory writes; the created directory is canonicalized again
  before use. Filesystem controls qualify this guard without acquiring an app or model resource.
- Native profile isolation canonicalizes the pending SQLite path before comparing it with the
  disposable home, including macOS temp-directory aliases. Cleanup must preserve a prelaunch
  failure when no profile was recorded. Consecutive approvals wait within a bounded deadline for
  the visible permission panel to name the exact next tool before submitting the normal UI answer;
  a stale prior panel or a different tool never receives that answer.

`apps/orvlet-cli/packages/core/test/hook-events.test.ts` (new events: schemas, stdin payloads,
observation-only output, SessionEnd once, failures logged),
`apps/orvlet-cli/packages/bootstrap/test/folder-trust-hook-policy.test.ts` (trust policy),
`apps/orvlet-cli/packages/core/test/workspace-hook-script-verify.row3311.test.ts` (pre-dispatch
script integrity re-verification, digest binding, missing/unverifiable fail-closed, timeout/abort
bounds), and `packages/services/test/atomicConfigAndHookTrust.row3311.test.ts` (fail-closed atomic
JSON config writes for hooks and skills, managed worktree `commondir` trust inheritance and remote
identity isolation).

Native row1398 replacement acceptance expands the owning session’s collapsed completed work history through its ordinary history trigger before requiring the completed lookup card. History content is unmounted while collapsed. The exact completed status, visible replacement and disclosure, original-output exclusion, cold same-session replay and next provider-request assertions remain required.

Multiline and JSON MCP output is rendered as visible CodeViewer lines in open Shadow DOM. Native row1398 acceptance reads those rendered lines after the viewer mounts, retaining the visible replacement, user disclosure and original-output exclusion assertions. Compact text uses the ordinary result surface. Each observation records bounded rendered and light-DOM text plus a result screenshot before assertions, so a failed observation retains the surface being tested.
## Row 1398 acceptance shutdown evidence
The fixture owns the Electron Main child captured at acquisition. Natural app.quit may close the evaluation transport before the RPC returns. Only the pinned Playwright message `electronApplication.evaluate: Target page, context or browser has been closed` is eligible for deferred classification. It must still wait for that captured child, require exit code 0 and no signal, and record the message only after positive evidence. Other errors, unknown child, timeout, signals or nonzero exit fail. Cleanup preserves original assertion failures, closes the provider independently, and never force-terminates or retries a stale app handle. Owned descendant closure remains an independent native supervisor gate.

Preparation requires explicit SHA-pinned new full stock build binding and exact clean main commit; accepted snapshot commit must match. Unchanged stock verifier checks the full snapshot, dependency/native namespace and build closure; scoped reuse is forbidden. Historical origins remain pinned. Changed production guard paths require an explicit pinned root reconciliation review of old/new hashes. Planning grants no native lease.

The cold result observer opens history as it mounts and requires the exact completed lookup within the bounded deadline. While a blocking approval hides the composer, cancellation focuses the visible pending record option and sends Escape through the focused task's ordinary Stop command; it never answers that approval. Cancelled lifecycle and zero peer calls remain mandatory.
