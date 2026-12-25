# Program status over OSC 7501

Ledger row 1637. The Orvlet CLI reports its run state with the Program Status Protocol
(`OSC 7501`, published at superlogical.com/rex/docs/build/program-status), and Orvlet's own terminal
panes read the same reports from any program so a pane's agent state shows without screen scraping.

## Wire format (the subset Orvlet speaks)

`ESC ] 7501 ; key=value(:key=value)* ST`, `ST` = `ESC \` or `BEL`. Keys are lowercase letters,
values `[A-Za-z0-9_.,+/=-]*`; whitespace around them is trimmed, malformed pairs are skipped,
unknown keys ignored, a repeated key keeps its last value. `state` is required: `idle`, `working`,
`done`, `blocked`, `error` or `clear`; an unknown state discards the report. `kind`
(`permission`, `question`, `auth`, only with `blocked`), `progress` (0–100, with `working`/`blocked`),
`app` (`[A-Za-z0-9_.+-]{1,32}`), `id` (slash-separated segments of that alphabet, ≤ 8 levels,
≤ 128 bytes) and `title`/`msg` (standard base64 of UTF-8, padding optional; ≤ 192/2048 bytes decoded,
no control characters). A report over 4096 bytes, or any oversize or invalid field, is discarded
whole. The support query is `ESC ] 7501 ; ? ST`; a supporting terminal answers
`ESC ] 7501 ; ? ST` (optionally with `states=…` and `kinds=…` lists).

The pure codec is `@orvlet/shared/program-status` (`formatProgramStatus`, `parseProgramStatus`,
`PROGRAM_STATUS_QUERY`, `isProgramStatusSupportReply`).

## The CLI emits

The interactive CLI (TUI) sends one report per state change, all with `app=orvlet` and a fixed
message that never contains prompts, file contents or model output:

| CLI situation | Report |
|---|---|
| TUI started | `idle` |
| a turn is running | `working`, msg "Orvlet is working" |
| a tool approval is waiting | `blocked`, `kind=permission`, msg "Orvlet needs your approval" |
| the turn finished | `done`, msg "Orvlet finished the turn" |
| the turn failed | `error`, msg "The turn failed" (the error text is not sent) |
| the turn was cancelled | `idle` |

When the TUI closes while still working or blocked it tries to send `idle`; the screen may already be
gone, so a terminal must still drop `working`/`blocked` at the next shell prompt as the protocol
requires (Orvlet's panes do).

Emission is decided once at TUI start:

- `ORVLET_PROGRAM_STATUS=1` sends reports without asking; `ORVLET_PROGRAM_STATUS=0` never sends.
- Otherwise reports are sent only when standard input and output are terminals, the session is not
  inside tmux or screen (they do not forward the sequence), and the terminal answers the support
  query. The CLI writes the query followed by `CSI c` (primary device attributes) and reads its
  input for at most 300 ms before the TUI takes the terminal: a 7501 reply means supported; a device
  attributes reply first, or no reply, means unsupported. Bytes read that belong to neither reply are
  dropped (the TUI has not started, so nothing was typed into it yet). There is no retry.

## Orvlet's terminal panes read

- **Support answer.** Each terminal pane (xterm.js in the window) consumes every `OSC 7501` sequence
  so none is drawn, and answers a support query with `ESC ] 7501 ; ? ESC \` as terminal-generated
  input, the way it answers device attributes. Reports themselves are not handled in the renderer.
- **Status pipeline.** The window's Local Host already follows each watched pane's live output
  (`PaneStatusTracker`, `specs/herd.md` "Status"). Its bounded OSC parser also decodes `OSC 7501`
  reports with the shared codec and turns each into an explicit pane report (source
  `osc7501`, agent = the report's `app`, else the detected agent, else "program"):
  `working`→working, `blocked`→blocked, `done`→done, `error`→**failed**, `idle`→idle. An explicit
  report decides the pane's state ahead of notifications and screen/title detection, exactly like a
  `pane.report_agent` report, until replaced, cleared or 30 minutes old. `state=clear` (any `id`)
  releases it. A new shell prompt (`OSC 133;A`) or a different process in the pane drops a
  `working` or `blocked` report; `done` and `error` survive until the pane is viewed or replaced.
  Only the state, the app name and the decoded message (shown as the pane's status message) are
  kept; the message is reduced to one line of at most 200 characters.
- `failed` is a state of Orvlet's own panes only. Orvlet's herdr-compatible herd socket reports it
  as `done` to herdr clients (herdr has no failed state). The tab badge says "Failed".

## Verification

- `tests/program-status-osc7501.row1637.test.ts`: codec round trips, every discard rule, query
  replies; the Host parser and tracker turn reports into pane states with screen detection
  unavailable (an unidentified foreground program), clear, prompt drop and the herd socket mapping.
- `apps/orvlet-cli/packages/tui/test/program-status.row1637.test.ts` and
  `apps/orvlet-cli/packages/cli/test/program-status-detect.row1637.test.ts`: TUI state reports and
  start-up detection (override on/off, tmux, a 7501 reply, a device-attributes reply, timeout).
- `tests/program-status.row1637.electron.mjs`: the real desktop app's terminal pane runs the built
  CLI against a scripted local model; the pane's status shows working, blocked on an approval, done
  and failed from OSC 7501 alone, and `ORVLET_PROGRAM_STATUS=0` turns emission off.
