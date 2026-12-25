# Terminal agent notifications

## Goal

Recognize terminal notification escape sequences emitted by agents running in an Orvlet terminal
and show a **Needs input** badge on the corresponding terminal pane and tab. This is renderer-local
attention state; it is not a terminal-service, task-session, or persisted preference.

## Ownership and event flow

- The renderer window owns one transient pending-attention set keyed by terminal session ID. An
  xterm OSC parser handler is the only producer. Tabs and pane headers are projections of that
  set; they do not maintain duplicate state.
- Each xterm instance registers OSC 9, 99 and 777 handlers when it is created. The handlers remain
  with a persistent side-pane terminal when its React view detaches, and are disposed with the
  xterm/PTy owner. Their callbacks capture the terminal session ID, never a filesystem path.
- A recognized sequence adds the session ID to the pending set. The marker remains while a panel is
  hidden or its workspace is inactive. Selecting/focusing that pane acknowledges and clears its
  marker. Closing or exiting the terminal clears it as part of session teardown. Both actual PTY
  exit paths dispose their notification registrations before invoking an optional exit callback
  or displaying the exit notice. An exited pane can remain visible, but queued or late OSC parsing
  cannot recreate its attention marker. A terminal restored as already exited has no future PTY
  exit event to replay; both creation paths dispose notification registrations before writing its
  historical scrollback. Live restored terminals retain their handlers, including while a persistent
  React view detaches.
- A notification body is untrusted terminal output. It is never rendered, parsed as markup, logged,
  or persisted. The UI shows only the fixed English label **Needs input**.

## Sequence admission

- OSC 9 is a notification when its payload is non-empty and does not begin with the OSC 9;4
  progress subcommand. OSC 9;4 progress updates and clears do not mean that input is needed.
- OSC 99 is the Kitty notification protocol. Notification title/body payloads set attention;
  lifecycle and capability messages such as `p=close`, `p=alive` and `p=?` do not.
- OSC 777 sets attention only for the `notify` action. Other OSC 777 actions do not.
- A recognized sequence is consumed by the xterm parser so the control payload is not printed into
  the terminal buffer. Unrecognized subcommands and payloads do not change attention.

## Boundaries

- This feature does not grant tools, change terminal input, run commands, make network requests,
  produce operating-system notifications, or change the PTY environment.
- Attention is in-memory and window-local. It is not restored after closing the application or
  re-creating a terminal session.
- Tests cover sequence classification, parser registration and disposal, and the tab/pane
  projection and acknowledgement behavior. Exit regressions execute both actual production exit
  callbacks with their registered notification producer, including optional callbacks and late OSC.
  Creation regressions execute both actual notice call sites with the installed xterm parser and
  confirm that exited restored scrollback cannot set attention, while live restored terminals and
  persistent detach preserve the producer.
  Real Electron appearance and PTY acceptance remain a
  separate UI gate.
