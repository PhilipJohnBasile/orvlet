# Computer use while the Mac is locked (decision: not supported)

Status: decided 2026-09-29. Operating apps while locked is not implemented and stays unsupported.
Lock refusal (revised row 899) is implemented: see "Lock refusal" below. The earlier
work-in-progress simulation (an in-memory "virtual input" log with a "privacy veil" flag) was
removed; it never captured or controlled anything.

## Lock refusal (row 899, revised)

The computer-use controller takes an injectable screen-lock state
(`ComputerUseControllerOptions.initialScreenLocked` / `isScreenLocked`, updated at runtime through
`ComputerUseController.setScreenLocked`). Production wiring in `computerUseMain.ts` subscribes to
Electron `powerMonitor` `lock-screen`/`unlock-screen`, the pattern already used by `voiceMain.ts`
and `chronicleMain.watchScreenLock`; tests inject the state so nobody locks a real login session.

While locked, `execute` refuses every computer-use action with error code `screen_locked` before
any helper request is dispatched (a `cancelRequest` still cancels). Locking during an action
terminates the agent helper, clears the active target and indicator, and stops the live preview.
Unlocking never resumes a cancelled action and restarts nothing: only a fresh request starts new
work. There is no secure-lock bypass and no attempt to operate apps while locked.

## Question

Can Orvlet's Computer Use (`specs/computer-use.md`) keep operating apps while the Mac's screen is
locked, behind a privacy veil, the way one comparator describes?

## Findings (source and implementation review, 2026-09-30)

- **Production route.** `packages/desktop/src/main/index.ts` creates the Main-owned controller;
  `packages/desktop/src/main/computerUse/computerUseController.ts` applies the app safety policy;
  `packages/desktop/native/computer-use/main.swift` resolves target apps, captures their windows,
  and sends input. Computer Use has no alternate locked-session route.
- **Input.** The current helper activates and raises the requested app, checks that it is the
  frontmost app, then posts mouse and keyboard events with `CGEvent.post(tap: .cghidEventTap)`.
  Apple documents `.cghidEventTap` as the point where HID events enter the WindowServer, and also
  exposes the public `CGEvent.postToPid(_:)` API for posting to a process. Accessibility exposes
  `AXUIElementPerformAction` for actions supported by a particular accessibility object. Therefore
  the earlier statement that no public process-directed input API exists was too broad. Apple's
  API documentation does not say whether process-directed events or accessibility actions reach
  ordinary apps while the secure lock session owns the console.
- **Capture.** The helper calls `SCShareableContent.excludingDesktopWindows(true,
  onScreenWindowsOnly: false)`, selects a window owned by the target app, and captures that window
  with `SCScreenshotManager`. Apple documents ScreenCaptureKit as a way to select displays, apps,
  and windows; its `SCWindow` API exposes an `onScreen` property. Those references do not promise
  that an ordinary app's window remains enumerable or capturable during a locked session. The
  former statement that capture necessarily becomes blank or pauses while locked has not been
  established from Apple's public documentation or an isolated runtime test.
- **Actual locked-state behavior remains unverified.** The current input path's frontmost check
  should reject input once the target app is no longer frontmost, but it has no explicit lock-state
  check. We must not claim either that all capture is withheld or that public process-targeted input
  bypasses the lock screen without a controlled macOS test.
- **Alternative environments.** Apple's Virtualization framework can run a separate macOS guest on
  Apple silicon with the virtualization entitlement and a macOS restore image; Apple's documented
  latest-image installation path downloads that image from Apple. That would operate apps inside a
  guest, not the host Mac's existing app windows, so it does not satisfy this row.
  It also introduces a guest OS install, disk and memory use, and Apple's software-license terms.
  The current Tahoe license describes up to two additional virtual macOS instances for listed
  purposes (including development, testing, macOS Server, or personal non-commercial use) and
  restricts service-bureau and similar use; the applicable license may differ. Apple says some
  services may require an Apple Account, so an account requirement for a basic guest install is
  not established here. A black overlay over the host's unlocked session is not equivalent to the
  macOS lock screen and would weaken the existing security boundary.

## Decision

Keep parity row 899 **Out of scope** for the host's locked session. The reason is narrower than the
original spike: Apple documents process-directed input and window capture APIs, but no public API
contract found here guarantees those operations against the secure lock session, and Orvlet's
standalone-desktop policy does not permit weakening that boundary. Do not promote a simulated veil,
a background screenshot, or a separate guest VM as satisfying the original host-window contract.

Revisit only with evidence from an isolated macOS test setup that exercises both input and capture
while locked and unlocked, plus a security review that preserves explicit tool approvals and does
not expose a new unlock or lock-screen bypass. Keep the existing frontmost-app check and the explicit
`com.apple.loginwindow` deny rule. Relevant primary references:

- [CGEvent](https://developer.apple.com/documentation/coregraphics/cgevent) and
  [kCGHIDEventTap](https://developer.apple.com/documentation/coregraphics/cgeventtaplocation/cghideventtap)
- [AXUIElementPerformAction](https://developer.apple.com/documentation/applicationservices/1462091-axuielementperformaction)
- [ScreenCaptureKit](https://developer.apple.com/documentation/screencapturekit),
  [SCWindow](https://developer.apple.com/documentation/screencapturekit/scwindow), and
  [Capturing screen content in macOS](https://developer.apple.com/documentation/screencapturekit/capturing-screen-content-in-macos)
- [Virtualize macOS on a Mac](https://developer.apple.com/documentation/virtualization/virtualize-macos-on-a-mac)
  [Adding the Virtualization Entitlement](https://developer.apple.com/documentation/virtualization/adding-the-virtualization-entitlement-to-your-project), and
  [Apple's macOS Tahoe Software License Agreement](https://www.apple.com/legal/sla/docs/macOSTahoe.pdf)
