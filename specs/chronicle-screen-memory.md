# Chronicle: local screen memory

Parity row 76. Chronicle is an opt-in, local record of the text that was on screen: every so often
it reads the text of the frontmost window of another app, keeps it for a few days on this Mac, and
lets the agent search it ("what was the error in the terminal an hour ago?"). Each capture takes a
screenshot of that one window in memory, reads its text, and discards the screenshot at once:
images are never stored. The earlier work-in-progress simulation was removed on 2026-09-29.

## Turning it on

- Settings → Computer Use → **Screen memory (Chronicle)**, off by default
  (`AppSettings.chronicleEnabled`). Options: capture interval (`chronicleIntervalSeconds`, 30–600,
  default 60), keep for (`chronicleRetentionDays`, 1–30, default 7), **Never record** apps
  (`chronicleExcludedApps`, names or bundle ids, at most 100) and **Record web browsers**
  (`chronicleRecordBrowsers`, off by default).
- **Browsers are skipped by default.** A private window (Safari Private Browsing, Chrome / Arc /
  Edge / Brave incognito) cannot be told apart reliably from outside the browser: its title does
  not always say so and the accessibility attributes that would are not public or need the
  Accessibility permission. So Chronicle skips every window of a known browser (by bundle id:
  Safari and Safari Technology Preview, Chrome and its channels, Chromium, Arc, Edge, Brave, Opera,
  Vivaldi, Firefox, Orion, Zen, DuckDuckGo, SigmaOS) unless the user turns on **Record web
  browsers**, whose description says that private windows are then detected only by their title.
- Every Chronicle setting, including **Record web browsers** alone, applies as soon as it is saved
  (`isChronicleSettingsPatch`); none waits for a restart.
  Orvlet's own built-in browser is part of Orvlet and never recorded.
- It needs the Screen Recording permission of Orvlet (the same one Computer Use and window capture use).
  Chronicle never asks for it: it checks with `CGPreflightScreenCaptureAccess` through the helper's
  `permissions` method and, without the permission, captures nothing and the settings say
  "Chronicle needs the Screen Recording permission. Grant it in Settings → Computer Use."
- While Chronicle is on and able to capture, every Orvlet window shows a small **Screen memory on**
  indicator in its title area with **Pause** (turns the setting off). Nothing is captured while the
  setting is off, the Mac is locked or asleep, or Orvlet is the frontmost app. Main listens to
  `powerMonitor` `lock-screen` / `unlock-screen` and `suspend` / `resume` and pauses the capture
  loop while locked or asleep (a capture in flight when the lock arrives stores nothing).

## Renderer status ordering

Main remains the sole owner of Chronicle status. Settings and the recording indicator read that
status through `IPlatformService.chronicle`; this display correction changes no capture, storage,
permission, approval or transport behavior.

For each mounted status-hook lifetime, subscribe to status events before requesting the initial
snapshot. Use the initial snapshot only when no status event has arrived during that lifetime:
a newer `on`, `off`, permission or unavailable event must not be overwritten by a delayed initial
read. A failed initial read leaves the display unknown until a live event arrives. Subsequent
live events continue to update the display normally.

Changing the platform's Chronicle instance or removing it starts a new display lifetime. The
previous instance's displayed status is immediately unknown in that new lifetime; its late
snapshot and queued callbacks cannot update it. Cleanup cancels callbacks before unsubscribing,
including React StrictMode's setup/cleanup/replay. No saved settings or status data are migrated.
Mounted-hook tests cover these ordering and disposal cases; actual Screen Recording permission,
screen capture and ChronicleSearch acceptance remain separate desktop gates.

## Capture pipeline (Main, `packages/desktop/src/main/chronicle/`)

1. **Tick.** Every interval, one capture at a time; a slow capture delays the next tick.
2. **Frontmost window.** Through the Computer Use capture helper (`specs/computer-use.md`, "One
   capture process"; `captureFrontmostWindow`, `specs/appshots.md`): Orvlet itself, apps Computer Use never touches
   (password managers, Keychain Access, the login window, the authentication agent) and apps on the
   **Never record** list are skipped, and so are browser windows unless **Record web browsers** is
   on (then a window whose title marks private browsing, "Private", "Incognito", "InPrivate", is
   still skipped).
3. **Text.** Main hands the screenshot in memory to the **text recognition helper** (see below),
   whose `recognizeText` method runs Apple's Vision text recognition (`VNRecognizeTextRequest`,
   accurate level, language correction on) and returns the lines top to bottom. The screenshot is
   dropped right after.
