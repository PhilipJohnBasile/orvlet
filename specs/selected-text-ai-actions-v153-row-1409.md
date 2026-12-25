# Selected text AI actions (row 1409)

## Goal and scope

On macOS, a user can save named prompts in Settings and run one from the Services menu of any app
that offers a selected plain-text range. The action sends that selection to the Host and model
already selected for Orvlet's active workspace. Orvlet shows the result for review; only when the
user then chooses **Replace selection** is the plain-text result returned to the calling Services
request, which lets macOS replace the original selection. Running the action and replacing the
selection are two separate explicit user actions: invoking a named Services item for one
selection, then confirming the replacement in Orvlet.

This feature does not inspect unrelated windows or poll the system clipboard. It uses the selection
that macOS Services passes to Orvlet. Reading the selection and reviewing a result need no
Accessibility permission; **Replace selection** does, because Orvlet must confirm that the reviewed
selection is still the one macOS will replace (see "Replacing only the reviewed selection"). Orvlet
only preflights that permission and never asks for it. It does not
create or modify a task, call a fallback provider, or enable agent tools. The existing
`generateWorkspaceText` runtime records its normal model request/completion events in the owning
Host; that event persistence includes the selected text and returned text. Settings disclose this
before users add or invoke actions.

"The chosen local task" of the acceptance gate is the saved action the user chose in the Services
menu, run once by Orvlet's active workspace on this Mac: the selection reaches that action's single
model request and the review dialog of the window that received it, and nothing else (no task, no
other window, no log, no file, no URL or process argument).

## State and ownership

- Saved actions are part of the local desktop `AppSettings` value. Settings validation is the source
  of truth for action IDs, names, prompt size and item count. The renderer's existing settings owner
  edits them; Main uses the latest validated settings only to install Services and verify an invoked
  action still exists. The feature is enabled exactly while **Send to Orvlet in the Services menu**
  (`sendToOrvletServices`) is on.
- Main owns the macOS Services workflows, the private local request transport, request correlation,
  and the bounded pending response (`selectedTextAiMain.ts`, `selectedTextAiActionBroker.ts`,
  `selectedTextAiActionCompletionRouter.ts`, `selectedTextAiServices.ts`). Main does not own a task or
  conversation for this feature.
- The receiving window's renderer owns request presentation, the review step and calls the normal
  workspace agent service (`SelectedTextAiActionIntake.tsx`). `generateWorkspaceText` receives the
  workspace identity/remote session through the existing workspace-service resolver and uses the
  currently preferred model from that same Host. Its request specifies no tools, an explicit request
  source, bounded output and an operation ID that the renderer can cancel through the existing
  workspace text-generation service.
- The Service request has one fresh ID and one deadline. Main sends it to one Host-owning main window
  (the focused one, else the most recently focused), records that window's `webContents` ID, rechecks
  Host ownership on completion, and consumes the pending entry before resolving it. A completion is
  accepted only once from that same renderer. Timeout, window disposal, rejected provider call,
  missing model, cancellation, a declined replacement or a changed/disabled action resolves without
  replacement. Late results are ignored. Duplicate action IDs or concurrent state changes cannot
  redirect a result to another selection.

## Private transport

- The socket lives in a directory private to the user inside the per-user temporary folder
  (`<os temp>/orvlet-selected-text-<uid>/<key>.sock`, directory mode `0700`, socket mode `0600`).
  `<key>` is the first 16 hex digits of the SHA-256 of Orvlet's `userData` path, so a packaged
  Orvlet, a preview build and an isolated test profile never share a socket. The directory is
  created if missing; an existing directory that is not a directory, belongs to another user or is
  readable by others is refused and the feature reports itself unavailable in the log. The path stays
  below the 104-byte Unix socket limit.
- A request is one line `ORVLET_SELECTION_AI_V1 <request uuid> <action uuid> <base64 UTF-8 selection>`;
  the reply is one of:
  - `ORVLET_SELECTION_AI_OK <base64 result>`: the person chose **Replace selection**;
  - `ORVLET_SELECTION_AI_NONE`: the request reached the review dialog and ended without a
    replacement (Don't replace, Cancel, a failed generation, Main's deadline, the window going away,
    or the action changing before the answer), so Orvlet's own dialog or notice already told the
    person;
  - `ORVLET_SELECTION_AI_ERROR`: Orvlet refused the request before any dialog showed it (the
    feature is off, the action no longer exists, the frame is malformed or too large, four requests
    are already pending, no main window can show it, or Orvlet is stopping).

  At most four requests are pending; a frame larger than the selection bound, malformed base64 or
  invalid UTF-8 is refused. A request is not delivered twice: the Service client retries only when
  it could not connect at all.

## Data and privacy boundary

- A saved action has a stable ID, a display name and a user-authored prompt. The selection is appended
  as an explicitly delimited user-data section; saved prompts cannot interpolate the selection
  repeatedly or silently choose a model/provider.
- A Services invocation carries UTF-8 selected text through the owner-only local transport. Validate
  the action ID, selection size, message framing and request version before forwarding it to the
  renderer. Do not log the selected text, saved prompt, provider payload or generated text, or add
  feature-specific persistence for them.
