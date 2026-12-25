# Local task event archive (`orvlet task-events`)

Parity row 609 (Atomic Chat "Analytics provider", revised on 2026-10-05 into a standalone
requirement): record user-selected task lifecycle outcomes in a bounded, structured local event
archive with explicit retention and a redacted JSON export. It replaces uploaded analytics. Nothing
is uploaded, there is no collector, endpoint or account, and the archive exists only on this Mac
until the user exports it to a file of their choosing.

It is separate from usage statistics (aggregate token and cost counts, `specs/usage-stats*.md`),
from the tamper-evident tool audit log (`specs/audit-log.md`, always on, tool level), from the local
diagnostic recording (`specs/local-diagnostic-recording.md`, runtime log entries) and from the
task-run trace export (`specs/task-run-trace-export.md`).

## Commands

```text
orvlet task-events status [--json]          Whether archiving is on, its settings, counts and refusals
orvlet task-events enable [--events <kinds>] [--retention-days <n>] [--max-events <n>]
                                            Start archiving (the only way it starts)
orvlet task-events disable                  Stop archiving at once; archived events are kept unchanged
orvlet task-events show [--limit <n>] [--json]
                                            Print the newest archived events
orvlet task-events export --output <file> [--force]
                                            Write a redacted JSON export
orvlet task-events clear [--yes]            Delete the archived events (the preference is unchanged)
orvlet task-events report [--from <date>] [--to <date>] [--baseline <previous|from..to>]
                          [--group-by workflow|effort|tool|model|none] [--manual-minutes <n>]
                          [--json] [--output <file> [--force]]
                                            Outcome report for a period against an explicit baseline
orvlet task-events correct <event-id> [--outcome <outcome>] [--workflow <workflow>]
                                            Correct an archived outcome or its workflow
orvlet task-events delete <event-id|turn-…|task-…>
                                            Delete selected events and their corrections
```

- It is a light command (`isLightCommandInvocation`): no agent runtime, provider, session storage or
  network is loaded or opened.
- `<kinds>` is a comma-separated subset of `started`, `completed`, `failed`, `cancelled` (default:
  all four). Retention is 1–3650 days (default 30) and 100–100,000 events (default 5,000).
- `export` requires `--output`; an existing file is refused unless `--force`, a folder or a missing
  parent folder is refused, and the file is written atomically with mode 0600.
- `clear` asks on a terminal and needs `--yes` without one.
- Exit codes: 0 on success; 1 for an invalid argument, a refused overwrite or prompt, or a file that
  cannot be read or written (with the reason).

## Default and preference

- The default is **off**. With no preference file nothing is archived and no archive folder exists;
  `disable` without a preference creates nothing.
- The preference is `~/.orvlet/cli/task-events/preference.json` (`{ version: 1, enabled, changedAt,
  kinds, retentionDays, maxEvents, referenceKey }`), runtime validated, written atomically with mode
  0600 under the archive lock by `enable` and `disable` only. `changedAt` is when archiving last
  turned on or off; changing only settings while on keeps it. `referenceKey` is 32 random bytes,
  created on the first `enable`, kept across disable/enable and never exported.
- A restart reads the same preference: archiving that was on stays on with the same kinds and
  retention; archiving that was off stays off. No environment variable, setting sync or other
  command turns it on.

## What is archived

The agent runtime (`core/src/runtime/methods/task-lifecycle-recording.ts`) reports task lifecycle
facts to a process sink that the CLI entry installs in every agent process (`orvlet -p`, `exec`, the
terminal interface, `acp` and the agent server the desktop app runs per window):

- A **task turn** is a regular turn (`turn-command-begin.ts`) or an external-agent turn
  (`external-agent-turn.ts`). Compaction, reload, rewind, decision, local-notice and control-only
  turns are not task turns. Temporary chats (`config.ephemeral`) report nothing.
- `started` when the turn's `TurnStarted` event is stored; exactly one outcome when its
  `TurnComplete` (`completed`, or `cancelled` when `resultType` is `cancelled`) or `TurnError`
  (`failed`) event is stored. A turn is reported at most once per kind.
- **Event** (`events.jsonl`, one JSON line each):
  `{ v: 1, id, kind, at, recordedAt, task, turn, turnNumber, runner, mode?, taskType?, durationMs?,
  toolCallCount?, toolNames?, providerId?, modelId?, reasoningLevel?, errorCategory? }`.
  `at` is the observed time of the lifecycle event; `recordedAt` when the archive stored it.
  Outcome fields appear only on outcomes; `errorCategory` only on `failed`.
- **Redacted task references.** `task` and `turn` are `task-`/`turn-` plus 16 hex digits of a
  SHA-256 keyed by `referenceKey` over the session and turn identifiers. `id` is the keyed digest of
  (session, turn, kind). The raw identifiers are never stored.
- **Never archived.** The prompt or any user text, responses, tool arguments and results, error
  messages, file paths and credentials. Labels (mode, task type, tool names, reasoning level, error
  category) must match `[A-Za-z0-9_.:-]{1,64}`; provider and model identifiers must be plain
  identifiers, and one that looks like a local file path (`/Users/…`, `home/…`, `/private/…`,
  `/var/…`, `/tmp/…`, `/Volumes/…`) is dropped. Anything that does not validate is omitted.

## Admission (duplicates and stale facts)

Each append takes the archive lock, reads the preference again and adds a fact only when:

- archiving is on and the fact's kind is selected (otherwise counted as `unselectedKind`);
- no event with the same `id` exists and, for an outcome, the turn has no archived outcome yet
  (otherwise refused as **duplicate**);
- it was observed at or after `changedAt` of the current enable, within the retention period, not
  more than 5 minutes in the future, and not before the archived start of its turn (otherwise
  refused as **stale**).

