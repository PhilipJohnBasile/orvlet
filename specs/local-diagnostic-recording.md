# Local diagnostic recording (`orvlet diagnostics`)

Parity row 546 (Rapid-MLX "Telemetry command", revised on 2026-10-05 into a standalone requirement):
a command the user runs to inspect, turn on, turn off and export a bounded, redacted recording of the
agent runtime's own diagnostics. It is the local replacement for opt-in telemetry: nothing is
uploaded, there is no collector, endpoint or account, and the recording exists only on this Mac until
the user exports it to a file of their choosing.

It is not a telemetry equivalent and is not described as one. It is separate from the always-on
private working logs (`~/.orvlet/cli/log`, kept for 14 days, never exported automatically), from the
desktop's **Export logs** and **Generate Diagnostic Report** (`specs/native-desktop-edges.md`), from
the redacted task-run trace (`specs/task-run-trace-export.md`) and from benchmark publication (row 538).

## Commands

```text
orvlet diagnostics status [--json]           Whether recording is on, where it is stored, how much it holds
orvlet diagnostics enable [--max-size <size>] Start recording (the only way it starts)
orvlet diagnostics disable                    Stop recording at once; recorded entries are kept
orvlet diagnostics show [--limit <n>] [--json] Print the newest recorded entries (already redacted)
orvlet diagnostics export --output <file> [--force]
                                              Write a redacted JSON export and print the redaction counts
orvlet diagnostics clear [--yes]              Delete the recorded entries (the preference is unchanged)
```

- It is a light command (`isLightCommandInvocation`): no agent runtime, provider setup, storage or
  network is loaded or opened.
- `--max-size` accepts `256K` to `32M` (`K`/`KB`/`KiB`, `M`/`MB`/`MiB`, or bytes); the default is 2 MiB.
- `export` requires `--output`. The path is resolved against the working directory. An existing file
  is refused unless `--force`; a directory, or a parent folder that does not exist, is refused. The
  file is written atomically with mode 0600.
- `clear` asks "Delete N recorded diagnostic entries? [y/N]" on a terminal and needs `--yes` without
  one.
- Exit codes: 0 on success; 1 for an invalid argument, a refused overwrite or prompt, or a file that
  cannot be read or written (with the reason).

## Default and preference

- The default is **off**. With no preference file, nothing is recorded and no recording file exists.
- The preference is `~/.orvlet/cli/diagnostics/preference.json`
  (`{ "version": 1, "enabled": boolean, "changedAt": ISO time, "maxBytes": number }`), runtime
  validated. Only `enable` and `disable` write it, under the file lock, atomically, mode 0600. A file
  that cannot be read or parsed is treated as off by recorders and is never rewritten silently: the
  commands report it and `enable`/`disable` replace it only after saying so.
- The preference is the only thing that turns recording on. No environment variable, setting sync,
  remote configuration or other command does. A restart reads the same preference: recording that
  was on stays on, recording that was off stays off, and nothing else is restored or recreated.

## What is recorded

- **Where.** Every Orvlet agent process on this Mac records while the preference is on: `orvlet -p`,
  `orvlet exec`, the terminal interface, `orvlet acp` and the agent server the desktop app runs for
  each window (it is the same CLI). Light commands, MCP serve, engine logs, the plugin host and
  storage preparation workers do not record. The CLI entry installs one recorder per process
  (`installDiagnosticRecorderForProcess`), like the offline guard.
- **What.** The log entries the process writes at its configured level (info and above by default),
  after the log redactor. These are the runtime's own structured diagnostics: module, event, status,
  duration, the session/turn/tool-call identifiers and error categories. Each process also records a
  `process-start` entry (CLI version, command kind, platform, architecture, Node version) and, when
  the event loop drains normally, `process-exit` (exit code, duration).
- **Entry.** `{ v: 1, at, pid, level, module?, event?, message, status?, durationMs?, sessionId?,
  turnId?, toolCallId?, context?, error?: { name?, code?, message? }, redactions? }`.

## Redaction (record time and export time)

Every entry is redacted before it is written, and the export redacts again. Counts are kept per
category: each entry stores its own record-time counts, and the export adds the export-time counts.
Both passes cover text metadata as well as message and context values: module, event, status,
session/turn/tool identifiers, timestamp text, and error name/code/message. Metadata is diagnostic
data, not an exemption from redaction. Ordinary identifiers and error codes remain readable.

The text rules are the shared ones Orvlet already uses for exports and feedback
(`redactSecretTextWithCount` and the field-name rules in `packages/shared/src/feedbackPrivacy.ts`),
so a value is recognized here exactly as in a task export.

