# Design canvas (prototypes and slides)

## Goal

A task has a **Design canvas**: one board that shows the task's HTML prototypes at device sizes and
its slide decks as 16:9 slides, next to each other, where the user starts a new prototype or deck
and presents slides. The agent builds and changes them with its ordinary file tools; the canvas
shows every change live. The canvas can be opened in its own window. The idea follows Claude's
design surface; no code was copied. Everything is local: nothing is uploaded or fetched.

## What is on the board

- **Prototypes**: the task's HTML artifacts (`specs/artifacts.md`, kind `html`). Each is a frame
  rendered by the artifact sandbox exactly like the artifact pane (a `<webview>` in the
  `persist:orvlet-artifacts` partition on the `orvlet-artifact://` origin of its version, with the
  artifact policy: no network, no Orvlet bridge). The frame has a device preset — **Desktop**
  1280×800, **Tablet** 834×1112, **Phone** 390×844 — rendered at that size and scaled to the board
  zoom (25–100 %): the frame has the scaled size and the guest page is zoomed by the same factor
  (`webview.setZoomFactor`), so the page lays out at the device's width and height. A guest's zoom
  factor is absolute while the frame is measured in the window's zoomed interface pixels, so the
  factor is the board zoom times the window's interface zoom (`designGuestZoomFactor`, the
  interface zoom read through `IPlatformService.getDesktopZoomLevel`), applied when the guest is
  ready and again whenever the board zoom or the interface zoom changes (Electron also carries a
  window zoom change into its guests). The device width therefore holds at any interface zoom.
- **Slide decks**: Markdown artifacts whose file name ends in `.slides.md`. The deck is split into
  slides on lines that are exactly `---` outside fenced code blocks (`splitSlideDeck`,
  `@orvlet/shared/design-canvas`); leading front matter is not supported and stays in slide 1. Each
  slide is a 16:9 frame (1280×720 scaled) rendered with the conversation's sanitized Markdown
  renderer (`MarkdownPreviewContent`: no scripts, remote images click-to-load). The renderer sets
  its own interface text sizes, so a slide lays its Markdown out on a 640×360 page that is scaled
  ×2 onto the 1280×720 slide (`DESIGN_SLIDE_PAGE`, `DESIGN_SLIDE_CONTENT_SCALE`): body text reads
  at about 28 px of the slide and headings scale with it, on the board and when presenting.
- **Present** shows the deck full screen inside the window, the slide scaled to the largest 16:9
  area that fits the window above its controls (`presentationSlideScale`, recomputed when the
  window is resized). Right, Down, Space and Page Down go forward, Left, Up and Page Up back, Home
  and End jump to the first and last slide, and Escape ends; keys held with Command, Control or
  Option are left to the app. A click in the presentation goes forward (not on a link or button).
  On-screen **Previous**, **Next** and **End** buttons do the same, and a counter shows "3 / 8".
  The presentation is a modal dialog: it takes keyboard focus when it opens, Tab and Shift+Tab
  cycle through its own controls while focus is inside it, and it returns focus to the element
  that had it (the **Present** button) when it ends. When the focused **Previous** or **Next**
  becomes disabled (first or last slide), focus moves to the presentation itself, also when the
  browser already dropped that control's focus to the body during the same update (Chromium in the
  built app does; a native `focusout` listener notes it, since React ignores events during its
  commit); when nothing has
  focus (the browser moved it to the body), Tab and Shift+Tab bring it back to the first or last
  control, so they never reach the controls hidden behind the presentation. It never pulls focus
  back from another element that has it (another dialog), so it cannot fight that dialog's focus
  trap. Space and Enter on a focused presentation button press that button (Space does not also
  change the slide); elsewhere in the presentation Space goes forward.
- Key order while presenting: the window's app shortcuts (`useAppKeyboard`,
  `specs/keyboard-navigation.md`) listen in the window's capture phase from startup, so they see a
  key before the presentation does. A key one of them handled (`defaultPrevented`) is left to it,
  as the permission panel leaves its digits: one press never does two things. In particular
  Shift+Escape, whose default binding is **Mark All Tasks as Read** (`clearAllUnread`), runs that
  command and does not also end the presentation (dialogs close on a plain Escape). Every other key
  the presentation uses it handles in the window's capture phase and stops there, so it never
  reaches the composer or the task view; Escape that ends a presentation never stops the task's
  running turn.
