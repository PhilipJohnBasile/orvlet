# Instruction controls

Three controls over what a task reads as instructions and memory: a per-task memory switch,
`AGENTS.override.md` precedence, and a visible size limit for instruction files.

Reference: Codex `thread/memoryMode/set` (`ThreadMemoryMode`), `AGENTS.override.md`,
`project_doc_max_bytes`.

## Per-task memory switch

Project memory (the `MEMORY.md` index in the prompt, the memory folder the memory tools use, and
extraction of new memories after turns) is on for every task when Settings turns memory on. The
task menu's **Use memory for this task** turns it off (and on again) for one task.

- **Scope.** The switch can only turn memory off for the task; it never turns on memory that
  Settings, a temporary chat (`specs/temporary-chat.md`) or the task type turned off. Effective
  memory = the runtime's memory setting at creation AND the task switch.
- **Off means:** no memory index in the prompt, no memory root for the memory tools (the memory
  folder loses its special read rule for this task), no extraction after turns. Memories already
  stored are kept; nothing is deleted.
- **Owner.** The CLI runtime that owns the session. `AgentRuntime.setTaskMemoryEnabled(enabled)`
  stores the choice as a session entry (`task_memory`, upsert, one per session), applies it to the
  running runtime (it re-reads the memory root and index the way `/reload` does, so the next model
  request uses it) and a resumed or rebuilt runtime restores it from the entry before its first turn.
  A fork does not copy the parent's switch: it starts with memory as Settings has it.
- **Protocol.** v4 command `setTaskMemory { enabled: boolean }` (no base revision; last write wins;
  the same value again is a no-op). Refused with `fault.taskMemory.unavailable` when memory is not
  available for the task. The runtime appends a memory-only `task_memory_changed` event; the
  projection sets `config.taskMemory = { enabled }` (additive). Hydration seeds it from the runtime.
  `config.taskMemory` is present only when memory is available for the task, so older clients and
  tasks without memory show nothing.
- **Interface.** The header's task menu shows a checkbox item **Use memory for this task** while
  `config.taskMemory` is present, for the task open in the pane (the pane that shows the task owns
  the dispatch; the menu asks it through a window event). Changing it shows "Memory is off for this
  task from its next message." or "Memory is on for this task from its next message.".
- **UI identity and lifetime.** The menu projection and request include the canonical workspace
  key (`workspaceIdentity?.trim() || workspacePath`) and session ID. Same-path remote workspaces
  never share an entry or listener. Each mounted pane holds a projection lease; disposing one pane
  cannot erase another pane's projection. The runtime snapshot remains authoritative: a request
  does not optimistically alter the checkbox. A pane that changes target or unmounts ignores late
  acknowledgements and releases only its own lease; split panes dispatch each request once.

## AGENTS.override.md

In every folder the runtime reads instructions from, `AGENTS.override.md` takes the place of
`AGENTS.md`: when both exist, only `AGENTS.override.md` is read. This lets a user keep a local,
uncommitted variant of a folder's instructions (add it to `.git/info/exclude` or `.gitignore`).

- Applies to the user file (`~/.orvlet/AGENTS.override.md` over `~/.orvlet/AGENTS.md`), the chain
  from the repository root to the working folder at task start, and nested files attached when the
  agent works in a subfolder (`specs/project-knowledge.md`, "Nested AGENTS.md files"). Each folder
  contributes at most one file.
- **Links.** A project's `AGENTS.override.md` or `AGENTS.md` that is a symbolic link is followed
  only when its real path stays inside the real repository root (without a repository: inside the
  folder it was found in), at task start as for nested files. A link that leads out is treated as a
  missing file, so the next name in the folder is used. A cloned repository therefore cannot pull
  another file (for example `../../.aws/credentials`) into the prompt; the rule does not depend on
  folder trust. The user file under `~/.orvlet` is the user's own and is not limited.
- The rule is one shared helper (`realPathStaysInside`, `packages/shared/src/node/realPathContainment.ts`)
  used by the runtime and by Settings → Instructions & rules, so the listing matches what the
  runtime reads: such a link is listed with the status **Blocked** and the reason "Ignored: links
  outside the project", its target is never read, and the next name in the folder is shown as
  loaded (an `AGENTS.md` beside an ignored `AGENTS.override.md` is not shadowed).
- The runtime's default priority list is `["AGENTS.override.md", "AGENTS.md"]`
  (`apps/orvlet-cli/packages/adapters/src/context/instruction-files.ts`); a configured
  `userInstructions.priorityFiles` still replaces it.
