# Thread control CLI (row 3029)

## Scope

`orvlet thread` is a scriptable client of the running Orvlet app. It answers from the app's own
state through the local MCP bridge ("Use Orvlet from other apps", `specs/mcp-server-mode.md`) and
never starts a second daemon, opens the session database directly or stores a credential. Each
subcommand opens one short-lived bridge connection and closes it.

## Commands

### `orvlet thread list [--project <path>] [--json]`

Lists the threads of one project, newest first. The project defaults to the current folder; the
workspace key is the open project's key (`workspaceIdentity?.trim() || workspacePath`). Text output
is one line per thread: id, status, model when known and a bounded title. `--json` prints
`{ workspace, tasks }` with the bridge's task fields.

### `orvlet thread start [--project <path>] --message <text|-> [--provider <id>] [--model <id>] [--option <key=value>]... [--model-options <json>] [--worktree] [--title <text>] [--mode ask|plan] [--output-schema <file|json>] [--wait] [--json]`

Starts a new thread in the project (default: the current folder). `-` reads the message from
standard input. Provider and model are optional and are shown on the app's native "start a task?"
sheet; the app validates them against the enabled provider registry before a turn runs.

Repeatable `--option key=value` flags and `--model-options <json>` pass arbitrary per-model
options (such as `reasoningEffort=high`, `fastMode=true`, or `temperature=0.2`) through `tasks.start`
into the new session's model configuration. Both require an explicit `--provider` and `--model`;
duplicate option keys, malformed `key=value` pairs, non-object JSON, and oversized maps (> 32 keys)
are refused locally before the bridge is contacted. Boolean literals `"true"` / `"false"` and canonical
numeric strings passed via `--option` are coerced cleanly, while JSON types in `--model-options` are
preserved as given.

`--worktree` creates one managed worktree through the app (`worktrees.create`), registers it as a
project (`projects.add`) and starts the thread there. The branch name comes from `--title` or the
first line of the message; the app's worktree settings and cleanup apply. Without `--worktree` the
thread starts in the project folder.

`--wait` waits for the run to finish: exit 0 when it is done, 1 when it failed or was stopped, and 2
when it waits for a human approval, answer or form. Without `--wait` the command prints the new
task id and exits 0 after the app accepted the start.

### `orvlet thread send <task-id> <message|-> [--output-schema <file|json>] [--wait] [--json]`

Queues a message to an existing thread through `tasks.send`; it never interrupts an active turn.
Because `tasks.send` waits for the owning window's live snapshot to reflect the accepted message
before returning, `--wait` polls the new turn cleanly without exiting early on the previous turn's
stale `"done"` status and uses the same exit codes as `start`.

### `orvlet thread show <task-id> [--json]`

Prints the thread's latest bounded transcript (up to the bridge's 80 rows), the pending human
request, any latest run failure diagnosis (`latestRunFailureReason`), any structured turn output
(`output`), and the queued-message count. `--json` prints the bridge task detail unchanged.

## Bridge contract

| Command | Bridge method | Notes |
| --- | --- | --- |
| `list` | `tasks.list` | one project's tasks |
| `show` | `tasks.read` | bounded remote-control projection including `latestRunFailureReason` and `output` |
| `send` | `tasks.send` | the same method and confirmation as `orvlet send` |
| `start` | `tasks.start` | optional `provider`, `model`, `modelOptions`, `outputSchema` and `worktree` fields |
| `start --worktree` | `worktrees.create`, `projects.add`, `workspaces.list` | app-owned worktree, then its project registration |

The start and send confirmations are the app's native sheets; a declined or unanswered sheet exits
1 and nothing runs. `--json` output contains the task id on every path.

## Limits

- The prompt limit is the bridge's 20,000 characters; a longer message is refused before the bridge
  is contacted.
- `--wait` gives up after one hour and exits 1 without cancelling the task.
- Only the local app's bridge is used; a remote host's threads are not read by this command.
- The bridge is off by default. When it is off, the CLI reports that Orvlet is not running or the
  switch is off, and does nothing.

## Verification

- `apps/orvlet-cli/packages/cli/test/thread-command.test.ts`: a real Unix-socket bridge double
  checks the exact methods, params, ordering, JSON, stdin, worktree creation/registration and the
  0/1/2 wait outcomes.
- `tests/fixtures/thread-cli-real-app.row3029.mjs`: the source Electron app with the bridge on,
  `thread start --wait --json`, `list`, `show` and `send --wait`, with the native confirmation
  answered by a main-process dialog double; a second run starts in a managed worktree.
