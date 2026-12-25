# Monitor tool

The agent can watch a running background command line by line and be woken when something it cares
about appears, instead of polling with `TaskOutput` or sleeping with `Wait`. Typical uses: wait until
a dev server prints "ready", react to the first error of a long build, or follow a test watcher.

## Tool

`Monitor` is a built-in tool (`apps/orvlet-cli/packages/core/src/tool/handlers/monitor.ts`, schema in
`apps/orvlet-cli/packages/contracts/src/tools/monitor.ts`), offered with the Full prompt profile.

| Input | Meaning |
| --- | --- |
| `task_id` | A running background command of this task: Bash with `run_in_background`, or `TerminalStart`. |
| `filter` | Optional regular expression; only lines that match are reported. Without it every line is. |
| `until` | Optional regular expression; the first matching line is reported at once and the monitor stops. |
| `ignore_case` | Match `filter` and `until` without regard to case. |
| `max_lines` | Stop after reporting this many lines (default 50, at most 500). |
| `timeout_ms` | Stop after this long (default 30 minutes, at most 24 hours). |

The call returns at once with `status`:

- `monitoring`: the monitor is running; results arrive later as notifications.
- `already_matched`: a line of the output so far already matches `until` (the line is returned);
  nothing is monitored.
- `task_finished`: the command already ended; read it with `TaskOutput`.

Patterns come from the model, so they never run on the agent's own thread. A worker thread
(`monitor-matcher.ts`) tests every batch of lines, both live lines and the scan of the output so far,
and a batch that takes longer than 1 second terminates the worker: the monitor stops with
`slow_pattern` ("Matching the pattern took longer than 1 s on this output … Use a simpler pattern."),
and a slow scan of the existing output refuses the call. The agent stays responsive either way. As a
first line of defense, patterns are checked before anything runs (`checkMonitorPattern`): a pattern
longer than 300 characters, a backreference, a group repeated more than once (`*`, `+`, `{n,}` or a
count such as `{1,30}`) that itself repeats or has alternatives (`(a+)+`, `(a|aa){1,60}`,
`(.*){12}`), or more than two unbounded quantifiers is refused with the reason.

Refused as tool errors, before anything runs: an unknown task id, a task that is not a command
(agents and workflows have their own notifications), an invalid pattern, more than 10 monitors at
once in one runtime, and a session that cannot deliver notifications.

## Events

- Only output written after the call is watched (the file offsets at the call are the start); a
  line counts once it ends with a newline, or when the command ends.
- New lines that pass `filter` are collected and sent as one task notification
  (`<monitor-event>` with `<event>lines</event>`), at most one every 2 seconds and at most 20 lines
  each (more are counted, not listed). A line is clipped to 500 characters in the notification.
- A line matching `until` is sent at once (`<event>matched</event>` with `<matched-line>`) and the
  monitor stops. The command keeps running.
- The monitor also stops at `max_lines` (`limit`), at `timeout_ms` (`timeout`) and when the command
  ends (`task_finished`, sent with any last lines; the command's own completion notification follows).
- Patterns are tested on the first 4,096 characters of a line. Output that arrives faster than
  256 KiB per file per poll (every 250 ms) is skipped and the notification says how much, so memory
  stays bounded; `TaskOutput` still reads the whole output.
- Command output is escaped in the notification text.

## Ownership and delivery

```
Bash (run_in_background) ─▶ execution port owns the process and its output file
Monitor ─▶ watcher (reads the file only) ─▶ enqueueBackgroundTaskNotification
                                            └─▶ runtime command queue ─▶ wakes the agent (idle)
                                                                     └─▶ steers the running turn
```

- The watcher owns no process and changes nothing, so the tool is read-only, low risk and needs no
  approval (the command itself was approved when it started). An explicit deny rule still applies.
- Notifications use the same queue as a background command's completion notification
  (`task-notification` runtime commands, `source: background_task`): an idle agent starts a turn,
  a running turn receives it between steps. Stale-branch and shutdown fences of that queue apply.
- The runtime stops every monitor of its session when it shuts down (`beginShutdown`).
- Monitors are in memory only: they do not survive a restart of the runtime.

## Verification

- `apps/orvlet-cli/packages/core/test/monitor-tool.test.ts` runs the real Bash tool with the Node
  execution adapter (real child processes): filtered lines arrive as notifications and lines outside
  the filter or from before the call do not; an `until` line arrives with `matched` and nothing
  follows; line notifications are at least two seconds apart; an `until` line already in the output
  returns `already_matched`; `max_lines` stops the monitor; the end of the command sends
  `task_finished` with its last unterminated line; refusals for unknown ids, invalid patterns and
  finished commands; escaping and clipping; risky patterns refused (and common ones allowed), including
  bounded repetition of repeating or alternating groups; three patterns that hang a synchronous test
  for many seconds, run past the static check, stop their monitor with `slow_pattern` within seconds
  while the event loop keeps running; the existing-output scan has the same limit.