4. **Filter.** Secret-shaped values are replaced with `[redacted]` using the privacy filter's
   `findSecretSpans` and the shared token shapes. Several rules can report the same or overlapping
   spans (a `ghp_` token in `GITHUB_TOKEN=ghp_…` matches both the token shape and the assignment),
   so the spans are merged first and each merged span is replaced once: every character of every
   reported span is removed and no text outside the spans is removed. Then the shared secret text
   redaction runs, which replaces a credential header (`Authorization`, `Proxy-Authorization`,
   `Cookie`, `Set-Cookie`) through the end of its line, because an unquoted header value has no
   other end. When the header is the start of a quoted string on screen (a `curl -H "Authorization:
   Bearer …" https://…` line, code, a page collapsed to one line), its value ends at the matching
   closing quote (`"`, `'`, `“`…`”`, `‘`…`’`; a backslash escapes an ASCII quote), so the header
   value becomes `[redacted]` and the rest of the line (the URL, the next arguments) is kept and
   searchable. A header with no closing quote on its line is redacted through the end of the line
   as before. The rule is idempotent, so `ChronicleSearch`'s second redaction keeps the same text.
   Text shorter than 20 characters, or the same as
   the previous entry for that window, is not stored. At most 20 000 characters per entry.
5. **Store.** One JSON line per entry in `<Orvlet data root>/chronicle/<YYYY-MM-DD>.jsonl`
   (`{ id, capturedAt, app, bundleId?, windowTitle?, text }`), data root as for the team board
   (`defaultOrvletDataRoot`). The folder is created with mode 0700 and files with 0600.
6. **Retention, whatever the setting.** Main deletes day files older than the retention at start,
   after each capture and every hour, also while Chronicle is off, and writes the current retention
   to `policy.json` in the folder (`{ retentionDays }`) so the agent's search never returns older
   entries even before they are deleted.

Main owns writing; nothing else writes the folder. Turning Chronicle off stops capturing at once;
**Delete screen memory** in Settings removes the folder's entries, and a capture that was in flight
when Delete ran stores nothing: every write to the folder (storing an entry, retention, the policy
file, Delete itself) runs on one serial chain, Delete bumps the capture generation before it joins
the chain, and a capture checks the generation again inside the chain right before it appends. A
write that already started finishes before Delete removes the files; an entry whose write finished
while capture was paused (locked or asleep) or turned off counts as stored, but a status is
published only while Chronicle is on and the service has not been disposed (turning it off during
a write leaves the status "off"). After `dispose()` nothing publishes a status or schedules work
again: not a capture in flight, not `deleteAll()`, not a retention pass (`prune()` does not re-arm
its hourly timer). After Delete the status shows
the reset at once: no entries today and no last capture time (or "off" when Chronicle is off).

The folder is Orvlet private state. `isOrvletPrivateStatePath` in
`packages/shared/src/secret-file-paths.ts` classifies the `chronicle` directory under Orvlet's data
root as private, and `packages/shared/src/command-sandbox-spawn/private-state-rules.ts` adds it to
the command sandbox's path and name-based rules. Agent file tools and guarded commands cannot read
or list the store even in Full access; only `ChronicleSearch`, which asks every time, reads it.
`tests/private-state-guard-areas.test.ts` covers the path classifier and permission flow, and on
macOS runs a real Seatbelt-denied `cat` and `ls` against a fixture Chronicle store. This guard is
implemented in the current source; it is not a pending path addition.

## Text recognition helper

Text recognition runs on its own instance of the Computer Use helper binary, separate from the
agent's capture helper and the observation helper
(`packages/desktop/src/main/computerUse/computerUseTextRecognition.ts`, owned by the Computer Use
controller in Main). Chronicle and the demonstration recorder (`specs/demonstration-skill-recorder.md`)
share it.