- The file is framed exactly like `AGENTS.md` ("Contents of <path> (workspace instructions):").
  Precedence against other tools is unchanged (`specs/config-inheritance.md`): it counts as project
  `AGENTS.md` content.
- Settings → Instructions & rules lists it as an Orvlet file ("Loaded by Orvlet"), and the
  `AGENTS.md` beside it as **Shadowed** with "Shadowed by AGENTS.override.md in the same folder"
  (`packages/services/src/config-inheritance/discovery.ts` mirrors the runtime walk). Other tools'
  files that import or duplicate the override file are handled like `AGENTS.md`.

## Size limit

- **Limits** (unchanged numbers, now documented and shown): each instruction file is read up to
  100 KiB; all workspace instruction files of a task together up to 200 KiB; a nested file attached
  later up to 32 KiB of text.
- A file truncated at a byte limit ends at a complete UTF-8 character boundary; the loaded prompt
  does not contain a replacement character caused by cutting through a multibyte character.
- **Truncation notice.** A file cut by either limit ends with
  `[Truncated: <file name> is <size>; only the first <limit> were loaded. The rest of this file was
  not read.]` in the prompt, so the model knows the text is incomplete. A workspace file that no
  longer fits at all is still named, with
  `[Not loaded: <file name> is <size>; the instruction files of this task together exceed 200 KB.]`,
  instead of being dropped silently (the `user_instructions_budget` diagnostic stays).
- **UI warning.** Settings → Instructions & rules shows, for each Orvlet instruction file over a
  limit, the **Truncated** badge and the status "Loaded by Orvlet. Warning: this file is <size>;
  only the first <limit> reach the model." (or, with the status Off, "Not loaded: this file is
  <size> and the instruction files together exceed 200 KB."). The discovery applies the same
  per-file and total limits in the same order as the runtime.
- The limits are fixed; there is no setting to raise them in this change.

## Verification

- `apps/orvlet-cli/packages/adapters/test/context-instruction-overrides.test.ts`: override
  precedence per folder (root and subfolder, user file), the nested-file lookup preferring the
  override, truncation at the per-file and total limits with the notice, a budget-exhausted file
  named as not loaded, and links out of the repository (or, without one, out of the folder) not
  followed at task start.
- `apps/orvlet-cli/packages/core/test/task-memory-switch.test.ts`: the switch never enables memory
  that is off or unavailable, turning it off persists a session entry and clears the memory root and
  index (so extraction finds no root), the same value again is a no-op, a new runtime restores the
  choice and an unreadable choice fails closed; and the truncation notice text.
- `apps/orvlet-cli/packages/bootstrap/test/v4-permission-profile-memory.test.ts` (the real agent
  over stdio with a scripted model): `AGENTS.override.md` replaces `AGENTS.md` in the request; the
  memory index is in the first request, `setTaskMemory` is accepted then a no-op, the projected
  `config.taskMemory` changes, the next request has no memory index, and after restarting the agent
  the resumed task still has none.
- `packages/services/test/configInheritance.test.ts` (added cases): the override listed as active
  and `AGENTS.md` shadowed; the size warning; an `AGENTS.override.md` linking out of the repository
  (and, without one, out of the folder) listed as ignored without its target being read, with the
  `AGENTS.md` beside it active, and a link inside the repository followed.
- `packages/ui/test/taskMemoryControl.test.ts`: workspace identity isolation, split-pane lease
  cleanup, one-dispatch semantics and late acknowledgement suppression.
- `scripts/verify-task-policy-controls.mjs`: isolated Electron acceptance of the production
  task-memory menu and controller, alongside permission-profile and shell-environment controls.
  The menu's projection comes from a fixture session adapter; the real stdio runtime test above
  separately qualifies enforcement, prompt effects and restart persistence. Neither fixture
  claims a live remote host or a packaged full application.
- `scripts/verify-task-policy-controls.mjs --joined` uses the actual built desktop application's
  task menu, SessionPane controller, connection lease and Local Host with a real agent and scripted
  loopback model. The gate compares the model's requests before and after the menu toggle and after
  a full app restart; the runtime snapshot must drive the checkbox. No fixture dispatch adapter may
  substitute for this path. A second task retains its own enabled memory while the original task is
  off; re-enabling the original restores its next request's index without deleting its memory file.
  The fixture identifies actual composer requests separately from memory-extraction subagent
  requests and checks the original task's persisted runtime events. Its profile is disposable and
  its provider has no credentials.
