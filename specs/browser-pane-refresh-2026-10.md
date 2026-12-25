# Browser pane and computer-use refresh (October 2026 comparator refresh)

Rows 1800, 1897, 1820, 1901, 1906 and 1844 of the parity ledger. This is an independent local-first
desktop workbench: nothing here adds telemetry, a hosted service, a vendor catalog or a hidden network
request. Each section says what is local, what is user-started and what is not built.

## Address bar history and search fallback (row 1800, extends row 973)

- **History.** The built-in browser keeps its own browsing history (`browser-history.json` in the
  user data folder, atomic write, at most 2,000 pages, 50 visit times per page). A page is recorded
  once it has finished loading in a **user-controlled** tab (the human browser surface). Agent tabs,
  per-task profiles and temporary sessions never record. Only `http:` and `https:` pages are kept;
  the stored URL has no user name, password or fragment and its credential-like query values are
  `[redacted]` (the same `redactDownloadUrl` rules as the download history). The title is added when
  it arrives and truncated to 200 characters.
- **Suggestions.** Typing in the address bar suggests up to six pages from that history: pages whose
  address starts with the typed text first, then pages with a title word that starts with it, then other
  matches; ties go to frequent, then recent pages (`suggestBrowserHistory`). Arrow keys move, Enter
  opens the highlighted page, Esc closes the list. Nothing is suggested for empty text or in an agent
  tab, and no suggestion is fetched from the network.
- **Search fallback.** Text typed in the address bar that is not an address runs a web search instead
  of showing "Only http, https, file, about, and data URLs are supported" (`resolveAddressBarInput`).
  An address is text with a recognised allowed scheme, `localhost`, a host with a port, or a host
  containing a dot and no whitespace. Everything else (`how to cook rice`, `cats`) opens
  `https://duckduckgo.com/?q=<text>`. An explicit scheme that is not allowed (`javascript:`) stays an
  error and is never searched. The search template must be `https`. This is a request the user started
  by pressing Enter; nothing is sent while typing.
- **Settings → Browser → History** lists the pages (title, address, last visit) with a search box,
  **Remove** per page and **Clear history** for the last hour, last 24 hours, last 7 days, last 30 days
  or all time (visits inside the range are removed; a page with older visits stays). **Clear all
  browser data** also clears the history.
- IPC: `orvlet:browser-history-list`, `…-record`, `…-set-title`, `…-remove`, `…-clear-range` (invoke) and
  `orvlet:browser-history-changed` (Main → renderer). Main owns the file; the renderer owns the typed
  text and the highlighted suggestion.
- Verification: `tests/browser-history-row1800.test.ts` (recording, redaction, ranking, search
  fallback, range clearing, persistence, unreadable-file handling) and
  `packages/ui/test/browserAddressHistoryRow1800.test.tsx` (suggestion list and Settings group).

## Keep cookies (row 1897, extends row 771)

- The browser pane menu (⋯) has a **Keep cookies** checkbox for the shared built-in browser profile
  (per-task and temporary profiles have their own rules and do not show it). The default is on, the
  earlier behavior.
- When off, Main removes the cookies of the shared profile when the app quits (inside the quit
  preparation barrier, `clearStorageData({ storages: ["cookies"] })` then `flushStore`) and again at
  the next start, in case the last run did not quit cleanly. Other site data is untouched.
- The choice is kept in `browser-cookie-policy.json` in the user data folder; an unreadable file means
  on. IPC: `orvlet:browser-keep-cookies-get`, `…-set` (invoke) and `orvlet:browser-keep-cookies-changed`.
- Verification: `packages/ui/test/browserPaneRefreshRows.test.ts` (policy file, enforce at quit and start,
  failing clear) and `packages/ui/test/browserPaneMenuTogglesRows1897And1820.test.tsx` (the menu item).

## Auto-verify changes (row 1820, extends row 10)

- Auto-verify is **on by default**. It is turned off for a project by `auto_verify = false` in
  `.orvlet/environment.toml`, or by the **Auto-verify changes** checkbox in the browser pane menu (or the
  Settings → Environments switch), which stores `autoVerify` in the project's record. The file wins: when
  it says `false` the menu item is disabled and says why.
- With it on and a dev server running at a known URL, the agent's workspace instructions say: after
  changing files that affect the UI, open the URL with Browser Use, **take a screenshot** of the running
  preview, check the page for errors (console messages and failed requests) and confirm that the change
  works **before finishing the response**, and report what was seen. Normal tool approvals apply and
  page content is untrusted. The setting never grants Browser Use or changes the permission mode.