- **Why a separate process.** The first `VNRecognizeTextRequest` after the system's text recognizer
  was evicted (cold start, memory pressure) took 19 s, more than 20 s and more than 60 s on the
  development Mac (2026-10-14, row 76 receipt); warm calls take 0.05–0.35 s. The helper that
  captured screenshots then was serial, shared with the live preview, window capture, dictation and the
  Chronicle capture, and ended 10 s after its last use, so every Chronicle tick met a fresh process
  (captures now run in the agent's capture helper, `specs/computer-use.md`, "One capture process"). A cold recognition
  there held every screenshot behind it for up to its 20 s timeout, the timeout killed the shared
  helper (the next tick started cold again and Chronicle stored nothing until the system cache
  warmed), and a preview refresh timeout or the idle end could kill a running recognition.
- **Only text recognition.** Main sends this instance nothing but `recognizeText` with image bytes
  it already holds: no screen read, no permission check, no input. A screenshot, window capture, preview
  refresh or agent action never waits behind a recognition, and a slow or failed recognition never
  ends another helper.
- **Timeout.** Every `recognizeText` request may take up to 120 s (`TEXT_RECOGNITION_TIMEOUT_MS`),
  enough for the measured cold loads. The bound applies to every request, not only the first one of
  a process, because memory pressure can make the recognizer cold again inside a running helper and
  nothing else waits on this process. A timeout ends this helper only, as for any helper request
  (`specs/computer-use.md`); that capture stores nothing (logged as a failed capture), and the next
  recognition starts a fresh instance. A recognition still running when Chronicle is turned off,
  paused or deleted finishes in the helper and its result is discarded by the existing staleness
  checks; a slow recognition delays the next tick (one capture at a time).
- **Lifetime.** Started by the first recognition. It stays for 15 minutes after the last
  recognition finished (`TEXT_RECOGNITION_HELPER_IDLE_MS`, longer than the longest Chronicle
  interval of 600 s), so the loaded recognizer is reused between ticks; the idle timer runs only
  while no recognition is in flight. There is no separate warm-up request: the first recognition is
  the warm-up and has the full bound. Computer Use **Stop** does not end it, because it controls and
  captures nothing. Disposing the controller (quit) closes it like the agent helper: natural close
  when idle, immediate termination when a recognition is in flight. After disposal no new instance
  starts.
- **Cost.** One more helper process while Chronicle or a demonstration recording recognizes text,
  holding the Vision recognizer's memory; it exits 15 minutes after recognition stops.

## Agent access

- `ChronicleSearch` (CLI tool, local macOS workspaces only): `query` (words, all must match,
  case-insensitive), optional `app`, `since_hours` (default 24, at most the retention in
  `policy.json`) and `limit` (default 5, at most 20). It reads the store files directly and returns
  the matching entries newest first as `[time] App — Window title` followed by the matching lines
  with two lines of context. Every result is passed through the secret redaction again (entries
  written by an older build or missed by the capture filter), each entry's excerpt is at most 2 000
  characters and the whole result at most 8 000. With Chronicle off or no entries it says so.
- Approval: **asks every time, in every mode** (Full access and plan mode included) and offers no
  "always allow"; the approval reviewer never answers it (hard limit, like reading the clipboard).
  Screen text may contain anything the user had on screen, and a search's result goes to the model
  provider and could be sent on by another tool, so each search is the user's decision. Screen
  memory is labeled untrusted content in the result.
- Screen memory is never added to the conversation automatically.

## Verification

- `tests/chronicle-screen-memory.test.ts`: the pipeline with a fake capture source and fake text
  recognizer (interval, one capture at a time, skipping Orvlet, forbidden and excluded apps and
  private windows, no capture without the permission and never a permission request, secret
  redaction, dedupe, length limits, retention pruning (also while off, on the hourly timer), file
  modes, off stops at once, delete during an in-flight capture, pause while locked, browsers
  skipped unless opted in) and the `ChronicleSearch` tool reading a store written by the pipeline
  (all-words match, app filter, time window capped by `policy.json`, result redaction and size caps,
  off/empty messages, asking in build, plan and Full access with no always-allow, reviewer hard
  limit).
- Swift `protocol-tests.swift`: `recognizeText` params; the text recognizer itself runs on a
  rendered image with no permission (`ocr-tests.swift`, built and run like the protocol tests).
- `tests/computer-use-text-recognition.test.ts` (fake helpers as Node child processes and a
  recording client): `recognizeText` goes only to its own helper instance (diagnostic role `ocr`)
  with the 120 s bound; a stalled recognition does not delay `captureFrontmostWindow` on the
  capture helper; a recognition timeout ends only the text recognition helper and the next
  recognition starts a fresh one while the capture helper keeps running; the idle end never
  interrupts a recognition in flight; Stop keeps it; dispose closes it and refuses later requests.
- `tests/chronicle-real-helper-ocr.test.ts`: the built helper binary through the production text
  recognizer (no separate warm-up request), the Chronicle store and `ChronicleSearch`; it logs how
  long the first recognition of a fresh process and the next one took. It cannot force the system's
  recognizer cache cold, so a cold run is observed only when the system happens to be cold.
- **Owner acceptance (not verified):** first confirm Screen Recording is granted to the exact
  application that owns the running helper: the `Orvlet.app` bundle for a packaged run or the
  `Electron.app` bundle for a development run. Chronicle only preflights this permission and never
  opens the macOS permission prompt. After confirming the grant for that identity in macOS privacy
  settings, turn Chronicle on, keep a text-heavy non-private window in front for two
  configured intervals, then use `ChronicleSearch` to find a distinctive word from that window. A
  successful result qualifies the live capture → OCR → local store → search path. If the grant is
  absent, the expected result is the `permission-missing` status without a prompt. No live owner
  acceptance is claimed until this check is run with the actual app identity.
