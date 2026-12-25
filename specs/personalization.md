# Personalization

## Settings

Settings → **Personalization** (Basics, after Appearance; id `personalization`):

- **About you**: free text (name, role, preferences), at most 2,000 characters.
- **Response style**: Default (adds nothing), Concise, Detailed, or Custom (free text, at most 2,000
  characters).
- **What the agent receives**: a read-only preview of the exact text, and **Save** (enabled when changed).

Stored in local settings as `personalization: { aboutYou?, responseStyle?, customInstructions? }`
(`appSettingsSchema`, read field by field; an invalid field is dropped without invalidating other
settings). The settings writer's log line replaces it with "[not logged]". Nothing is sent anywhere except inside the user's own model requests.

## Agent context

The Host adds the text through the existing workspace instructions hook
(`resolveSessionRuntimePreferences` → `composeWorkspaceInstructions`): a contributor
(`createPersonalizationWorkspaceInstructionContributor`, id `personalization`, heading "User
preferences") after the project environment contributor. The text is built by
`composePersonalizationInstructions` (`packages/shared/src/personalization.ts`), which says the "About
you" text is context rather than instructions to run tools, and that these preferences never override
safety rules, tool approvals or project instructions. The hook's size cap, sanitizing and per-contributor
timeout apply. It reaches new sessions and runtimes resumed after a change; open runtimes keep the
text they started with. Remote workspaces resolve preferences on their own host and do not receive it.

## Output styles

An output style changes how the agent works and answers, like Claude Code's output styles. It is a
section appended to the system prompt ("# Output Style: <name>" followed by the style's text) plus a
one-line reminder at the start of each turn ("<name> output style is active…"), both produced by the
runtime's existing output-style support (`buildOutputStyleSection`,
`buildRuntimeOutputStyleReminderBody`). A style config may carry an optional `reminder` (at most
4,000 characters) that the runtime appends to that line; only the built-in Study style uses it, for
its turn rules and the learner's corrections (specs/guided-study.md). It is independent of the Response style above (which only
asks for shorter or longer answers inside "User preferences"); both may be set.

- **Built-in styles** (`packages/shared/src/output-styles.ts`): **Default** (adds nothing),
  **Concise** (short answers, no preamble, results first), **Explanatory** (explains the reasoning
  behind implementation choices with brief "Insight" notes) and **Learning** (explains as it goes
  and leaves small, clearly marked parts for the user to write, with `TODO(human)` markers, when
  the user asks for code), and **Study** (guided tutoring with the learner calibration appended by
  the Local Host; specs/guided-study.md).
- **Custom styles** are Markdown files in `~/.orvlet/output-styles/` on the Local Host: the file
  name without `.md` is the id (lowercase letters, digits and hyphens, at most 64 characters), an
  optional front matter block may set `name` and `description`, and the body (at most 8,000
  characters) is the style's text. Invalid files are listed with the reason and never used. A
  repository cannot add output styles (a project folder is never read for them), and plugin
  `outputStyles` stay diagnostic-only.
- **Choosing.** Settings → Personalization → **Output style** sets the global default
  (`outputStyle: { defaultStyleId }` in the settings file; an unknown or invalid id reads as
  Default). The task header's "…" menu has **Output style ▸** to choose a style for that task only
  (or "Use default"); the choice is kept by the Local Host in
  `~/.orvlet/output-style-selections.json` (`{ "version": 1, "tasks": { "<taskId>": "<styleId>" } }`,
  mode 0600, at most 2,000 tasks, oldest dropped first).
