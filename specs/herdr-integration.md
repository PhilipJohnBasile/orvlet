# herdr integration

## Goal

[herdr](https://herdr.dev) (Apache-2.0, `github.com/herdrdev/herdr`) is a background agent runtime:
a server that owns persistent terminal panes for coding agents (Claude Code, Codex, opencode and
others), keeps them running when its client detaches, classifies each agent as `working`, `blocked`,
`done`, `idle` or `unknown`, and exposes a local socket API. A user who already runs herdr can see and
act on those agents from Orvlet, and Orvlet's own CLI agent reports its state to herdr when it runs
inside a herdr pane.

Orvlet does not install, start, stop, update or configure herdr, never runs the `herdr` binary, and
never contacts the network for it. Everything here works over the user's own local socket. Orvlet's
native counterpart, which needs no herdr, is `specs/herd.md`.

## Discovery

The Local Host resolves at most one socket per herdr session, in this order (the order herdr itself
documents):

1. `HERDR_SOCKET_PATH` in the Local Host environment.
2. `HERDR_SESSION=<name>` → `<herdr config>/sessions/<name>/herdr.sock`.
3. `<herdr config>/herdr.sock`.

There is no socket-path setting: the renderer cannot point the Host at another socket. Orvlet's own
report-only socket (`<Orvlet data>/herd/herdr-<pid>.sock`, `specs/herd.md`), which
`HERDR_SOCKET_PATH` names inside an Orvlet terminal with herdr-compatible reports on, is never a
candidate.

`<herdr config>` is `$XDG_CONFIG_HOME/herdr`, else `~/.config/herdr`, on macOS and Linux alike (herdr's
`config_dir`). Named sessions are listed from `<herdr config>/sessions/*/herdr.sock`. Before connecting, a path
must be a Unix socket owned by the current user whose resolved path is the path itself (no symlink,
including a symlinked folder on the way); anything else is skipped and named
in diagnostics. herdr documents no authentication, so ownership and the user-only folder are the
boundary, the same as for herdr's own CLI. When nothing is found the status is "herdr is not
running"; there is no retry loop.

The integration is **off by default**: Settings → Coding agents → **Show herdr agents**
(`herdrIntegration`). With it off, no socket is opened: the setting is checked before every
connection and retry, and turning it off ends every watched session at once.

## Protocol

Newline-delimited JSON over the socket, validated with zod in `packages/shared/src/herdr-protocol.ts`,
which follows herdr's own schema (`src/api/schema/*.rs`):

- request `{ "id", "method", "params" }`; response `{ "id", "result" }`, where `result.type` names
  the variant (`pong`, `workspace_list`, `tab_list`, `pane_list`, `agent_list`, `pane_read`,
  `agent_prompted`, `subscription_started`, `ok`), or `{ "id", "error": { "code", "message" } }`;
- pane ids such as `w1:p2` match `^[A-Za-z0-9:_.-]{1,64}$`;
- agent states are `working | blocked | done | idle | unknown`;
- unknown fields are kept and ignored so a newer herdr does not break parsing; a line longer than
  4 MiB, malformed JSON or a response to an unknown id closes the connection.

Methods used: `ping`, `workspace.list`, `tab.list`, `pane.list`, `agent.list`, `pane.read`
(`{ pane_id, source: "recent", lines 1–500, strip_ansi: true }`), `pane.send_text`
(`{ pane_id, text }`), `pane.focus`, `pane.report_agent`, `agent.prompt` (`{ target, text }`),
`agent.wait` (`{ target, until: ["done", "idle", "blocked"], timeout_ms }`) and `events.subscribe`.
herdr answers **one request per socket connection** and then closes it, so every request opens its
own short connection; only a subscription connection stays open. It answers `subscription_started`
and then pushes `{ "event", "data" }` lines. Status subscriptions are per pane (`pane.agent_status_changed` with `pane_id`), so the
connector subscribes for every known pane plus `pane.created`, `pane.closed`, `pane.updated`,
`pane.agent_detected` and `workspace.*`/`tab.*` changes, and opens a new subscription when panes
come or go. Each call times out after 10 s; `agent.wait` is bounded by its caller.

## Live state

The connector (`packages/services/src/herd/app/herdrConnector.ts`) takes a snapshot
(`workspace.list`, `tab.list`, `pane.list`, `agent.list`) and then subscribes on a second
connection. An `events_lost` error (sent with the subscription's id, after which herdr closes the connection) or a
closed socket marks the cached view stale, takes a new
snapshot and subscribes again. Reconnection happens only while something observes the view (the
Agents page section is open), with backoff of 1, 2 and 4 s; after that the user presses
**Reconnect**. No background retry runs otherwise.

The connector alone owns the session's follow generation. A lost subscription invalidates that
generation before closing its connection or publishing the disconnected view. An acknowledgement,
rejection, status event or repeated close from that old subscription cannot restore a live view or
schedule another retry. One loss consumes one backoff attempt; the replacement follows the same
snapshot-then-subscribe path. Unwatching the last observer cancels any pending retry.

## Surfaces

- **Agents → Terminal agents** lists herdr agents grouped by host, herdr session, workspace,
  tab and pane, with the agent name, a status chip and herdr's last message. Actions: **Focus** (in
  herdr), **Read** (recent output shown as plain text), **Send text** and **Prompt**. Send text and
  Prompt show the exact text, in full, in a confirmation before anything is sent; text is limited to
  2,000 characters (the Host refuses more), and terminal control characters other than tab and
  newline are removed first. A newline in sent text runs it in the pane, which the confirmation
  shows. Pane output is untrusted and rendered as text.
- **Agent tools** (reverse request from the agent CLI to the Local Host, like `UserTerminalRead`):
  `HerdList` (read-only), `HerdRead` (asks every time), `HerdWait` (read-only, at most 10 minutes,
  cancellable), `HerdSendText` and `HerdPrompt` (always ask and show the exact text; treated like a
  shell command, so denied in Plan mode and restricted mode and never covered by a saved allow
  rule).

## Reporting into herdr

herdr sets `HERDR_ENV=1`, `HERDR_SOCKET_PATH` and `HERDR_PANE_ID` in its panes. When all three are
present and valid, the Orvlet CLI (`apps/orvlet-cli/packages/tui/src/herdr-report.ts`, and headless
`exec`) sends `pane.report_agent` with `source: "orvlet"`, `agent: "orvlet"` and a fixed message:

| Orvlet event | State |
| --- | --- |
| turn started | `working` |
| waiting for an approval or answer | `blocked` |
| turn finished | `idle` (herdr marks it `done` until the pane is viewed) |
| exit | `unknown`, releasing the report |

Messages never carry conversation content. Only state changes are sent, each on its own short
connection; a failed report is dropped silently and never retried. `ORVLET_HERDR_REPORT=off` turns
reporting off. `blocked` means a tool approval is waiting. Only the interactive CLI reports;
headless `exec` does not, and the release sent on exit is best effort. herdr keeps a report from a source other than its own built-in integrations only
while its detection agrees: in a pane whose foreground program is not the reporter, the state shows
briefly and then returns to herdr's own detection.

## Remote hosts

On an SSH host the remote server runs the same connector against herdr on that host, and the Agents
page merges the lists per endpoint. Identities are never merged because paths or pane ids match.

## Verification

- `tests/herdr-real.manual.ts` runs against a real herdr server (verified with herdr 0.9.3, protocol
  22, on Linux): snapshot, sending `echo` to a pane and reading the output back, live status events,
  and the CLI reporter's `working`, `blocked` and `idle` reports observed through the connector.
- `tests/herdr-electron.manual.ts` runs the real Electron app on the Linux test runtime: Settings
  toggle, the Agents page section, a live status change and Read.

- `packages/shared` schema tests: valid and invalid frames, unknown fields, `events_lost`.
- A fake herdr NDJSON server fixture in a 0700 temporary folder drives the socket client, discovery
  (resolution order, symlink and foreign-owner refusal, no process spawned), the connector
  (snapshot, live status, `events_lost` resnapshot, bounded backoff, setting off means no
  connection), the agent tools (ask semantics, Plan and restricted denial) and CLI reporting (state
  mapping, no content, `off` respected).
  The fixture resolves its newly created private directory before deriving, binding or exporting
  the socket path, so macOS's `/var` to `/private/var` alias does not invalidate the genuine
  owned-socket case. The production resolved-path equality check and every original refusal
  assertion remain unchanged; a deliberately symlinked socket or parent is still refused.
