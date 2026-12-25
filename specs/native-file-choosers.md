# Native file chooser ownership

## Scope and owner

Main owns the native directory, single-file and multiple-file choosers reached through
`IPlatformService.selectDirectory`, `selectFile` and `selectFiles`. The existing trusted
renderer IPC gate remains authoritative. UI calls the platform service; neither the renderer
nor a Local Host creates a native chooser or acquires another window's state.

For each accepted IPC invocation, Main resolves `event.sender` to its originating live
`BrowserWindow`. The window's `webContents` must be that same live sender. Main passes that
window as the parent to Electron's `dialog.showOpenDialog`. It never substitutes the focused
window, primary window, first window or an unparented application dialog.

## Ordering and failure semantics

1. Validate the live sender and its exact owning window before opening the dialog.
2. Open the chooser with that owner and the existing properties: directory/create-directory,
   one file, or multiple files. This change does not add filesystem or tool authority.
3. After the asynchronous dialog finishes, validate the original sender and owner again.
   A destroyed sender/window or a sender remapped to another window makes the result stale.
   Refuse it rather than delivering selected paths to a different owner.
4. A normal cancellation or empty selection on the same live owner retains the current return
   contract: `null` for directory/single-file selection and `[]` for multiple-file selection.
   Otherwise return the first path or the selected path array as before.

Unavailable or stale ownership rejects with an English error. A native dialog rejection remains
a rejection; there is no fallback chooser, retry or hidden focus operation. Concurrent requests
from different windows retain their own parents even when the focused window changes or one
dialog resolves later than another.

## Persistence and compatibility

This is native presentation ownership only. It changes no workspace/task/remote identity,
Local Host routing, user configuration, profile data, permissions, credentials, OS security
settings or stored paths. The IPC channel names and result shapes stay unchanged. Existing
local user data requires no migration.

## Validation

Model-free tests execute the production chooser-registration functions with fake Electron
senders/windows and deferred dialog results. They cover exact two-window parent routing,
unavailable/destroyed/mismatched owners, owner loss or remapping while a dialog is pending,
all three property/result contracts, cancellation and propagated dialog failure. The existing
renderer sender-gate suite remains a separate admission check.

These tests do not establish macOS Accessibility panel topology, focus or ordinary native
Open/Cancel behavior. Those require a fresh current-build, isolated-profile acceptance receipt
with actual window identity and positive process closure. A source repair does not retroactively
qualify the failed Settings159 chooser-observation receipt.
