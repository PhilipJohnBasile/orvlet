# /reload: pick up changed instructions, skills and memory

## Goal

A task reads its instructions (`AGENTS.md` and the user instruction files), its skill catalog, the
memory index (`MEMORY.md`) and extension context once, when its first turn starts
(`ensureContextInitialized` in `core/src/runtime/methods/context.ts`). Editing an `AGENTS.md` or
adding a skill while the task is open therefore had no effect until a new task. `/reload` makes the
open task read them again, without restarting it and without losing the conversation.

## Behavior

- `/reload` (no arguments) is a builtin slash command in the desktop composer and in the CLI. It is
  a local command: it sends nothing to the model and uses no tokens.
- It re-reads, for the task's own workspace (`workspaceRoot`, the folder the task started in, not a
  folder a shell command changed into; remote workspaces read on their own Host through the same
  ports):
  - the instruction files (the context source snapshot: `AGENTS.md` and user instructions, the
    project context and environment facts);
  - the skill catalog (the skill port's discovery);
  - the memory folder and its `MEMORY.md` index (when memory is enabled for the task);
  - extension context providers (`specs/extensions.md`).
- It does not restart MCP servers (`/mcp` does), change hooks, the model, the agent profile,
  permission rules or approvals, and it never widens what a task may do: skills and instructions
  are text for the model; tools keep every approval.
- The next model request of the task is built from what was reloaded (the context prefix is rebuilt
  on every turn from these fields, `rebuildContextPrefix`). The provider's prompt cache for the old
  prefix is not reused after a change, which the reply mentions.
- The reply is shown as a notice row in the conversation (event `context_reloaded`, marker
  `contextReloaded`, pinned outside the collapsed "Worked for" group) and printed by the CLI. Like
  the model fallback notice it is a live event: after a restart the transcript keeps the `/reload`
  message, not the reply. It is a short local response, for example: `Reloaded instructions (2 files), 14 skills
  (1 added: pdf-tools; 1 removed: old-skill) and the memory index. The next message uses them.`
  When nothing changed it says so. A source that cannot be read is reported
  (`Skills could not be read: …`) and the previous value is kept for that source only.
- `/reload` runs as a turn of its own (`TurnStarted` + `TurnComplete` with the response, like
  `/rewind` status), so it is ordered with the task's other input by the runtime command queue: it
  waits for a running turn and is never applied in the middle of a model step.
- It is a command of a user task: in a subagent or workflow actor task it only replies that it is
  not available. While it runs, clients see the same active turn kind as `/rewind` (a local,
  non-steerable command turn), so the protocol's turn kinds are unchanged.

## Ownership

- The runtime (`AgentRuntime`) owns the context fields it re-reads (`contextSourceSnapshot`,
  `skillLoadOutcome`, `memoryRoot`, `memoryIndexContent`, `extensionContext`); `/reload` replaces
  them through the same loaders the first turn uses. No second cache is added.
- Parsing: `isReloadCommand` in `core/src/runtime/helpers/commands.ts`. Execution:
  `executeReloadCommand` in `core/src/runtime/methods/reload.ts` (re-reading in `reload-context.ts`), dispatched by
  `executeTurnCommand` next to `/rewind`.
- Surfaces: the shared help entry (`packages/shared/src/orvlet-slash-command-help.ts`), the app
  composer list (`APP_PROTOCOL_VISIBLE_BUILTIN_SLASH_COMMAND_NAMES`) and the CLI command center.

## Verification

- `apps/orvlet-cli/packages/core/test/reload-command.test.ts`: the parser; a runtime whose skill port
  and context source return new values after `/reload` (skills added and removed, instructions
  changed, memory index changed); the reply; that the next model request carries the new
  instructions; that a failing source keeps its old value; and that no model request is made by
  `/reload` itself.
- Real app: in an isolated Electron instance with a scripted fake model, edit `AGENTS.md` of the
  task's folder, send `/reload`, then a prompt; the fake model's recorded request contains the new
  instruction text.

## Automatic skill reload (row 1892)

The skill catalog is also re-read at the start of every turn of an open task
(`refreshSkillCatalogIfChanged`, `core/src/runtime/helpers/skill-auto-reload.ts`, called before the
context prefix is rebuilt). A skill added, removed or edited on disk is in that turn's request
without `/reload` or a restart. A change is announced with a `context_reloaded` notice ("Skills
reloaded because files changed on disk (1 added: x)…"). A skill file that cannot be read (permissions,
I/O error) is reported once with a warning notice naming the file and that skill is unavailable; the
other skills keep working. A failing re-read keeps the previous catalog and is retried next turn.
Subagents and workflow actors keep their inherited catalog. Skill bodies were already read fresh when
the Skill tool loads them. Verification:
`apps/orvlet-cli/packages/bootstrap/test/skills-settings-rows-1892-1896-1941.test.ts`.