- State: `ProjectEnvironmentState.autoVerify` (effective value) and `autoVerifySource`
  (`default`, `user`, `file`). Behavior change from before: the setting used to be off by default;
  `specs/project-environments.md` is updated.
- Verification: `packages/services/test/projectEnvironments.test.ts` and `workspaceInstructions.test.ts`
  (default on, hint text, user off, file off wins) and the menu test above.

## Local HTML, PDF and video paths open in the browser pane (row 1901)

- Clicking a path in a chat message that names a local `.html`/`.htm`, `.pdf` or video file (`.mp4`,
  `.m4v`, `.mov`, `.webm`, `.ogv`) opens its `file:` URL in the browser pane instead of the code viewer
  or an external app (`shouldOpenLocalFileInBrowserPane`, used by `handleOpenMarkdownFileLink`).
  Files of a remote workspace (a workspace identity or remote session) are never opened that way: a
  `file:` URL would name the wrong machine. Other file types behave as before.
- Verification: `packages/ui/test/browserPaneRefreshRows.test.ts` (the decision table).

## Contextual prompt suggestions for the current web page (row 1906, extends row 1074)

- While the browser pane (selected and visible, not a temporary session) shows a page, the empty
  composer's suggestion chips lead with up to three prompts for that kind of page, plus a one-line tip:
  a local dev server, a video watch page, a GitHub pull request or issue, a documentation page, a local
  PDF, video or HTML file, or any other page (`webPagePromptSuggestions`). Only the scheme, host, path
  shape and title are read, in memory (`browserPageContext`, cleared when the pane hides or navigates);
  the query, fragment and page content are not. Choosing a chip only puts its text in the composer; it is
  never sent for the user. Setting `promptSuggestions.webPages` (Settings → Agent behavior → Prompt
  suggestions), default on.
