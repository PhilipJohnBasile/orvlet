# Browser picture-in-picture

## Scope

The built-in agent browser can be opened in one small, local, always-on-top picture-in-picture window. The floating window shows the live pixels of the exact attached browser guest. It is a read-only preview: page controls and page interaction remain in the owning task's browser pane. Clicking the floating window, or pressing Return or Space while it has focus, brings the owning task forward.

This behavior is for the local Electron browser guest only. It does not create or connect to a vendor-hosted browser. The user's Chrome and an independent remote-control viewer are separate capabilities.

## Ownership and request boundary

- The Local Host remains the owner of its workspace, task and remote-session state. Main owns the native floating window and the temporary frame pump only.
- The request comes from the selected browser pane. Main derives the source BrowserWindow from the invoking renderer and verifies the tab's current owner using the browser guest manager. A renderer-supplied window ID is never trusted.
- Browser identity is scoped by the owning window, `workspaceKey`, optional `remoteSessionId`, `sessionId`, tab ID and the attached guest generation. A filesystem path alone is not remote identity. Main rejects stale, closed or cross-window requests.
- The frame pump obtains images from the already attached guest. It never opens the current URL in a second webview, reads page DOM, or attaches a new control surface.

## Lifecycle

1. The selected task browser offers an explicit picture-in-picture toggle.
2. An accepted request opens or closes the single floating view for that exact browser tab. Opening a different tab replaces the previous view.
3. The view is movable, resizable, always on top, visible across workspaces where the platform supports it, absent from the taskbar, and read-only. It cannot be minimized, maximized or made full screen; Main also turns maximize off after creating the window, because macOS ignores that creation option for a resizable window. It opens without taking focus.
4. The view is a standalone window, not a child of the owner window. A child window is hidden while its parent is minimized, so the preview would vanish exactly when the user is working elsewhere and could not be used to return to the task. The owner relationship is kept by Main's recorded source, and closing the owner window still closes the view (step 7).
5. Main captures bounded, non-overlapping, downscaled frames from the current attached guest. Frame delivery is local to the PiP window and bounded to a low preview rate. Frames and browser metadata are not persisted or logged.
6. A click on the floating view restores (un-minimizes) and focuses the owner window, then asks its Local Host renderer to select the recorded task through the existing task-navigation route. The first click counts even while Orvlet is not the active app. Window focus alone does not navigate: macOS hands key focus to the view when the owner window is minimized or hidden, and that must not undo the user's minimize or hide. While the view has keyboard focus, Return or Space (without Command, Control or Option, and not a held-down repeat) does the same as a click, so the task can be reached without a pointer. The click or key does not invoke browser commands or change tool approvals.
7. Closing the PiP, closing its owner window, closing/rebinding the browser tab, or detecting a changed owner stops frame capture and releases the temporary residency hold. An asynchronous frame from a replaced or closed generation is discarded. A main window that is only hidden by its close button (on macOS the last visible main window keeps its Local Host running, specs/desktop-windows.md) is not closed: its task and browser stay current, the view stays, and clicking the view shows that window again.
8. The view is not a main window (specs/desktop-windows.md). It has no renderer API and shows no task UI, but it can hold key focus while every main window is minimized or hidden. Main therefore looks past it: it is left out of the main window list (for example when Orvlet decides whether a main window exists, or which window receives a deep link, an opened file or a Dock-menu New Task); application-menu commands and shortcuts given while it has focus go to the main command window, as if no window had focus, except Close (Command-W), which closes the view itself; and it does not count as Orvlet being in front when task notifications, their sounds and the Dock bounce are decided.

## Failure behavior

- Invalid payloads, a non-selected/non-agent tab, a missing guest, or scope/generation mismatch do not open a view.
- A transient capture failure may retry on the next bounded frame tick; it must not publish a previous tab's pixels after a tab switch, close, or generation change.
- If the tab owner or guest is no longer current, the view closes and releases its residency hold. No stale image remains visible as though it were live.
- If native capture or window creation is unavailable, the toggle returns a clear failure and the normal browser remains usable.
- Shutdown disposes the PiP window and timer before the browser guest manager is torn down.

## Acceptance

