# Interrupted turn terminal scrollback

An interrupted turn can have user-owned integrated terminal tabs open in its project. The owning
Local Host terminal service captures a bounded text snapshot for the exact workspace key. The agent
stores that recovery receipt with the interrupted session so cold hydration can show it in the
interruption banner.

## Ownership and event order

- The Local Host terminal service remains the only owner of open window-terminal PTYs and output
  rings. The new capture operation reads its current output rings; it does not create another live
  terminal owner or modify a PTY.
- After the last turn is detected as Interrupted, the agent resolves that live session's Host-bound
  workspace and asks the owning Host over the existing authenticated stdio reverse-request channel.
  The Host rejects a request outside the runtime's authenticated workspace and uses
  `workspaceIdentity?.trim() || workspacePath` as the terminal key. Paths alone never join a remote
  workspace to a local terminal.
- The Host returns at most four tabs, newest user input first, with at most 20 lines and 4,000
  characters per tab. ANSI/control sequences are removed and every label/output tail passes through
  the shared secret redactor before the response leaves the Host.
- **Redaction happens before any cut.** The whole captured text of a tab (everything the output
  ring still holds) is redacted first, and only then reduced to the last 20 lines and 4,000
  characters, so a secret whose start (for example a PEM `BEGIN … PRIVATE KEY` line) falls before
  the kept lines is still recognized and removed. Because the output ring itself can have dropped a
  key's header, key bodies without a header are also removed
  (`packages/services/src/terminal/headerlessKeyRedaction.ts`): a run of lines made only of base64
  characters (each at least 16, not hexadecimal only, plus a padded or mixed short last line) is
  replaced by one `[REDACTED]` line when, together, it is at least 120 characters or has two lines
  of 40 or more, it does not decode to readable text (85% printable bytes), and most of its lines
  are not paths; a single such line must be 60 characters or more with at least 20 distinct
  characters; base64 lines directly above a `-----END … KEY-----` footer always count. Kept: paths
  (starting with `/`, `~` or `.`, or several `/` between word-like segments), anything with a `.`,
  identifiers, hexadecimal ids, short tokens, public keys and integrity strings (they contain
  spaces or `-`), and base64 that decodes to readable text.
- The agent stores one `runtime/interrupted_terminal_snapshot` session entry keyed to the latest
  interruption anchor. Repeated detection for that anchor reuses the receipt; a later interrupted
  turn replaces the one-entry receipt. Resume/Discard do not
  start, stop, input into or otherwise alter terminal processes.

## Failure and recovery boundary

If the Host cannot provide a snapshot, the interruption remains usable and has no terminal receipt.
The request is local stdio IPC, read-only, and made once per detected anchor; it never retries in the
background. Empty output is represented as no terminal receipt. The snapshot contains readable text,
not xterm cell attributes, cursor state, shell memory, or a command restart recipe. It must not be
described as restoring an arbitrary foreground process. A live detached terminal host may still
reattach its PTY under `specs/persistent-terminals.md`; that separate behavior continues unchanged.

The receipt is captured when the interruption is detected/recovered, which may be after the agent
process stopped. It describes output then available from the Local Host service, not a fabricated
exact frame from the instant of a machine or Host crash. If the Local Host and terminal owner are
also gone, there is no terminal receipt.

## Implementation

- Wire: `interaction/interruptedTerminalSnapshot` (`orvletProtocolMethods.interactionInterruptedTerminalSnapshot`),
  params `{ requestId, sessionId, workspace }`, response `{ ok: true, snapshot: { capturedAt,
  terminals[1..4] } | null } | { ok: false, errorMessage }` (`packages/shared/src/user-terminal.ts`).
- Host: `answerInterruptedTerminalSnapshotRequest`
  (`packages/services/src/orvlet-agent/interruptedTerminalSnapshotRequest.ts`) validates the params and
  the runtime workspace; `node.ts` answers from `snapshotWorkspaceTerminalOutput` on the Local Host
  only (a desktop-attached remote Host has no window terminals and answers `ok: false`).
- Agent: `resolveInterruptedTerminalReceipt`
  (`apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/interrupted-terminal-receipt.ts`), called
  from `describeInterruptedTurnFiles`, uses the live session record's workspace (no record, no
  request), stores `{ anchorMessageId, capturedAt, tabs }` (tabs empty when there was nothing or the
  Host could not answer, so the request is not repeated for that anchor), and projects
  `interruption.terminals = { capturedAt, tabs }` only when tabs exist.
- UI: `InterruptedTurnBanner` lists each tab's label with its text behind a disclosure; there is no
  control that runs or restores anything.

## Verification

- A focused Local Host helper test covers exact identity filtering, tab/line/character limits,
  terminal control-sequence removal, and secret redaction.
- A real agent/Host protocol test covers session/workspace binding, one request per interruption
  anchor, cold-hydrated receipt projection, and the terminal service unavailable path.
- A banner test renders a stored terminal receipt but never offers to run a command or restore a
  PTY from its output.
