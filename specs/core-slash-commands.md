# Core slash commands

The core command set is `/compact`, `/init`, `/status`, `/diff`, `/mention`, `/model`,
`/new`, `/cd` and `/pwd`. Existing compaction, initialization, model selection, and task creation keep their
current runtime owners and admission rules. `/init` intentionally runs a model turn;
`/compact` retains its existing explicit compaction behavior. The additions below are local
inspection or composition actions and never create, queue, or steer a model turn.

## Local commands and owners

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

## Working folder: `/cd` and `/pwd`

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
  Settings → Project folders, or open it as its own project."). Subagents and workflow actors cannot
  use it.
- The working folder is runtime state: it lasts until the runtime restarts (as after a Bash `cd`);
  a resumed task starts in its project folder.

The desktop SessionPane owns command availability and actions. Its composer admits local
commands before provider readiness, context serialization, attachment preparation, draft
claim, or prompt history mutation. Valid commands replace only their own editor text;
attachments, code comments, and other pending context remain in the draft. Invalid arguments
leave all draft data unchanged and show usage. The same local handler guards alternate
SessionPane text-entry routes. App command suggestions and typed commands use the same
availability rules; a command name already supplied by the authoritative CLI/custom catalog
keeps priority. Shared CLI built-in help reserves `status`, `diff`, `mention`, `cd` and `pwd` like other
built-ins; unrelated custom commands retain their existing resolution and approval path.

The existing Git pane stays the desktop review owner. The command passes only its source
selection to the existing callback, which retains the current workspace's canonical identity
(`workspaceIdentity?.trim() || workspacePath`) and remote routing. No new Git service, task,
review agent, accepted state, or persistence is created. An unavailable pane reports that
limitation and retains the draft.

The CLI command center owns status and diff execution through an explicit read-only Git
port bound to the CLI's workspace. The private Git adapter reuses the existing asynchronous
Git runner with argument arrays, no shell, no external diff driver or text conversion, a
10-second deadline, a 1 MiB output bound per command, and caller cancellation. Errors and
output-limit failures are visible; partial patches are never presented as complete. Untracked
filenames are listed (not read), and tracked deletion/binary/mode changes remain visible.
Control characters in Git output are escaped before terminal display. No content is logged,
uploaded, or sent to a provider. No model setup is needed to execute these actions.

Interactive CLI admission recognizes local commands before its busy-turn queue and keeps
pending attachments. `/mention` uses the existing picker and its cancellation/stale-search
rules. Inspection results preserve the active turn and do not replace its abort controller or
stream state. Invalid arguments retain the command text. Headless routing reserves these
commands before prompt submission and prints their local result; failure/unavailable results
use exit code 1, normal reports and explicit `/mention` guidance use 0. Headless `/context`
shares `/status` routing. Other command semantics are unchanged.

## Persistence and failures

There is no data migration or new persisted state. The existing draft owner persists edits;
inspection does not consume attachments. Git failures are read-only, cancellation kills the
owned child, and custom commands do not execute during collision checks. No provider request,
task-memory event, approval broadening, network fallback, or tool turn is introduced.

## Qualification

`/cd` and `/pwd`: `apps/orvlet-cli/packages/core/test/working-folder-command.test.ts` (parsing,
resolution, refusals, project folders, the turn and its event) and
`apps/orvlet-cli/packages/bootstrap/test/working-folder-acp.test.ts` (over the ACP server with an
isolated home and a scripted model on 127.0.0.1: after `/cd sub` the model's Bash `pwd` runs in
`sub` and a relative Read reads from it; a refused `/cd` leaves it; `/cd` into an additional project
folder works; no model request is made by either command).

Focused checks cover parsing/help/reserved names, catalog collision precedence, invalid
arguments, attachments, missing providers, busy-turn admission, Git errors/limits/cancellation,
and headless exit codes. Real isolated desktop acceptance must exercise the actual composer,
context dialog, Git pane and mention picker with retained attachments and no additional model
requests beyond a deliberate fixture task. Model selection and new-task navigation use the same
actual source app; returning to the old task must restore its attachment without command text. Interactive CLI renderer acceptance must exercise picker admission and local commands
during an active turn. Built CLI acceptance uses a disposable Git workspace and no provider.
Source, fixture, actual Electron, and built CLI results are reported separately; this spec is
not evidence of a signed desktop release or a physical terminal emulator run.

A newer TUI submission invalidates any pending local report, including when the newer action
changes tasks. Disposal aborts the same child/read lease. No stale report is appended to a new
task. Dismissing a file picker suppresses that unchanged trigger; replacing the command or
editing its trigger allows `/mention` to open it again.

## Literal model and new-task commands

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

The shared new-task event boundary validates unknown event details before trimming or calling
Root: workspacePath must be a non-whitespace string, workspaceIdentity must be absent or a
string, and submit must be absent or boolean. Empty prompts are accepted only with explicit
`submit: false`. Malformed events are ignored without throwing or admitting navigation.

## Management commands (row 2567)

`/plugin`, `/mcp` and `/skills` appear in the composer's slash panel and open Settings on the Plugins, MCP servers and Skills pages, where enabling, disabling and installing already live. They are app commands, offered only when the agent does not provide a slash command of the same name, and only where the Settings tab can open.

## Desktop command routes

The desktop composer can show the effective slash catalog through `/help` locally. It uses the
workspace catalog and the composer command entries, and keeps the command text out of model input.
`/mode` and `/effort` open the existing task selectors, `/skill` opens Skills settings, and
`/rewind` opens the existing checkpoint dialog with its preview and confirmation. `/dwf [list]`
reads the current task's run journal through Protocol v4. `/dwf cancel [runId]` cancels a matching
active run. Without an ID, more than one active run requires an explicit selection. `/dwf resume <runId>`
uses the journal's resumability and submits the existing Host command for that exact run.
The task selectors require choosing an option in the UI. External agents keep their own catalog.