- Not built: suggestions inside the Chrome extension (needs the user's own browser; see row 1818).
- Verification: `packages/ui/test/browserPaneRefreshRows.test.ts`.

## Capture a screen region as visual context (row 1844, extends row 700)

- The composer's add menu has **Capture screen region** (macOS desktop). Main runs macOS's own region
  selection, `/usr/sbin/screencapture -i -s -x -t png <temp file>`: the user drags a rectangle, Main reads
  the PNG, deletes the temporary file and returns it; the composer attaches it as
  `Screen region <date time>.png` like any image (the existing upload and paste paths are unchanged). Esc
  attaches nothing. One selection at a time; a result over 20 MB is refused.
- Permission: Main reads the Screen Recording status without prompting (`getMediaAccessStatus`); without
  it nothing starts and the composer offers the existing System Settings route. Only a composer in a main
  or task window may ask. IPC: `orvlet:capture-screen-region`.
- Verification: `tests/screen-region-capture-row1844.test.ts`. The interactive drag itself needs a person
  and the Screen Recording grant, so it is an owner step.

## Hide other apps during foreground computer use (row 1885, extends row 12)

- When the agent sends **foreground input** to an approved app (click, type, key, scroll, drag, menu
  selection, set value, perform action and the other non-observation commands; not `background: true`
  actions, which are accessibility-only), Main first asks the Computer Use helper to hide every other
  regular app (`hideOtherApps`, a main-thread `NSRunningApplication.hide()` per app, confirmed by reading
  `isHidden`). Orvlet itself and every app the agent has used in this run stay visible. Observation
  (`getAppState`, `screenshot`, `listApps`, zoom, find) hides nothing.
- Only the apps the helper actually hid are remembered and restored: an app the user had already hidden
  stays hidden, and an unhide never activates an app (`unhideApps`).
- The apps are restored when the run goes idle (the same 4-second idle that hides the indicator), when
  the user presses Stop, when the screen locks and when Orvlet quits, unless **Unhide apps when
  finished** (Settings → Computer Use, `computerUseUnhideApps`, default on) is off. Off leaves them hidden
  and forgets them; the setting is read when the run ends. An unreadable setting restores.
- Hiding is a convenience: a helper failure is logged and never blocks the action the user approved.
- Verification: `tests/computer-use-window-hider-row1885.test.ts` (hider policy and the controller with a
  fake helper) and a live smoke of the real helper against one benign app,
  `tests/fixtures/computer-use-hide-others-smoke.row1885.mjs`
  (receipt `docs/parity-workstreams/receipts/rf-browser-20261024/row1885-helper-smoke.json`). A run on the
  owner's real desktop hides the owner's own windows, so it is an owner check. The real-app
  acceptance scripts under `tests/computer-use-real-*.test.ts` now hide the other apps too.

## Simulator ownership, consent and auto-shutdown (row 1808, extends row 13)

- **Ownership.** Each iOS Simulator belongs to the session that booted it (`simulator-lifecycle`, a pure
  policy in shared). The window learns a boot from the finished `IosSimulator` `boot` call: the result
  says `Booted: …` when the call started the device and `Already running: …` when the user (or an earlier
  call) had. Only a call that ended within the last minute counts, so a history loaded from an earlier run
  never claims a device. The first session to use a device owns it; a later boot of the same device by
  another session changes nothing. The device pane belongs to that session's task (`ownerTaskId`) and
  switches with the session. Leases are kept in Main's memory for this run only.
- **Consent.** Unchanged and already enforced (`specs/device-tools.md`, "Approvals"): the first control
  action on a device asks, and **Always allow controlling <device> in this project** stores one rule that
  covers every later control action on exactly that device. Opening a URL, installing, launching and
  building (`launch`, `install`, `open_url`) are control actions that follow the permission mode: they
  ask in Build mode and in Full access, are denied in Plan mode, and read actions never ask.
- **Shutdown.** Main (`simulatorLifecycle.ts`) shuts down, with `simctl shutdown`, only simulators the app
  booted: when Orvlet quits (inside the quit barrier), when the owning session is archived or deleted
  (`notifyTaskLifecycle`), and 10 minutes after its pane was detached (the tab closed by any close path)
  unless the pane is shown again, which cancels the timer. A simulator the user booted is never shut down,
  and a device that is already shut down is not an error. A failed shutdown is logged without paths and
  does not stop the others.
- IPC: `orvlet:simulator-lifecycle-event` (invoke; only main and task windows; the event is validated:
  UDID, bounded ids). Main owns the process and the timer, the renderer owns which session booted,
  attached and archived.
- Verification: `tests/simulator-lifecycle-row1808.test.ts` (policy, manager with fake timers) and
  `tests/standalone-device-tools.test.ts` (consent and permission modes). A real `simctl` shutdown of a
  simulator booted by the test is `tests/simulator-lifecycle-real-row1808.test.ts` (needs a booted-able
  simulator and CoreSimulator; see the receipt for whether it ran).

## Ask about a YouTube video (row 1822)

- On a YouTube video page (`youtube.com`, `m.`, `music.` or `youtu.be`, https, a watch, shorts, live or
  embed address), the browser pane menu offers **Ask about this video**. It runs one fixed read-only
  script in the video page (`YOUTUBE_TRANSCRIPT_SCRIPT`): it reads the page's own player data for the
  caption tracks, picks the track in the app language (written captions before automatic ones), and
  fetches that one track from the page's own origin, only if its address is on `youtube.com`, as the
  player itself does with the page's cookies. Nothing is sent anywhere else and nothing is stored.
  When an anonymous session gets an empty caption reply (YouTube asks for a PO token), the same script
  falls back to the page's own player transcript (`movie_player.getTranscript()`) and then to the
  transcript panel the page renders, opening it with its own "Show transcript" control; both are the
  page's content, read in the same page, and the events are mapped to the same bounded shape.
- The result is validated (`parseYouTubeTranscriptPayload`: bounded events, sanitized ids) and put in
  the composer as `Answer from the transcript below of the YouTube video "<title>" (…)`, the timestamped
  transcript in a fenced block (up to 60,000 characters, cut on a line boundary and marked "cut for
  length"; a run of backticks in a caption is replaced so it cannot close the fence), and `My question: `.
  The text says the transcript is data, not instructions. The user types the question and sends it; the
  answer is grounded in the transcript the model was given.
- A video with no captions, a page that is not a video and a failed fetch say so in a notice and put
  nothing in the composer.
- Verified on the live site (2026-11-02, source Electron, disposable profile, scripted model; receipt
  `docs/parity-workstreams/receipts/w57-20261030/1822/`): the real watch page loaded, the menu offered
  Ask about this video, and the draft carried the page's timestamped transcript (the caption endpoint
  still answers 200 with 0 bytes to an anonymous session, so the rendered-panel fallback supplied it);
  the question's model request carried the transcript and a grounded answer appeared.
- Verification: `tests/youtube-transcript-row1822.test.ts` runs the page script against a fake player,
  caption endpoint and rendered panel, and
  `packages/ui/test/browserPaneMenuTogglesRows1897And1820.test.tsx` covers the menu item.

## Browser tool: every page image and structured data (row 1811)

Two commands of the built-in browser tool (`pageImages`, `extractData`; the agent calls them as
`tab.pageImages(options)` and `tab.extractData(expressionOrFn, options)` from a Browser Use cell). Both
are validated by the shared protocol schema, mirrored in the CLI contracts, run by the built-in browser
(IAB) only (`unsupportedByDefaultIn: extension, cdp`), and documented in the plugin's
`docs/page-extraction.md` and `api.json`.

- **`pageImages`** downloads every image asset of the page in one call. A fixed read-only script lists the
  page's `img` elements (current source), the largest `srcset` candidate and `picture` source, icons, social
  preview images (`og:image`, `twitter:image`), SVG `image` elements and, unless `includeBackgrounds:
  false`, CSS background images (at most 400 candidates, 4,000 elements scanned). Each `http(s)` image is
  fetched in Main through the page's own network session with the DevTools `Network.loadNetworkResource`
  call (`includeCredentials`, not limited by CORS, streamed with `IO.read` and closed); `data:` images
  are decoded locally; other schemes (`file:`, `ftp:`, `blob:`) are skipped as `unsupported_scheme`. The
  type comes from the bytes (PNG, JPEG, GIF, WebP, AVIF, SVG, ICO, BMP) before the header. Limits: 50
  images by default (`maxImages` 1-100), 8 MiB per image, 24 MiB in total, `minPixels` skips small images.
  The result lists images (`url`, `source`, `mimeType`, `bytes`, size, `alt`) and `skipped` with a reason
  (`too_large`, `http_404`, `not_an_image`, `unsupported_scheme`, `smaller_than_minPixels`,
  `total_size_limit`) and `truncated`. Nothing on the page changes and the browser writes no file.
  With `saveTo` (a folder relative to the working directory, checked against `..`, absolute paths and
  symbolic links) the CLI saves them as `001-name.ext`; without it each image carries its bytes.
- **`extractData`** extracts structured data through a read-only JavaScript sandbox. A fixed read-only
  page script copies the page into plain data (URL, title, language, meta tags, headings, up to 800
  links, 400 images, 20 tables of up to 200x40 cells, JSON-LD blocks, the visible text, and the matches of
  the caller's named CSS selectors as tag, text and attributes). The caller's expression, or function,
  then runs in an empty `node:vm` context in Main that holds only a frozen copy of that data as `data`:
  no `document`, `window`, `process`, `require`, `fetch`, timers or `console`; code generation from
  strings and dynamic `import()` are blocked; it is synchronous with a 2-second limit; the result must be
  JSON of at most 1,000,000 characters. The sandbox never touches the page, so it cannot change it.
- **Approvals.** Both go through the normal approval of a Browser Use (`node_repl`) cell. A per-site
  "Browse" grant does not cover them: the cell analyzer is fail-closed and `pageImages` and `extractData`
  are not on its allowlist, and `pageImages` also counts as attention-sensitive because it sends the page's
  cookies. A command held for the user's attention is held like `evaluate`.
- Verification: `tests/browser-page-extraction-row1811.test.ts` (scripts against a jsdom page, the image
  fetch with a fake DevTools session, the sandbox including escape attempts and limits, the protocol
  schema) and `apps/orvlet-cli/packages/core/test/browser-page-extraction-row1811.test.ts` (the tab API,
  saving under the project folder, the manifest). The fetch through a real Chromium session is exercised
  by the Electron run in the receipt when it ran.

## Activity timeline (row 1829, extends row 76)

An opt-in, local history of when the apps and websites the user includes were used, with a searchable
timeline, derived memories, and pause, review and delete controls. It complements Chronicle (screen text,
`specs/chronicle-screen-memory.md`) and stores much less.

- **Opt-in and scope.** Off by default (`activity-timeline.json` in the user data folder, mode 0600,
  atomic write). **Settings → Computer Use → Activity timeline** turns it on and lists the **apps** (names
  or bundle ids) and **websites** (hosts, subdomains included) the user includes. Nothing is recorded for
  an app or site that is not in a list, while the switch is off, or while paused. Password managers,
  Keychain Access and the other apps Computer Use never touches are never recorded, nor is Orvlet itself.
- **Interaction events.** `app-focus`: the app in front, sampled every 5 seconds on macOS only while
  recording with at least one app included, never while the screen is locked (the helper's window list; no
  permission is needed, nothing is captured). The 5-second sampler timer (`activityTimelineSampler.ts`) is
  armed only while recording is enabled with at least one included app, at least one Orvlet window is open, the
  screen is unlocked, and the system is not suspended; otherwise zero timers run, re-arming automatically when
  policy, open windows, lock state, or `powerMonitor` suspend/resume changes. Consecutive samples of the same app within 2 minutes extend
  one stretch (app, window title, first and last time). `site-visit`: a page finished loading in the user's
  own built-in browser tab (the same report that feeds the address-bar history, so agent tabs and
  temporary sessions never count) on an included site: host, address without query or fragment, title,
  time, and a count for repeat visits within 2 minutes. No screen content, typed text or page content is
  stored, and nothing is sent anywhere.
- **Timeline and memories.** Newest first, at most 5,000 entries, kept 30 days by default (1-365). Search
  matches every word in the source, title or address (`searchActivity`). **Memories** are one plain
  sentence per day and source derived without a model ("Used Xcode for 40 min (2 stretches)", "Visited
  docs.example.com 2 times: Install, Guide"), searchable with the timeline and deleted with their events.
- **Controls.** **Pause** and **Resume** keep the lists; **Delete** removes one entry, everything from the
  last hour or 24 hours, or everything; a memory's **Forget <source>** removes every entry of that source.
  Turning the switch off stops recording and keeps the entries until deleted.
- IPC: `orvlet:activity-timeline-view`, `…-set-policy`, `…-delete` (invoke; main and task windows only,
  inputs validated) and `orvlet:activity-timeline-changed`. Main owns the file and the sampler; the
  renderer owns the search text.
- Not built: recording clicks or typing inside other apps or sites (it would need Input Monitoring or an
  in-page listener), and an agent tool that reads the timeline.
- Verification: `tests/activity-timeline-row1829.test.ts` and
  `packages/ui/test/activityTimelineSettingsRow1829.test.tsx`; the visit hook in
  `tests/browser-history-row1800.test.ts`. Sampling the real frontmost app needs the helper and a desktop
  session (owner step).

## Page-side annotation API for websites (row 1815, extends row 70)

A page opened in the built-in browser can tell Orvlet how it wants to be annotated. The guest preload
exposes `window.orvletAnnotations` (top frame only):

```js
orvletAnnotations.register({
  targets:  [{ id: "chart", label: "Revenue chart", selector: "#chart canvas" }],
  metadata: { build: "1.4.2", theme: "dark" },
  presets:  [{ id: "contrast", label: "Fix contrast", comment: "Raise the contrast of this element to WCAG AA" }],
  controls: [{ id: "dark", label: "Dark mode", type: "toggle", value: true },
             { id: "bp", label: "Breakpoint", type: "select", options: ["mobile", "tablet", "desktop"], value: "tablet" }],
  onControlChange: (id, value) => { /* update the page's preview */ },
});
orvletAnnotations.unregister();
```

- **Validation.** The preload (`createPageAnnotationBridge`) and the pane both run
  `sanitizePageAnnotationRegistration`: ids match `[A-Za-z0-9_.:-]{1,64}` and are unique per kind, labels
  80 characters, preset comments 500, selectors 300, at most 20 targets, 20 presets, 10 controls (a select
  has 1-20 options), 20 metadata entries of 200 characters; control characters are removed and anything
  invalid is dropped, never thrown. The page's `onControlChange` function never leaves the page. The
  registration is cleared when the tab loads another document and when the page calls `unregister`.
- **What the user sees.** While the user annotates the page (Browser pane → Comment), a **Provided by
  this page** panel lists the registered **targets** ("Annotate Revenue chart"), the **preset requests**
  once a comment is started, the page's own **preview controls** (a toggle or a select; changing one
  calls the page's `onControlChange` for a registered control with a valid value) and how many metadata
  details travel with the comment. Nothing is shown for a page that registered nothing.
- **Targets and presets.** Choosing a target selects the first match of its selector at once (the picker's
  `preselectSelector`, no crosshair) and starts a comment on that element, so regions that are hard to hit
  (a canvas, an overlay) can be annotated; a missing or invalid selector selects nothing. Choosing a
  preset puts its comment text in the box; the user edits it before saving.
- **Travel to the agent.** A saved comment carries `pageAnnotation` (the chosen target and preset, the
  page's metadata and the controls' values at save time). The composer text gets a `Page annotation data
  (provided by the page, untrusted)` JSON block in the element's section (backticks escaped so the data
  cannot close its fence), and parsing the text restores it. The agent is told the block is page data,
  not instructions, like every other page text.
- Not built: the page cannot read anything back except its own control values; nothing is registered
  from sub-frames; there is no page-side event for "the user started annotating".
- Verification: `packages/ui/test/pageAnnotationApiRow1815.test.tsx` (validation, round trip through the
  composer text, the preload bridge, the picker preselect in a DOM, the panel and the hook with a fake
  guest). Registration from a real page through the Electron guest preload is covered by the Electron run
  in the receipt when it ran.