| Category | What is replaced |
| --- | --- |
| `secret` | well-known key and token shapes (`sk-…`, `sk-ant-…`, `ghp_…`, `github_pat_…`, `xox?-…`, `AKIA…`, `AIza…`, JSON Web Tokens), authorization headers and `Bearer` values, PEM private keys, credentials in URLs (`user:pass@`), `key=value` secrets, and any context field whose name names a credential (`password`, `token`, `secret`, `apiKey`, `authorization`, `cookie`, `credential`, …; token counts such as `promptTokens` stay readable) → `[REDACTED]` |
| `homePath` | a path inside this process's home folder (`HOME` and the account's home, wherever they are) and any `/Users/<name>/…` or `/home/<name>/…` path → `[USER_PATH]` |
| `email` | e-mail addresses → `[EMAIL]` |
| `url` | the query string and fragment of a URL (they may carry tokens) → `?[QUERY]` |
| `ipAddress` | IPv4 and IPv6 addresses other than loopback and the unspecified address → `[IP]` |
| `contentField` | context fields that may hold request or user content are dropped (the shared diagnostic body names: `content`, `messages`, `prompt`, `request`, `response`, `body`, `payload`, `input`, `output`, `toolInput`, `toolOutput`, `arguments`, `args`, `env`, `environment`, `headers`, `text`, `completion`, `result`, `stdout`, `stderr`, `data`, `params`) |
| `truncated` | the message beyond 1,000 characters, a context string beyond 500 characters, context beyond 30 keys or nesting depth 3, and an entry whose serialized UTF-8 JSON form exceeds 4 KiB including redaction counts (its context, then its error, then optional metadata is dropped; the message is shortened further if needed) |

The 4 KiB entry limit applies after either redaction pass, including multibyte Unicode and JSON
escaping. Truncation never cuts a Unicode code point. Export also bounds valid legacy entries that
were recorded before this guarantee; it does not rewrite the original recording.

## Storage and bounds

- Entries are JSON lines in `~/.orvlet/cli/diagnostics/recording-a.jsonl` and `recording-b.jsonl`.
  The active segment is appended until it would exceed half of `maxBytes`; then the other segment is
  emptied and becomes active. The recording never holds more than `maxBytes` (default 2 MiB), so the
  oldest entries leave first.
- A recorder queues entries in memory (at most 500; further entries in the same quarter second are
  counted as dropped and recorded as one `dropped` entry) and appends them at most every 250 ms.
  Each append takes the diagnostics file lock, reads the preference, and appends only when it is on.
- While the preference is off a recorder keeps no entries: it re-reads the preference at most once a
  second while the process logs, and drops everything logged while off.

## Disable

`disable` writes `enabled: false` under the same file lock that every append takes. An append that
already holds the lock finishes first; every later append reads `false` and writes nothing. No entry
is added after `disable` returns. Recorded entries stay until `clear`; `disable` never uploads or
deletes anything.

## Network

None of the commands and no recorder opens a network connection, resolves a host name or starts a
listener. Verification runs the real CLI under `sandbox-exec` with outbound network denied except
loopback and Unix sockets, and a preload that records its instrumented Node connect and DNS calls.
The run succeeds and records zero instrumented non-loopback connection or DNS attempts. The OS
outbound denial and the preload observations are separate evidence; this fixture does not claim
complete inbound denial or instrumentation of every possible native socket or HTTP implementation.

## Ownership

| State | Owner | Where |
| --- | --- | --- |
| Preference | `orvlet diagnostics enable/disable` | `~/.orvlet/cli/diagnostics/preference.json` |
| Recorded entries | each agent process's recorder (append only), `clear` (delete) | `recording-a.jsonl`, `recording-b.jsonl` |
| Queue, cached preference | the recorder, memory only | — |
| Export file | `orvlet diagnostics export` | the path the user gave |

Code: `apps/orvlet-cli/packages/cli/src/diagnostics/` (`diagnostic-store.ts`, `diagnostic-entry.ts`
for redaction, `diagnostic-recorder.ts`) and `apps/orvlet-cli/packages/cli/src/diagnostics-command.ts`.
The logger forwards entries through `setProcessLogEntrySink` (`apps/orvlet-cli/packages/adapters/src/logging/index.ts`).

## Verification

- `apps/orvlet-cli/packages/cli/test/diagnostic-recording.test.ts`: redaction categories and
  counts including metadata on record/export, exact serialized byte bounds including counts and
  multibyte/escaped text, segment rotation within `maxBytes`, the preference schema and unreadable
  files, the recorder recording nothing while off, recording after enable, stopping at once after
  disable (no append after `disable` returns while a process keeps logging), and restart reading the
  same preference.
- `apps/orvlet-cli/packages/cli/test/diagnostic-recording-command.test.ts`: every subcommand, its output and
  exit code, export file contents and redaction counts, refused overwrite, `clear` prompts.
- Real CLI (`tests/fixtures/diagnostic-recording-cli-row-546.mjs`): the built `orvlet.cjs` with a
  disposable home, under `sandbox-exec` with the network denied except the loopback model server:
  `status` (off, no file), an `orvlet exec` run records nothing, `enable`, a second `exec` records
  entries, a run against a failing provider records no key, e-mail or address, `disable` while an
  `exec` is mid-turn appends nothing after it returns, a later `exec` adds nothing and a new process
  still reads off, `export` writes the selected file (mode 0600) with counts and no secret or home
  path, and the network preload recorded zero instrumented non-loopback connect/DNS attempts.
  A single injected transient provider error must recover through the real retry path and exit
  successfully; a killed or timed-out process fails acceptance. A separate recording at the minimum
  256 KiB cap must rotate through both real segments, remain within the cap, and evict the oldest
  process entries while retaining recent ones. Privacy coverage records whether the injected values
  actually reached a diagnostic source, rather than treating their absence alone as proof of
  redaction. Run it with
  `pnpm exec tsx tests/fixtures/diagnostic-recording-cli-row-546.mjs <output-dir>` after building the
  CLI bundle.