- The prompt and selected text go only to the Host and currently selected model explicitly resolved
  for Orvlet's active workspace. The owning Host's existing model request/completion events retain
  the input and output under that workspace's normal runtime event storage; the action feature adds
  no separate prompt or result history. If that workspace is remote, use its existing workspace identity
  and remote session routing; never infer identity from the path alone. No provider authorization is
  fabricated.
- Only a successful text response that the user chose to apply, while the witnessed selection is
  still current, is returned as the Services output.
  Errors, cancellations and **Don't replace** leave the caller's selection unchanged. Standard macOS
  Services return-type handling performs the replacement in the app that made the request; the app
  does not synthesize keystrokes, write to the global clipboard (except when the person clicks
  Copy result) or change anything in the frontmost app; its Accessibility use is the two read-only
  `focusedSelection` readings described in "Replacing only the reviewed selection". Switching to
  another app while Orvlet waits therefore cannot put the result into that other app.
- Text crosses the Service exactly. The selection reaches the Service's shell on standard input,
  never as a process argument (Automator's "as arguments" mode exposes it to `ps` and rewrites it in
  decomposed Unicode, NFD). The shell passes the result on as one base64 line, and a following
  Run AppleScript action decodes it into the returned string, so macOS's trimming of a shell
  action's final newline cannot change it. The replaced text is byte-for-byte the reviewed result:
  Unicode normalization, CRLF, blank and trailing lines included.

## Replacing only the reviewed selection

macOS applies a Service's returned text to the requesting text view's selection *at the time the
answer arrives*, not to the selection the Service was invoked on, and the requesting app stays
responsive while Orvlet waits for the review (measured 2026-10-10 in TextEdit: a selection moved
during review was the one replaced). So Main witnesses the selection and checks it again:

1. When Main receives a request, before it brings its window forward, it asks the Computer Use
   helper (Main only, read only) for the frontmost app and, through Accessibility, that app's focused
   element: its identity, selected range and the SHA-256 of its selected text (`focusedSelection`;
   the helper never returns the text). The witness is valid only when that digest equals the digest
   of the selection the Service delivered.
2. The review dialog always shows the result. When there is no valid witness it explains why and
   offers **Copy result** instead of **Replace selection**: Accessibility is not allowed for Orvlet
   ("Allow Orvlet under Accessibility in Computer Use settings to replace selections"), the helper is
   missing or older than this method (it answers `unknown_method`), Orvlet itself was in front, the
   focused element is a password field or has no selection, or the focused selection is not the
   delivered text.
3. When the person chooses **Replace selection**, Main reads the same app's focused element again.
   Only when the app is still running and the element, the selected range and the selected text's
   digest all equal the witness does Main answer the Service with the result. Otherwise the Service
   ends without a value (`ORVLET_SELECTION_AI_NONE`), nothing is replaced, and the dialog stays open
   with "The selection in <app> changed after you chose the action, so nothing was replaced." and
   **Copy result**. A Replace that Main refuses for any other reason (the action changed, the feature
   was turned off) is reported the same way.
4. Copy result writes the reviewed text to the clipboard only when the person clicks it.

The check and macOS's replacement are separate steps, so a selection changed in the few
milliseconds between them is not detected; this is a residual race, not a guarantee.

## Workflow and failure semantics

1. With **Send to Orvlet in the Services menu** enabled, a packaged Orvlet installs one
   text-returning service per valid saved action (`~/Library/Services/Orvlet AI Action <id>.workflow`,
   named "Orvlet: <action name>"). Each workflow has two actions: **Run Shell Script** (`/bin/zsh`,
   input passed to stdin) is the service client below, and **Run AppleScript** turns its one-line
   answer into the Service's output. Removing actions or turning the setting off removes only
   workflows installed by this Orvlet bundle. Saving actions refreshes the Services index after
   changed workflows are written. A development run (not packaged) never installs or removes these
   workflows, because its executable belongs to the generic Electron bundle; it still runs the socket.
2. When invoked, macOS supplies the selected string on the shell's standard input (Automator appends
   one newline, which the client removes). The service client first sends the request to the socket;
   only when it cannot connect does it start Orvlet with `open -a` and retry for up to 20 seconds. It
   does not put selection text in a URL, process argument, log or file.
3. Main validates the live action ID and forwards the request to the chosen main window and brings
   that window to the front (not in background acceptance mode). The renderer shows the action name,
   the selection size and a short preview, and a Cancel button while the target workspace's
   `generateWorkspaceText` service runs. The user can cancel before the provider finishes.
4. On success, the renderer shows the result with **Replace selection** and **Don't replace**.
   Replace returns the plain-text result for the same request ID; Main writes it as the Service
   response and the request is removed and cannot be replayed. Don't replace, Cancel, closing the
   dialog or the window, or Main's deadline (180 seconds, the Service's `NSTimeout`) return nothing.
   When Main's deadline passes first, the dialog closes and says nothing was replaced.
