# Companion pet overlay

## Goal

An optional pet in the corner of the screen shows, across every Orvlet window, whether tasks are
running, need the user (an approval or a question), failed recently, or all is quiet; clicking it
opens the task it points at. Users choose a built-in pet or their own image. Reference: Codex's
companion pets. Local only: no network, no telemetry, no macOS permission.

## Behavior

- **Settings → General → Companion pet** (desktop, macOS): a switch (off by default) and, while on,
  **Pet**: Orb, Cat, Robot or Custom image… (PNG, JPEG or GIF up to 5 MB; stored as a PNG at most
  256 px at `{userData}/companion-pet/custom.png`, 0600; a GIF shows its first frame). Settings:
  `companionPetEnabled`, `companionPet`.
- **Overlay window** (Main, `companionPetOverlay.ts`): 240×330, frameless, transparent, always on top
  (floating level, on every Space and over full-screen apps), focusable for the quick-chat field and not in the Dock, window
  list, Mission Control or the main-window list. It opens at the bottom-right of the primary display's
  work area with `showInactive()` so opening it does not take focus; clicking the composer accepts
  keyboard input. The strip above the pet drags it (the position is not saved). It asks macOS to keep it
  out of captures (`setContentProtection(true)`, the window's sharing type "none"). That keeps it out
  of screenshots and legacy window captures, but not verified here: on macOS 15 and later,
  ScreenCaptureKit-based recorders and screen sharing may still capture it, so it is not a privacy
  guarantee; turn the pet off while sharing a screen if task titles are private. Page:
  `companion-pet.html` with the main preload; it reads state and reports clicks and quick-chat messages.
- **Moods:** each main window reports (at most every 500 ms, only on change, only while the pet is
  on) its number of running tasks, tasks needing the user (approval or question) and tasks that
  failed in the last 15 minutes, plus the task to open: the most recent one needing the user, else
  the most recent running one (`buildCompanionReport` over the Agents page data of that window).
  Main combines the latest report of each window (`combineCompanionReports`): **waiting** when any
  task needs the user, else **working** when any runs, else **error** when one failed recently, else
  **idle**. A closed window's report is dropped. The line under the pet says, for example,
  "Needs you: Fix login", "3 tasks running", "1 task failed recently" or "All quiet".
- **Click:** opens the pointed-at task in the window that reported it (the notification-click path),
  or shows Orvlet when there is none. The pet never answers approvals.
- **Quick chat bubble:** above the pet, the start of the newest assistant reply (the session
  summary's `lastAssistantPreview`, at most 120 characters, shown up to 200) of any task active in the
  last 30 minutes, with its task title. Each window reports its newest reply; Main shows the newest
  of all. Clicking the bubble opens that task in the window that reported it. A compact composer in
  the overlay sends a trimmed message to the task whose reply is displayed. Text is limited to 4,000
  characters; Enter sends and Shift+Enter inserts a newline. Main checks that the task is still the
  same displayed reply version (task ID and reply activity timestamp), then relays a normal task reply
  event to the reporting window. That window acquires the task's conversation lease, revalidates its
  live snapshot and sends through the regular `sendText` command path. Main does not send runtime
  commands or answer approvals. Main does not log the text or keep an overlay-specific copy; accepted
  messages follow the task's normal conversation history. If the displayed reply changes before send,
  the overlay refuses the message and asks the user to review the new reply. A rejected command or
  timeout opens the task and leaves the draft in the overlay so the user can continue there.
- Reduced motion: the working/waiting bounce uses `motion-safe`, so it stops when macOS reduces
  motion.

## IPC

`orvlet:companion-pet-report` (main windows only, validated with `companionReportSchema`),
`orvlet:companion-pet-get-state` and `orvlet:companion-pet-activate` (the overlay only),
`orvlet:companion-pet-state` (Main → overlay), `orvlet:companion-pet-send-message` (validated invoke
from the overlay only), `orvlet:companion-pet-choose-custom` (dialog in Main).

## Verification

- `tests/companion-pet.test.ts`: report building (needs-you before running, failed window, focus
  choice, title limit), combining (mood order, closed windows, the reporting window kept), labels,
  the controller with a fake window factory (opens only when on, bounds, pushes state, invalid reports
  ignored, click opens the focus task or shows Orvlet, custom image fallback, dispose), and the
  overlay markup for each pet and mood (server-rendered), and the reply bubble (newest recent reply
  across windows, old replies hidden, opened on click).
- `tests/companion-pet-quick-chat.test.ts`: request validation and size limit, Main's current-task and
  30-minute freshness checks, and the rendered composer submitting the visible task ID and clearing
  its draft only after the task window reports acceptance.
- Owner check: turn the pet on in a real app, start a task, watch it switch to working and waiting.
  With a recent reply visible, send a follow-up in the overlay; verify it appears in that task through
  its normal Local Host conversation path. A rejected/stale reply must open the task without resolving
  a pending approval or structured question.