Verify the reachable task browser action opens the floating window, the image changes from the same live guest, clicking the window, or Return or Space while it has focus, selects the owning task (also after the owner window was minimized, which must not hide the view, and while focus alone leaves a minimized or hidden owner as it is), menu commands given while the view has focus reach the main window, and closing the view releases capture/residency activity. Verify stale window/session/tab/guest generations are rejected and an old pending frame cannot update a newer PiP. Source tests do not establish real Electron compositing or cross-space always-on-top behavior; report those desktop acceptance limits separately.

The opt-in real-app acceptance is `tests/fixtures/browser-picture-in-picture-real-app.row950.mjs`: the source desktop app on a disposable profile, a scripted loopback model whose agent opens the tabs, and pages on 127.0.0.1 only. The live page encodes its own tick counter in its pixels, so each preview frame is decoded to the exact tick it shows: frames must advance, never go back, keep one size, and trail the guest's own counter, including while the owning task is not shown, while another tab of the task is shown and while the owner window is minimized or hidden. Main's lease set is read in place to show the hold exists only while a preview is open. Its keyboard and menu phase (`browser-picture-in-picture-real-app.row950-keys.mjs`) runs with the owner window minimized and the preview holding key focus: keys reach the preview through `webContents.sendInputEvent`, which raises the same `before-input-event` as a window-server key (DevTools-injected keys do not raise it, so they cannot qualify this path), and a passive Main observer must see every key; application-menu items are clicked with Main's focused window, as AppKit does.

## Hidden guest capture preparation

Main prepares the exact bound guest through the existing screenshot surface coordinator before each PiP native capture. Preparation runs inside the existing per-tab viewport serialization; viewport discovery follows the ordinary screenshot path before entering that queue, since background viewport recovery itself uses the queue. The coordinator retains the real hidden guest compositor in its owning renderer without changing the selected task, opening another webview or granting browser interaction. The same full owner/browser/tab/guest identity is checked before preparation, after readiness and after native capture. Missing or failed preparation produces no frame. The actual native image remains the source of pixels.

Each existing active PiP entry owns one abort signal passed through Main to guest capture. Closing, replacing or disposing that entry aborts waiting/preparation, releases its scoped prepared lease and rejects late pixels. The prepared lease is also released in capture finally. Abort or lease release does not establish cancellation or settlement of an already started Electron native capture Promise. That original operation retains the per-tab serialization barrier until it actually settles; no overlapping replacement capture is admitted by racing the Promise. Ordinary coordinator preparation/watchdog bounds remain authoritative. Guest, owner and task state stay in their existing owners; approvals and browser commands are unchanged.

Source controls must prove preparation precedes the real capture call, correct full scope/viewport and lease release, cancellation before readiness, stale or invalidated rejection, native error cleanup, and retained non-overlap while a native operation is unresolved. Actual acceptance separately requires real loaded old/new guest pixels, advancing hidden-tab pixels at the intended stable viewport, original native capture settlement and residency release. A changed image hash caused only by viewport/layout changes cannot qualify live hidden content.

## Screenshot activity drain

The existing screenshot activity controller also starts native owner/guest capture probes to keep the prepared compositor active. Those probes belong to the same preparation lifetime as the PiP image capture. Releasing the last activity consumer stops new probes immediately. The activity lease exposes a drain Promise which settles only after every started native probe has actually settled, including the pipelined next probe on fatal or transient failure. Abort, watchdog expiry, invalidation and owner destruction never stand in for native settlement.

The existing surface coordinator rejects cancelled callers and invalidates late readiness immediately, while retaining its current renderer preparation and active-group admission barrier until the activity drain completes. It then releases that exact renderer surface and admits the next existing queued group. The activity controller retains its existing state until drain, so another acquisition cannot start replacement probes over an unresolved old lifetime. No new queue, capture owner or task state is introduced. Native errors still invalidate the original lease; late pixels, cross-owner readiness and stale guest generations remain rejected.

Source regressions must exercise the actual coordinator factory and activity controller, prove prompt cancellation without early compositor release or replacement admission, and cover all original probe outcomes and owner checks. These controls do not prove that real Electron promises settle; while-app-live native settlement and all PiP acceptance gates remain separate mandatory desktop evidence.