5. If Orvlet cannot start, the transport is unavailable, the saved action is stale, the selection
   is empty or exceeds bounds, no window or ready workspace exists by the deadline, model
   configuration is absent, the request is cancelled, or generation fails, the Service reports no
   transformed value; the source selection remains unchanged and the UI exposes an English
   actionable error where Orvlet is available.
6. How the Service ends without a value:
   - `ORVLET_SELECTION_AI_NONE`, or an empty selection: the shell prints nothing and the AppleScript
     action cancels the workflow (error -128), which macOS ends silently. The person already saw
     Orvlet's dialog or notice, and a generic Automator error alert would be wrong after a
     deliberate **Don't replace**.
   - `ORVLET_SELECTION_AI_ERROR`: the shell prints `ORVLET_REFUSED` and the AppleScript action fails
     with "Orvlet could not run this action, so the selection was not changed. Open an Orvlet
     window, check the action in Settings, and select less than 1 MB of text."
   - No reply (Orvlet cannot be reached or started): the shell prints `ORVLET_UNAVAILABLE` and the
     AppleScript action fails with "Orvlet could not be reached, so the selection was not changed.
     Open Orvlet and try again."

   macOS shows either failure as the Service's error alert in the requesting app; the selection is
   unchanged in every case.

## Verification and acceptance

- Pure tests cover action validation and bounds, prompt composition (including newline/Unicode input),
  service Info.plist input/return types, the workflow's two actions, stdin input and Automator
  input/output metadata (parsed with `plutil`), installer write/remove ownership, request
  correlation, Host-owner and exact-sender completion checks, timeout/cancel, duplicate and late
  responses, and changed action configuration
  (`tests/selected-text-ai-actions-v153-row-1409.test.ts`,
  `tests/selected-text-ai-action-ownership-v153-row-1409.test.ts`).
- Transport tests run the real broker on a private socket and the exact generated Service shell
  script under `/bin/zsh` with `nc`, fed on stdin as Automator feeds it: exact NFC/NFD, CRLF and
  trailing-newline selections and results, declined replacement, empty selection, disabled feature,
  stale action, Orvlet that cannot be started, the `NONE`/`ERROR` reply kinds, oversized and
  malformed frames, one delivery per invocation, socket directory privacy and Main's dispatch to one
  owning window with cancel on deadline and window loss. The workflow's exact Run AppleScript action
  runs under `osascript`: exact decoding, silent cancel and the English refused and unavailable
  errors
  (`tests/selected-text-ai-main-row-1409.test.ts`).
- Renderer tests cover that the invocation resolves the active workspace's owning Host and
  preferred model, passes no tools, forwards abort, shows the result for review and returns it only
  after Replace selection (`packages/ui/test/selectedTextAiActionReview.test.ts`).
- Witness tests: Main reads the app in front before it comes forward and re-reads the same app on
  Replace; a moved range, edited text, another element, no helper, an older helper
  (`unknown_method`), a failing helper or a mismatched selection never reach the Service; a Replace
  for a changed action is reported (`tests/selected-text-ai-main-row-1409.test.ts`,
  `tests/selected-text-ai-focused-selection-row-1409.test.ts`, Swift `protocol-tests.swift`).
- A real Electron run (isolated profile, scripted local model) drives the exact Service script
  against the live app's socket and confirms review, replace, decline and cancel
  (`tests/fixtures/selected-text-ai-actions-real-app.mjs`; not rerun since the witness was added:
  it has no requesting app, so Replace is now refused there).
- Two-app acceptance in the real Electron app with a real local model
  (`tests/fixtures/selected-text-ai-two-apps-real-app.row1409.mts`): actions saved and reviewed in
  Settings, Services invoked from TextEdit and Script Editor, Replace, Don't replace, the owner
  reloading during review and the selection moved during review. Executed 2026-10-11, 50/50
  checks; receipt `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1409/`.
- macOS acceptance invokes a built Services workflow from at least one external text editor, proves
  the selected text reaches the configured prompt once, proves Replace selection replaces exactly that
  selection, and proves Don't replace, cancel and failure leave it unchanged. The 2026-10-09 run
  (`docs/parity-workstreams/receipts/completion-lanes-b/1409.md`) installed the workflows through
  Main's own installer in `~/Library/Services` and chose them from TextEdit's Services menu, with
  Main's module serving the socket and the renderer's review session answering; running the same
  path inside the packaged app needs a packaged build installed by the owner.

## A model per saved action (row 2381)
A saved action may carry an optional `modelSelection` (`providerId`, `modelId`). When the action runs, `resolveSelectedTextActionModel`
(`packages/shared/src/selected-text-ai-actions.ts`) uses it if that model is still offered by the workspace's model view; otherwise it
uses the workspace's chosen model and the intake shows a notice that the pinned model is no longer available. The pin applies only to
that run: no chat default or workspace setting is written. The editor in Settings has a "Model for this action" select (default: the
workspace's model). Executed: `tests/selected-text-action-model.row2381.test.ts` (3) plus the existing row-1409 tests. Not run: a real
action run in the packaged app with a pinned model, and a rendered test of the editor select.