Refusal and removal counts persist in `counters.json` and are shown by `status`.

## Retention and bounds

- While archiving is on, every append and every `status`/`show`/`export` removes events observed
  more than `retentionDays` ago, then the oldest events beyond `maxEvents`.
- While archiving is off the archive is left exactly as it is: nothing is added and nothing expires.
  Only `clear` deletes. Turning archiving on again applies the current retention.
- The archive file is rewritten atomically (mode 0600) on each change; the recorder queues at most
  500 facts and appends at most every 250 ms, and when the event loop drains.

## Disable

`disable` writes `enabled: false` under the same lock every append takes. An append that already
holds the lock finishes first; every later append reads `false` and writes nothing. No event is
added after `disable` returns, and no archived event is removed or uploaded.

## Outcome report (row 1510)

Parity row 1510 ("Opt-in workflow and outcome analytics"): classify consented local task activity by
workflow, effort and tools and compare outcomes to an explicit baseline with source provenance.
The consent is the archive opt-in above: the report reads only archived events, so without
`enable` there is nothing to analyze, and nothing is created by running it.

- **Classification from labels only** (`cli/src/task-events/task-event-report.ts`). Workflow:
  `external-agent` (external runner), `code-change` (an edit tool), `research` (web or browser tool),
  `command` (shell or code execution), `review` (read/search tools or plan mode), `conversation`
  (no tools). Effort: `heavy` (reasoning level high/xhigh/max, 20+ tool calls or 10+ minutes),
  `moderate` (medium, 5+ tool calls or 2+ minutes), `light`. No prompt, response, tool argument or
  file content exists in the archive, so none is analyzed.
- **Periods.** `--from`/`--to` (default: the last 7 days) and an explicit `--baseline`: `previous`
  (the preceding period of equal length) or `<from>..<to>`. Dates are local `YYYY-MM-DD` or ISO
  times. Without `--baseline` no comparison is made.
- **Figures per group** (`--group-by`, default `workflow`; `tool` counts a turn under each tool it
  used): the denominator (task turns with an archived outcome in the period), completed, failed and
  cancelled counts, the completion rate with a 95% Wilson interval, the change against the baseline
  with a 95% Newcombe hybrid-score interval, adverse outcomes (failed + cancelled) and failure
  categories, user corrections, the median duration and its change, and the archived event ids
  behind every figure (source provenance). A comparison with fewer than 10 tasks in either period
  says that it is not reliable.
- **No inferred time savings.** Durations are measured; time saved is never inferred. With
  `--manual-minutes <n>` (the user's own estimate of a task without Orvlet) a group shows
  `estimatedMinutesSaved` labelled "Estimate: … this is not a measurement" that excludes review,
  rework and failed tasks.
- **Corrections** (`corrections.jsonl`, one merged record per event: `{ v: 1, eventId, outcome?,
  workflow?, at }`, mode 0600, under the archive lock): only outcome events can be corrected; the
  archived event is never rewritten; reports and exports apply the correction and count it.
  Corrections of events that retention or deletion removed are dropped on the next correction.
- **Deletion.** `delete` removes the events matching an event id, a turn reference or a task
  reference, and their corrections, whether archiving is on or off; every later report and export
  omits them. `clear` deletes all events, counts and corrections.
- **Export.** `export` includes the corrections; `report --output` writes the report
  (`format: "orvlet-task-outcome-report"`) atomically with mode 0600 to the chosen file.

## Network

No command and no recorder opens a network connection, resolves a host name or starts a listener.

## Ownership

| State | Owner | Where |
| --- | --- | --- |
| Preference | `orvlet task-events enable/disable` | `~/.orvlet/cli/task-events/preference.json` |
| Archived events | each agent process's recorder (append), the commands (retention, `clear`) | `events.jsonl` |
| Refusal/removal counts | the same writers | `counters.json` |
| Open task turns, queue | the runtime and the recorder, memory only | — |
| Export file | `orvlet task-events export` | the path the user gave |

Code: `apps/orvlet-cli/packages/core/src/runtime/methods/task-lifecycle-recording.ts`,
`apps/orvlet-cli/packages/cli/src/task-events/` and `apps/orvlet-cli/packages/cli/src/task-events-command.ts`.

## Verification

- `apps/orvlet-cli/packages/core/test/task-lifecycle-recording.test.ts`: a real `AgentRuntime` with a
  scripted model reports start/completed and start/failed for two task turns with tool counts and
  names, nothing for `/compact` or a temporary chat, and no prompt text, path, key, tool argument or
  error message.
- `apps/orvlet-cli/packages/cli/test/task-event-archive.test.ts`: default off and nothing created,
  archived fields and keyed references, duplicate and stale refusal, selected kinds, retention by
  days and by count, disable keeping everything and adding nothing, the recorder stopping at once,
  export contents and mode, refused overwrite, `clear` consent.
- `apps/orvlet-cli/packages/cli/test/task-event-report.test.ts`: classification, Wilson and
  Newcombe intervals, a synthetic two-week archive compared with its previous week (denominators,
  adverse outcomes, provenance ids, medians, small-sample note), a labelled manual estimate only,
  corrections and deletion reaching the report and export, report file mode, invalid options.
- Real CLI (`tests/fixtures/task-event-archive-cli-row-609.mjs`): the built `orvlet.cjs` with a
  disposable home and a loopback model server, under `sandbox-exec` with outbound network denied
  except loopback: off by default, `exec` archives nothing; enable; successful and failing `exec`
  runs archive start/completed and start/failed once each; a restart keeps settings and events;
  disable; a later `exec` adds nothing and nothing is removed; export contains no prompt, key, home
  path or session identifier.