- The presentation opens in the window that shows the canvas. When the canvas tab is popped out of
  the side pane (`specs/side-pane-popout-v153-row-1390.md`), the pop-out moves the canvas into its
  own window's document; Present renders into that document's body and listens to that window's
  keys and size (`DesignPresentation` `hostDocument`, the canvas root's `ownerDocument` when
  Present is pressed). It does not depend on the pop-out's overlay portal container. Closing that
  window (`pagehide`) ends the presentation.
- Other artifacts (SVG, Mermaid, images, ordinary Markdown) are listed under the board as chips that
  open the artifact pane.
- The board follows the artifact store: it lists `IArtifactService.listArtifacts({ taskId })` when
  shown and every 5 s while the canvas is visible and the window is not hidden, and each frame
  checks its file every 3 s and captures a new version when it changes (the artifact pane's own
  capture and live reload, `useFileArtifact`, at a slower interval because a board shows many
  files). A file removed from disk shows "The file is no longer available." in its frame.
- **Live artifacts are not run on the board.** A prototype whose HTML declares live capabilities
  (`specs/live-artifacts.md`) is mounted as an ordinary artifact without the live bridge, and its
  caption says "Declares live capabilities; open it in the artifact pane to use them." The artifact
  pane is the only place where a live artifact's capabilities are enabled and used.

## Slide deck tools (row 1855)

Each deck on the board (`DesignSlideDeck.tsx`) has, besides **Present**:

- a **thumbnail list** (left): one entry per slide with a small rendering, its number, title and the
  number of open comments. Click or Up/Down/Left/Right/Home/End choose a slide, Enter or a double
  click presents from it; the chosen slide is marked (`aria-current`).
- the **canvas overview**: every slide at once at the board zoom, the chosen one outlined, each with
  its number, title and comments (the existing board layout).
- **Present** from the first slide and **Present from slide N**. While presenting, the right arrow,
  down arrow, Page Down and Space advance, the left and up arrows and Page Up go back, Home and End
  jump, Escape ends, and the slide number and title are shown ("3 / 8", the title) and announced to
  screen readers on every change through a polite live region: "Slide 3 of 8: Costs & risks"
  (`slideAnnouncement`). A slide's title is its first heading, else its first line of text, else "Slide N"
  (`slideTitle`, `designDeckModel.ts`).
- **Comment** on a slide: the task's review comments (`specs/review-feedback.md`) with an `artifact`
  anchor on the deck file whose quote starts "Slide N: <title>" followed by the first 300 characters of
  the slide, and the shown version hash. They appear under their slide (resolved ones struck through),
  in the thumbnail's count and in the task's Comments pane, and **Send** delivers them to the agent
  like other review comments; a comment is matched to its slide by its number and the deck path.

## Design systems

The **Design system** row imports design-system packages, versions their licensed resources and
applies a version to the board's prototypes (`specs/design-systems.md`).

## Movie projects

The **Movie** row (collapsed by default) authors long movies from bounded shots with references,
captions, soundtrack and a reproducible export (`specs/movie-projects.md`). It is hidden in task
windows, whose read-only lease refuses the movie calls.

## Starting a prototype or a deck

- **New prototype** and **New slide deck** create a starter file in the task's project through the
  artifact service of the host that owns the workspace:
  `IArtifactService.createDesignDocument({ taskId, workspacePath, kind: "prototype" | "slides" })`.
  The Host writes `<workspacePath>/design/prototype-<n>.html` or `<workspacePath>/design/deck-<n>.slides.md`
  (the lowest free `n` from 1, exclusive create, never overwriting), creating `design/` when needed,
  then captures the file as an artifact of the task and returns it. `workspacePath` must be an
  absolute existing folder **and the task's own workspace**: the Host looks the task up in its task
  index (`workspaceIdentity?.trim() || workspacePath` of that workspace) and refuses with "This task
  does not belong to that project." when it is not listed there; the new file's real path must stay inside it (a `design` entry that is a
  link leaving the project is refused). The starter texts are fixed (`DESIGN_PROTOTYPE_TEMPLATE`, a
  small responsive page without scripts or remote resources; `DESIGN_SLIDES_TEMPLATE`, three
  slides) and contain no user data.
