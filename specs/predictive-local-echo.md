# Predictive local echo over slow remote links

Ledger row 2390. In an SSH or mosh terminal, typed characters appear at once instead of waiting for
the round trip, then reconcile with the remote echo. A setting turns it off.

## When it applies

Only while the terminal's foreground program is `ssh`, `mosh`, `mosh-client`, `autossh` or
`sshpass`, or while a running command block starts one of those programs (including through
`sudo`). A local shell, a build, an agent or a local program never gets predictions. The window's
Local Host is polled every 1.5 s for the foreground program, and the terminal's own command block is
checked on every key press, so starting `ssh` in an existing tab is enough.

Predictions are also disabled while the terminal is reading a password (`specs/terminal-workbench.md`,
"Password entry indicator"). A password character is never drawn locally.

## Behaviour

- Printable input (not Enter, Backspace, Escape, arrows, paste or any other control key) is written
  to the terminal immediately and remembered in a pending queue.
- Enter is forwarded without dropping the queue: the remote echo of the typed line is still coming.
- Remote output is matched against the queue. Matching bytes are recognised as the echo of something
  already on screen and are not drawn a second time. The rest of the output is drawn normally.
- A mismatch (a line editor redraw, an error, a different byte) erases the unconfirmed characters
  with backspace/space/backspace and then draws the real output. Nothing is erased over text before
  the prediction if the cursor has moved left.
- Backspace and other control keys discard the queue before the program sees the key, so the screen
  and the remote shell agree.
- A program that turns off remote echo leaves the predictions visible until its next output, which
  either matches (the program echoed the line itself) or erases them. The feature is a display
  optimisation; it never changes what is sent to the shell.

## Setting

Settings → Terminal → **Predictive local echo** and Terminal settings (the sliders button in the
terminal header) toggle `terminalPredictiveEcho`. It is on unless set to false. The header control
uses the same setting key; nothing is reset.

## Limits

- Predictions are byte-for-byte; a remote editor that redraws the line on every key (zsh
  syntax-highlighting plugins, full-screen TUIs) will usually cause a visible erase/redraw. Turn the
  setting off for those sessions.
- Wide characters count as one cell in the pending queue; a long prediction that wraps past the
  right edge is not erased on mismatch.
- Predictions are never stored, logged or sent anywhere; the queue lives in the terminal session
  and is discarded when the terminal closes.

## Verification

- `packages/ui/test/predictiveEcho.row2390.test.ts`: immediate local draw, echo reconciliation,
  mismatch erase, Enter/control behaviour and ssh/mosh command recognition.
- `tests/fixtures/predictive-local-echo-real-app.row2390.mjs` (real Electron app, disposable
  profile): a scripted stand-in `ssh` sleeps 400 ms before echoing; typing appears in under 100 ms
  with the setting on, the line is not duplicated when the echo arrives, and with the setting off
  the character is not visible before the 400 ms echo.