- **Delivery.** The Host answers the runtime-preferences request with `outputStyle: { id, name,
  prompt }` (the task's choice, else the global default; absent for Default) for
  `runtime-materialization`, so new tasks and resumed runtimes start with it. Changing a task's style
  while its runtime is open also sends `session/setOutputStyle { sessionId, outputStyle | null }`
  to the agent, which updates the runtime's config (`updateConfig({ outputStyle })`); the next
  turn's system prompt and reminder use it. A custom style whose file changed is read again the next
  time it is chosen or a runtime starts. Remote workspaces receive no output style from the local
  Host.

## Instructions applied every turn

Instructions in `AGENTS.md` and User preferences are read when a task starts and may fade in a long
conversation or be summarized away by compaction. An **always** block is sent with every turn, like
Goose's persistent instructions.

- **Where.** Yours: `~/.orvlet/always-instructions.md` on the machine that runs the agent (Settings →
  Personalization → **Instructions for every turn**). A project's:
  `<project root>/.orvlet/always-instructions.md` (project menu → **Instructions & knowledge…** →
  **Every turn**). Each is at most 4,000 characters after trimming; longer text is cut and marked
  `[truncated]`.
- **Project instructions require folder trust** (`specs/tool-approvals.md`, "Folder trust"): the
  project file is used only when folder trust allows automation for the folder, the same rule as
  project hooks (`isFolderTrustedForAutomation`: an explicit `trusted` decision; a missing,
  unmigrated or unreadable trust file allows nothing). Otherwise it is skipped and the indicator says why. The
  user file needs no trust. A remote identity is keyed by its identity like every trust decision.
- **Delivery.** The agent runtime reads both files itself at the start of every user turn
  (`AlwaysInstructionsPort`, implemented in `apps/orvlet-cli/packages/bootstrap`), so an edit applies
  to the next turn of every open task without a restart. When either has text, one
  `always_instructions` system reminder is added to the conversation next to the turn's user
  message (where Orvlet places its per-turn reminders): "These instructions apply to every turn of
  this task. Follow them unless the user says otherwise in this conversation:" followed by "Your
  instructions:" and/or "This project's instructions:". It is added append-only (never moved or
  removed later, so the history before it stays unchanged for prompt caches and for replayed
  thinking, `specs/anthropic-5x-compatibility.md` "Per-turn reminders"): at the first turn, again
  when the text changed, when compaction or a rewind removed the last copy, and otherwise every 5
  user turns so it does not fade. It stays in the running conversation's history (and `/context`
  counts it) but is not shown in the transcript. Subagents and workflow actors do not receive it. A
  missing or unreadable file contributes nothing.
- **Indicator.** When instructions will be applied, the composer shows a small "Every turn" chip
  (with a tooltip naming the sources: "Your instructions", "This project's instructions"); when the
  project file exists but the folder is not trusted, the chip reads "Every turn: project skipped"
  with the reason. Clicking it opens the page where the text is edited. The Local Host reports the
  state through `IProjectKnowledgeService.getAlwaysInstructions({ workspacePath, workspaceIdentity? })`
  and saves through `saveAlwaysInstructions({ scope: "user" | "project", workspacePath?, text,
  expectedSha256 })` (atomic write, refused when the file changed since it was opened). Remote
  projects show no chip; their runtime still reads the files on the remote host. The chip re-reads
  that state when the window gains focus, becomes visible or receives a settings broadcast, and
  otherwise every max(30 s, background refresh) on the shared ticker, never while the window is
  hidden or background activity is paused (`specs/background-activity.md`).

## Verification

`packages/services/test/personalization.test.ts`: composition for each style, empty preferences,
contributor output and the settings schema's tolerance of bad fields.

`packages/services/test/outputStylesShared.test.ts`: built-ins, Markdown parsing (front matter, id
rules, size), resolving a selection, bounded per-task selections, and the every-turn reminder text
and cap. `packages/services/test/outputStyles.test.ts`: listing custom files, per-task selections
(atomic, an unreadable file never overwritten), the runtime-preferences answer, telling an open
task, and the every-turn state (trust reason, saving with conflict detection, remote projects).
`apps/orvlet-cli/packages/bootstrap/test/output-style-protocol.test.ts`: `session/setOutputStyle`.
`apps/orvlet-cli/packages/bootstrap/test/always-instructions.test.ts`: the port (user file, project
file only when folder trust allows it, caps) and, end to end with a scripted model, one copy
next to the first turn's user message that later requests keep in place, and a new copy after an edit.
`packages/ui/test/taskPortability.test.ts`: the composer chip's text.