- A notice then names the file and suggests the request to make ("Design the prototype in
  design/prototype-1.html: …" or "Write the slides in design/deck-1.slides.md: …"), so the user
  describes what they want and the agent edits that file. Nothing is sent to a model without the
  user writing and sending a message.
- A remote workspace uses its own host's artifact service; its files are created there.
- A task window holds a read-only lease of its owner's Host (`specs/desktop-windows.md`), which
  refuses `createDesignDocument`. Its canvas therefore shows no **New prototype**, **New slide
  deck** or **New editable scene** buttons; the toolbar says "Read-only window: start prototypes
  and slide decks in the main window." Everything else on the board (device, zoom, frames,
  Present) works in the task window.

## Drafts (row 2595)

Documented default, changeable later: a design the user starts from **New prototype** or **New slide deck** is a
**draft**, kept outside the project's git tree, and reaches the repository only when the user saves it.
Read, edit and save validate the task against the trimmed workspace identity, falling back to the
workspace path for a blank identity. A remote identity cannot borrow a local task at the same path.

- `createDesignDocument` takes `location?: "project" | "draft"` (default `"project"`, so every older caller and the
  import, output and scene buttons behave as before). The two **New** buttons send `"draft"`.
- A draft is written exclusively (lowest free `n`, never overwriting) to
  `<Orvlet data root>/design-drafts/<task key>/prototype-<n>.html` or `deck-<n>.slides.md`, where the task key is a hash
  of the task id, then captured as an artifact of the task like any other design. The task must still belong to the
  workspace (same check as a project document). The agent edits the draft file by its absolute path through its ordinary
  file tools, so the usual tool approvals apply; the notice names that path.
- Direct editing of an HTML draft goes through the task's artifact service. The host derives the draft folder
  from the task id and checks the workspace identity, captured prototype path, regular file and single link on
  each read and write. Writes require the digest from the read. A draft cannot select its own root, change
  another task's files, or create missing files through an edit. Editing alone leaves the project unchanged.
  Draft creation and Save to project also reject linked draft folders, and Save refuses linked source files.
- `IArtifactService.saveDesignDraft({ taskId, workspacePath, workspaceIdentity?, path })` copies a draft into
  `<workspacePath>/design/` under its own file name, or the next free `-<n>` name when it exists (exclusive create, never
  overwriting), captures the copy and returns it with its path. The path must be a file inside this task's draft folder.
  **Nothing is deleted**: the draft stays and later edits to it can be saved again as a new copy.
- `isDesignDraftPath(path)` (`@orvlet/shared/design-canvas`) recognises a draft by its `design-drafts` folder. The board
  lists drafts in a **Drafts** row with a **Save to project** button per draft and shows the saved path in a notice.
- Task windows hold a read-only lease and show neither New buttons nor Save to project.
- Verified by `packages/services/test/designDrafts.row2595.test.ts` and the real-app run
  `tests/fixtures/design-drafts-real-app.row2595.mjs`.

## Opening

- `/design` in the composer (a desktop app command, like `/codesearch`; it also works in a task
  carried out by an external agent, since it never reaches an agent) opens the canvas as a side-pane tab of the task (`type: "artifact"`,
  target `{ kind: "design-canvas", title: "Design canvas" }`; one tab per task).
- The side pane's **+** menu and its empty "Open a tab" launcher have **Design canvas**
  (`data-side-pane-add-item="design-canvas"`, `data-side-pane-open-tab-item="design-canvas"`) on
  desktop while a task is open. It opens the same tab as `/design` through the window's
  `ArtifactOpener` (`useOpenDesignCanvas`), and only when the opener's workspace key
  (`workspaceIdentity?.trim() || workspacePath`), path and remote session id are exactly the side
  pane's; otherwise the + menu item is not shown. The side pane's Tools landing always lists the
  **Design canvas** card, disabled with a reason when it cannot open ("Open a task to use the design
  canvas" in a draft without a task; "The design canvas needs the desktop app and this window's own
  task" otherwise), matching the Session info card.
- The command palette has **Open design canvas** while a task is open on desktop; it opens the same
  tab through the window's artifact opener.
- The `/design` suggestion describes the canvas as prototypes, slide decks, motion, movies and
  audio of the task.
- **Open in a window** (canvas toolbar; local tasks on desktop) opens the task in a task window
  (`specs/desktop-windows.md`) with `view: "design"`: `orvlet:open-task-window` accepts an optional
  `view: "design"`, Main passes it to the window as `initialView=design`, and the task window opens
  the canvas tab in its side pane once its task is open. The window restores after a relaunch with
  the same view (the descriptor keeps `view`). When a window for the task already exists, Main
  sends a typed view request and waits for the renderer to confirm that it opened the canvas before
  showing or focusing the window. Requests are queued until the renderer reports `RendererReady`,
  including after reload. Main updates the saved window descriptor. The renderer opens the canvas
  tab only when the request's task id, workspace path, workspace identity and remote session id
  exactly match its active task and workspace. The renderer owns the tab state; Main owns only the
  native window's initial view.
  Opening the canvas again focuses its existing tab. This request changes no task/session state and
  is available only for a local task window; remote workspaces keep using their owner Host's canvas
  side pane. Main refuses any task-window request whose workspace identity differs from its path or
  that carries a remote session id. Before creating or reusing a window, Main also requires the
  workspace path in the requesting owner's local workspace snapshot and a read-only lookup
  confirming that the exact task belongs to that local workspace. Paths alone never qualify a
  remote workspace for a local task window.

  Event order for an existing task window: the main window asks Main to open `view: "design"`; Main
  matches the owner, task id, workspace path, workspace identity and remote session id, records the
  view, and either sends or queues a strict `TaskWindowViewRequest`. Preload validates the payload,
  then the task renderer routes it through `ArtifactOpener` after checking the active task and the
  complete workspace identity. The renderer acknowledges the same request after opening the canvas
  tab; Main focuses the window only after validating that acknowledgement against the pending request
  from that renderer. A request or acknowledgement for another task or workspace is ignored. An
  asynchronous local-task lookup is admitted only while the original owner window, Host and local
  workspace membership remain current.

## Security

- Prototypes run only in the artifact sandbox (separate partition, per-task origin, CSP without
  network, no Orvlet IPC); the canvas adds no bridge and no permission.
- Slides render through the sanitized Markdown renderer in the Orvlet interface; raw HTML in a
  deck is not executed.
- Creating a starter file is a user action in the canvas; the agent has no new tool.

## Selected design implementation request (row 1442, HTML increment)

The interactive canvas offers **Choose for implementation** on each loaded HTML prototype. The
choice names the exact saved version currently displayed and its device frame (Desktop, Tablet or
Phone). A saved Markdown artifact chosen as **Decision document** is required. The owning Host
prepares the choice through `IArtifactService.prepareDesignImplementation`; it verifies task
membership using the complete workspace identity and rechecks both saved versions against the
current files. Each entry contributes at most 100,000 characters of context, and manifests retain the
existing 32-asset/20 MiB limit. Oversized context is refused without changing files. A changed or removed prototype or decision document must be selected again.
Historical versions are not admitted by this first increment; restoring one through the existing
artifact pane makes it the current version before selection. React/TSX compilation remains later work.

The choice is one removable context attachment in the task's ordinary composer. Choosing sends no
input and changes no production file or tool authorization. The composer owns the pending choice;
the artifact store remains the sole version owner. The attachment names the file, full version,
device frame and decision document. Explicit Send submits the user's request and the choice through
the existing command transport and runtime input route. The accepted user message persists the
exact selection and decision text alongside the user's request, using normal transcript persistence.
An unsent choice is transient, like existing visual context attachments, and disappears on task,
workspace owner or remote-session replacement. Removing it sends an ordinary request without design
context. A late preparation reply cannot attach to a replacement task or owner.

`sendDesignImplementation` is a narrow command using the existing `sendText` native handler and Core
admission path. Its required, runtime-validated selection prevents older Hosts from silently dropping
the guard. There is no second queue or admission owner. After CommandInbox has acquired its existing
key then session gate, the gateway verifies the selection before writing the existing canonical
input ledger; it uses the same immutable prompt as execution and the same accepted-input projection
recovery. The native handler then verifies the exact session and canonical workspace identity,
bounded prototype/decision manifests, frame preset and current contained file hashes before resolving
attachments, clearing a held queue, preempting a turn or calling Core. The selection is also rechecked
after asynchronous readiness, immediately before Core input admission. An accepted snapshot is
immutable after that boundary. A removed frame, changed
version, missing decision, symlink escape or different task/workspace returns a structured refusal
(`guard.designSelectionStale` or `guard.designSelectionOwner`); the draft and the chosen design stay
available. The composer's error banner shows that refusal's own message, which tells the user to
choose the design again. This takes priority over the generic delivery warning. Renderer-side
refusals before dispatch (task switch, remote owner or connection change, external-agent tasks,
replay to another connection) carry the same `guard.designSelectionOwner` code and message. Desktop and remote requests use the same owner validation; the renderer
also requires the exact resolved remote session before every dispatch, including an explicit
transport-unknown replay. A stale replay is refused before consuming its recovery entry; it cannot
transfer the old selection to a new connection. A queued accepted request retains
its immutable selection and decisions in the ordinary canonical input text, rather than rereading
mutable files when the model eventually consumes it. Edits after that admission do not rewrite it.

The prototype and decision files are untrusted context. Existing plan, model and tool approval rules
continue to apply. Main still only mounts sandbox bytes; it owns no selection or task state. The
canvas adds no live bridge, network access or permission.

Acceptance requires the actual mounted canvas with two alternatives, one chosen saved version and
device frame, a decision document, and explicit submission through the ordinary composer/runtime.
Changed prototype/decision versions, removed files, task switches and different remote owners must
refuse before Core/model/tool admission; removal must clear the reference. Exploration must not edit
production files or grant tool consent. Source and headless tests alone do not qualify Electron or
real-model acceptance, and the later compiler is outside this increment.

## Verification

- `packages/services/test/designDocuments.test.ts`: starter files created under `design/` with the
  next free number, never overwritten, captured as artifacts of the task; relative, missing and
  linked-outside paths refused; a folder that is not the task's workspace refused.
- `packages/ui/test/designCanvas.test.ts`: slide splitting (code fences, `---` inside text, CRLF,
  empty deck), presets, zoom, next free file name, the board model (prototypes, decks, other
  artifacts), presenting keys, `/design`, one canvas tab per task, the `view` field of the task
  window request and restore descriptor, the initial view read from the window URL, and that a
  prototype is never mounted with the live bridge.
- `packages/ui/test/designCanvasRow760.test.tsx` (mounted canvas over the real artifact store and
  starter-file owner): New prototype and New slide deck write the starter files and show them; the
  prototype frame's content box (its border sits outside) has each device preset's scaled size in the artifact partition and gives its
  guest the board zoom times the interface zoom, again after an interface zoom change; slides lay
  out on the 640×360 page scaled ×2; Present takes focus, follows the keys and buttons, cycles Tab
  through its own controls, leaves Command shortcuts to the app, stops its keys before the rest of
  the window (the task view's real Escape-to-stop predicate never fires) and returns focus to
  Present. With the real `useAppKeyboard` mounted first, Shift+Escape runs Mark All Tasks as Read
  once and leaves the presentation open. Space on a focused Previous, Next or End is not canceled
  and, with Chromium's activation rule modelled (JSDOM has none), presses that button once; focus
  moves to the presentation when its focused button becomes disabled, and Tab and Shift+Tab from
  an unfocused body come back to its first and last control. Open in a window sends
  `view: "design"`. A canvas moved into a pop-out child document (as the pop-out moves its host)
  presents there, not in the source window: focus, size and keys belong to that window, and its
  `pagehide` ends the presentation. In a task-window renderer behind the real read-only lease, the
  owner-saved frames render and present, the starter buttons are absent and the lease refuses
  `createDesignDocument`.
- `packages/ui/test/designCanvasSidePaneEntryRow760.test.tsx` (the real `AnimatedSidePanePanel`
  mounted under an `ArtifactOpenerProvider`): the empty pane's "Open a tab" launcher and the +
  menu (opened with the keyboard) offer **Design canvas** and open the task's canvas tab through
  the opener, including for a remote pane through the opener of the same remote session; neither
  is offered for a local pane under a remote opener at the same path, a remote pane under a local
  opener, another remote session, another path, or without a task.
- Real app (isolated profile, `node --import tsx tests/fixtures/editor-design-rows-real-app.mjs
  760` against the built desktop app): `/design` and the **+** menu, New prototype at the three
  device widths (the guest page's layout width read in Main), then View > Zoom In: the window's
  zoom factor read in Main is 1.1, the Phone guest's zoom factor is the board zoom times 1.1 (0.44)
  and it still lays out 390 wide; Actual Size restores 1.0 and 0.4. New slide deck as 16:9 slides.
  Present while a turn runs: the slide is the size `presentationSlideScale` gives for the window
  (±2 px) and wholly inside it, Shift+Escape leaves it open, Space on the focused Previous goes back
  and focus stays in the presentation, Escape ends it, focus returns to Present and the turn keeps
  running. Open in a window (read-only task window with the saved frames, Present there) and
  reuse of that window.
- `tests/task-window-admission-v153-row760.test.ts`: Main's admission refuses a remote identity or
  remote session before any lookup, and an `available` lookup result that arrives after the owner
  or its workspace membership became stale.
- Real app, in-flight admission (`node --import tsx tests/fixtures/editor-design-rows-real-app.mjs
  760-inflight`): the fixture holds the Local Host lookup in flight by pausing the owner window's
  own Host process (SIGSTOP/SIGCONT on a child of the app it started; Orvlet has no test hook for
  this) and resumes it inside Main's 5 s lookup timeout. Control: with nothing changed, the paused
  request opens no window until the Host answers and is then admitted. Refused while the lookup is
  pending: the owner window drops the workspace from its snapshot (the same request is admitted
  again once the workspace is listed), the owner's Local Host exits (after a reload Main starts a
  new Host for the window and the same request is admitted through it; a reload alone reattaches to
  the running Host and changes no owner), and the owner window closes.

## Read-only task-window projection (row 760)

A separate task window is a read-only lease of its owner's Local Host. Its artifact frames select an already captured summary by exact task and file path through `listArtifacts`, then read that saved version through the same owning service. They do not call `captureVersion`, `setThumbnail`, or any other artifact mutation. The read-only lease and Main's task/window admission remain unchanged.

While the canvas is visible, the viewer polls the saved artifact metadata and follows its latest captured version. Editing an underlying file alone does not authorize a viewer to capture it: the owning interactive view or agent must capture the new version first. An uncaptured file reports that no saved version is available. Disposing or changing the task/file/service scope invalidates pending projection work and clears polling; late replies cannot mount or update the replacement scope. Starter creation remains an interactive owner action; the read-only Host lease continues to refuse it in a task window.

Acceptance must cover a real saved prototype and slide deck in a new and existing task window, live owner-captured updates, presentation controls and exact owner/task admission. Mounted source tests alone do not establish Electron webview, separate native window, restart or approval acceptance.

A selected summary, hash, version content and mounted projection belong to one complete hook load scope: the exact owning services, platform artifact port, task, workspace identity/path, remote session and target file. On replacement, the render immediately exposes an empty projection until that scope selects its own summary, before passive effect cleanup/reset runs. Version reads must never combine a replacement task/service with an earlier scope's artifact ID or hash, even for the same canonical file path or the same task/path reached through a new service/remote session. Late replies stay bound to their original scope and cannot populate the current projection. This is projection/RPC correctness; the owning Host continues to enforce artifact access and the read-only lease is unchanged.

## Editable scenes

New editable scene creates a task-owned `scene-n.scene.svg` starter through the same exclusive file/capture owner. See `editable-scenes.md` for the bounded object contract, editor and guarded Excalidraw export. Existing selected-version implementation dispatch and decision admission are unchanged.
