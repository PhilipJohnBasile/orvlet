# Side pane pop-out windows (v153 row 1390)

## Scope

On desktop, a side-pane tab backed by ordinary Orvlet React UI can be moved into its own native
window and returned to its original side-pane slot. The tab's context menu offers **Pop Out**;
the pop-out header offers **Dock back**. Closing the pop-out has the same result as docking it.
This covers the Git diff, integrated terminal, file/media preview and other DOM-backed side panes.

This is a temporary presentation move. It does not open a second task window, create a new Local
Host, persist the pane or its window, alter the workspace or remote-session identity, or change task,
run, approval, draft, browser-session or terminal ownership. Webview-backed Browser tabs remain in
their existing window until Electron acceptance proves that their guest can transfer safely.

## Ownership and lifecycle

- The source renderer remains the single owner of `WorkspaceSidePaneState` and every tab's live
  React subtree, hooks, services and transient state. A stable portal target stays attached to the
  source React root while its DOM host moves between the pane slot and native child, so detaching
  and docking do not replace the mounted pane subtree or create a second tab owner.
- Main creates only a secured `about:blank` child for this explicit UI action. Electron copies the
  opener's security preferences and preload to `about:blank`; the feature adds no child IPC or new
  platform capability. Main keeps its existing sender checks, blocks child navigation and further
  pop-ups, and lets the child close with the owning app window. Main does not persist the pop-out or
  store pane/task state.
- Every docked tab, including a Browser tab that cannot pop out, renders through this portal host.
  The host is appended to its source slot only when it is not already there: re-registering the same
  slot (React calls an inline ref callback again on every render of the side pane) must not move
  the host. Moving a DOM subtree that contains a `<webview>` detaches it, which destroys its guest
  WebContents; Electron then creates a new guest, the attach state change re-renders the side pane
  and the cycle repeats, so a Browser tab never keeps a page. Verification:
  `packages/ui/test/sidePanePopout.row1390.test.ts` ("re-registering the source slot keeps the host
  in place").
- If native window creation fails, the pane stays docked and reports a user-visible failure. If the
  user closes the child window, the same React subtree returns to the side pane. **Dock back** closes
  the child after the portal has returned its contents.
- Re-opening an already popped-out tab focuses its existing child. Only one child window exists per
  tab ID within the source renderer. When the source renderer reloads or its app window closes, its
  child windows close instead of leaving blank detached windows.
- Local and remote panes keep their existing Host, `workspaceIdentity?.trim() || workspacePath`,
  remote session ID, permission scope and event routing. A filesystem path never substitutes for a
  remote identity.
- Closing the tab while it is popped out closes its child and follows the existing tab-close and
  resource-release path once. Closing or docking the window alone does not close a terminal session.
- A pop-out request is admitted only while this renderer owner is mounted and the tab has a
  connected source slot. Removed tabs, detached slots and callbacks retained after owner disposal
  cannot create or focus a child. Admission is checked again after child setup: disposal or slot
  replacement during creation closes the unaccepted child and leaves no presentation handle.
  Disposal revokes admission before closing owned children, including reentrant close callbacks.
- Docking and close polling move only an existing portal host to its currently connected source
  slot. A stale layout effect cannot recreate a removed tab's host or move it into an obsolete
  child. These guards do not add a tab/session owner or modify Host state or window persistence.

## Window security

The default app policy denies `window.open`. The explicit pane action may create only an
`about:blank` child with bounded native dimensions and a known Orvlet frame name. Electron inherits
the opener's security preferences and preload for this URL, so the child uses only those existing
capabilities; it gains no new IPC surface. Main applies its existing sender validation, installs
the same subframe policy and safe link handoff as the owner, and denies replacement of the child
page and creation of nested windows. It closes the child when its source window
reloads, exits or closes. The portal is a view owned by the source renderer and uses no child IPC.

## Scroll offsets across a move

Chromium discards an element's scroll offset when the element is re-inserted, including when the
portal host moves to another document. Without a correction a popped-out or docked diff, file
editor or rendered preview would jump back to its top.

- Before the host moves to the child or back to its source slot, the owner records the non-zero
  scroll offsets of the host and its descendants, including open shadow roots such as the diff
  renderer's. After insertion it restores them. On the destination window's next animation frame,
  after late layout and stylesheets, it retries an offset that the incomplete layout clamped, but
  only while the element still has the offset the immediate restore left: a user or pane scroll in
  between wins. An element that left the document or a host that moved again before that frame is
  skipped. A pane docked while its tab is not the shown tab lands in a hidden container, which has
  no scroll box; it then behaves as an ordinary tab switch does today.
- A file editor (CodeMirror) keeps listeners on the window it was created in, and in its first
  frames in the new window its own measuring re-anchors the scroll position (seen on Electron: an
  editor scrolled to the end of a 220-line file in the main window moved from the clamped end,
  3400, to 3284 about 200 ms after the pop-out). The owner therefore calls `EditorView.setRoot`
  with the destination document for each editor in the host (the documented call for moving an
  editor to another window) and holds the editor's recorded offset, limited to what the editor can
  scroll to there, at 0, 120, 300 and 600 ms after the move. The first wheel, pointer, key or touch
  input in the destination window ends the hold, as does another move of the host. The same
  applies when the pane docks back.
- A host already in its destination is not re-inserted. Layout effects that run again for other
  entries therefore cannot reset an existing pop-out's scroll offsets or re-insert its subtree.
- This is presentation state only. It reads and writes element scroll offsets; it does not
  remount the pane, send pane or terminal commands, or persist anything.
- A popped-out file or preview pane uses the child's content width to decide whether its heavy
  content (the file editor, rendered previews) stays mounted. Until the child reports a non-zero
  width, that width counts as unknown rather than zero, so the child's first layout cannot unmount
  and remount the editor of the pane being moved.

## Media playback across a move

A video or audio preview is a media element in the pane. Chromium pauses a media element removed
from its document and restarts its load when it moves to another document, which would return a
popped-out or docked preview to the start, paused.

- Before a move, the owner records each loaded media element's source, position, play state,
  playback rate, volume and mute state. After insertion it applies them at once when the element
  still has metadata for the same source, or else when that source next reports
  `loadedmetadata`. A playing element is played again; if the window refuses playback, the
  element stays paused at its position. A different source, or an element that left the
  document, is not touched.
- Media that never loaded is left alone. This adds no media request of its own beyond the reload
  Chromium performs, and does not change the preview's source or ownership.

## Shadow-root styles

The diff renderer and the read-only code view draw into open shadow roots of a custom element
whose definition adopts a constructed stylesheet. Constructed stylesheets belong to the document
that constructed them: moving a shadow host to another document empties its shadow root's
`adoptedStyleSheets`, and a custom element that React creates inside a pop-out is never upgraded
there, because each window has its own custom element registry. Without a correction a popped-out
diff, and every diff rendered while popped out, would lose those styles, also after Dock back.

- Before a move, the owner records the sheets of each open shadow root in the pane, mapped to
  their source-document originals. After insertion it assigns them again as sheets constructed
  in the destination document: equivalent clones (same rules, media and disabled state) in a
  child, the originals in the source document. Clones are cached per original and document.
- While a pane is popped out, a child observer completes the empty shadow root of a custom
  element added to the pane with the sheets that element's source definition adopts, also when
  the shadow root is attached within a few frames of insertion. The definition's sheets are read
  once per tag from a detached instance created in the source document through its public
  definition: what an upgraded element would have adopted, not sheets an instance added later.
  On a move, an element's own non-empty list is kept as it is.
- The observer belongs to the exact entry and is disconnected with it, like the document mirror.
  Only stylesheets of shadow roots inside the moved pane change. No element is remounted or
  upgraded, and nothing leaves the renderer.
- Other behavior of an element the child did not upgrade (its lifecycle callbacks) is not
  replayed. Native acceptance compares the computed style of a diff in the child with the docked
  diff.

## Overlays opened inside a pop-out

Menus, selects, tooltips, popovers, hover cards and dialogs opened from inside a popped-out pane
belong to the window the user is working in. Before this rule they rendered into the source
document body: a Git source select, a file preview's toolbar menu or a terminal context menu
opened in the main window, positioned from child-window coordinates, and a modal menu locked
pointer input on the main window instead of the child.

- The shared overlay primitives in `packages/ui/src/components/ui` read an optional overlay portal
  container from React context and pass it to their Radix portal through its public `container`
  property. Without a container they keep Radix's default target, so overlays outside a popped-out
  pane, including the tab context menu that offers **Pop Out**, are unchanged.
- While a tab is popped out, its portal provides the child document body as that container. Dock
  back and closed-entry polling remove it in the same render that returns the pane, so later
  overlays render in the source window again. An overlay left open at native close moves to the
  source body with the returned pane. Changing the container mounts the overlay's own content
  subtree again in the new document; its open state and owner stay where they were, and no second
  owner is created.
- A select without an explicit placement uses anchored (popper) placement inside a pop-out.
  Radix's default trigger-aligned placement clamps to the source window's viewport, so in a child
  of a different size it could place options outside the child. Docked selects keep the
  trigger-aligned default.
- The container is a presentation target only. Overlay state, item handlers, services and command
  admission stay in the source renderer's React tree. It adds no IPC, persistence, Host, task,
  permission or terminal ownership.
- Radix dismisses an overlay through listeners on the overlay's own document, so Escape and an
  outside pointer press in the child close it there. Some Radix keyboard focus bookkeeping reads
  the source realm's global `document`; pointer selection is the qualifying native interaction.
  Radix's dialog title and description checks also look in the source document, so a dialog opened
  in the child can log a missing-title warning although its title and `aria-labelledby` relation
  are present in the child.

## Child presentation follows the source document

Popup initialization copies the source root attributes, body class and inline style, and every
`<style>` and `<link rel="stylesheet">` in the source head. While the child is open, the source
owner keeps that presentation current:

- Changes to source `<html>` attributes (theme classes, `data-*`, inline variables such as the
  interface font size, `lang`) are mirrored to the child root, so a theme or appearance change
  applies to a popped-out pane without docking it.
- A stylesheet node added to, removed from, re-ordered in or rewritten in the source head after
  pop-out gets the matching clone added, removed, re-ordered or replaced in the child head, so
  styles loaded by a lazily loaded preview renderer also apply in the child.
- The body inline style is copied only at initialization, still without the source menu pointer
  lock. Later body changes are not mirrored: the child's own overlays own the child body's
  pointer lock and scroll-lock attributes.
- The mirror belongs to the exact entry. Dock back, closed-entry polling, tab close, replacement,
  failed admission and owner disposal disconnect it. It reads only the source document, sends no
  IPC and changes no pane, task or Host state.

## Selection actions in a popped-out preview

A rendered Markdown preview offers **Add to task** and **Ask in side chat** for selected text. The
selection hook binds its pointer, keyboard, selection and resize listeners to the document and
window that currently own the preview, and binds them again when the pane pops out or docks. The
Markdown tooltip reads that document's selection, and the selection menu renders in that document
using that window's viewport, so selecting text in a popped-out preview offers the same actions in
the child. The actions keep their existing targets: the source task, workspace identity and side
chat key are unchanged, and nothing is added to a task without the user's click.

The file editor's color swatch picker likewise creates its hidden color input, and listens for
the outside press that removes it, in the document that shows the swatch, so the system color
picker of a popped-out file opens at the swatch in the child (specs/file-editor.md).

## Acceptance

Automated focused tests cover the named child-window admission policy, bounded options and the
supported pane types. Mounted renderer tests in
`packages/ui/test/sidePanePopoutLifecycle.row1390.test.tsx` additionally cover source-slot admission,
tab removal, owner disposal, stale callbacks, the ordinary Dock back button, unchanged mounted pane
state and command ownership, native-close polling, replacement children and failed creation.
`packages/ui/test/sidePanePopoutDocument.row1390.test.tsx` covers overlay targeting for each shared
overlay primitive, select placement in the child, re-targeting on Dock back and native close,
unchanged overlays outside a pop-out, the root-attribute and stylesheet mirror and its
disconnection, Markdown selection actions in the child, scroll offsets (including an open shadow
root) across pop-out, Dock back and native close with a port that discards offsets on
re-insertion as Chromium does, the next-frame retry, an unmeasured child width, the file
editor's color picker in a child document, shadow-root styles across pop-out, child-created
custom elements (including a late shadow root) and Dock back with a port of Chromium's
constructed-stylesheet rules, and media position and play state with a port of Chromium's
media pause-and-reload on a move. Their disposable document/window ports model lifecycle
ordering; they do not replace native acceptance.
In the running desktop app, pop out a real Git diff, terminal and file preview;
verify their mounted UI state and actions remain live, resize/move the native windows, dock them back,
and confirm closing a window leaves its task and terminal process intact. For the files and preview
panes this means a file opened from the sidebar file tree with an unsaved edit, a rendered Markdown
preview with its view mode and scroll position, an image preview and a playing audio preview; open
a pane menu or select in the child and choose an item with an ordinary pointer click; compare the
diff's rendered style in the child with the docked diff; change the theme while popped out.
`tests/fixtures/popout-diff-files-preview-real-app.mjs` scripts these checks. Repeat with local
and remote workspace identity and confirm no state crosses scopes. The current source tests do not establish
native close ordering, real popup creation, popup focus, styling, or pane subtree continuity in Electron.

Source and unit tests do not establish native Electron rendering, guest-WebContents compatibility,
multi-display drag behavior or close ordering. Those require an actual Electron application run.

## Independent child pointer interaction

The source context menu owns its temporary outside-pointer lock. Radix sets the source body’s
inline `pointer-events: none` while the menu is open and invokes the Pop Out selection before
releasing that lock. The child may copy theme, classes, variables and other application styles,
but must not retain that source-only body pointer lock. Popup initialization removes a copied
inline body `pointer-events: none` without changing the source body or its menu lifecycle.
Explicit non-lock pointer values and other inline styles remain unchanged.

This has no workspace, task, Host, terminal, permission, persistence or IPC ownership effect.
Mounted regression tests establish style-copy isolation and preserve the source lock; they do
not establish Chromium pointer hit testing. Native acceptance must use an ordinary pointer
click on Dock back after opening from the real context menu, including after move/resize and
focus reuse. Forced clicks, dispatched click events and injected test styles cannot qualify it.
The failed local RUN02 receipt remains failed until a new exact-source build is tested.

## Native close before document teardown

A detached pane cannot attach a browser guest, even if the opener supports browser tabs.
When a PDF, HTML or Markdown link targets the top window, Chromium may start unloading the child before
Main cancels navigation. Keep non-terminal panes in the child until `pagehide` confirms actual
departure. A prevented link must leave the same interactive viewer in place. Dock back and
closed-window cleanup retain their ordinary ownership checks.

For terminals, a native close emits child `beforeunload` before destroying its document. While the exact
entry remains current and the source renderer is mounted, the source owner synchronously returns
the existing portal host to its currently connected source slot during that event. This removes
the terminal DOM from the child document before teardown clears its element event handlers. The
listener does not cancel close, focus a window, remount a pane, dispose/recreate a terminal or send
PTY/service commands. Polling remains the fallback that retires closed presentation entries and
updates React chrome. Explicit Dock back still returns the host before requesting child close.

Each listener belongs to its exact entry. Dock/tab close, closed-entry polling, replacement and
owner disposal detach it; stale entry callbacks and disposed owners cannot restore hosts. A missing
or disconnected source slot does not authorize a replacement slot or recreate a host. Disposal
revokes the owner before closing children and retains the existing subtree/resource cleanup path.

RUN05 on b71/V12 failed native-close-after after trusted source-document keyboard/input delivery,
with the original textarea connected and focused, the same PTY shell still alive, but no original
textarea listeners observed; the literal command/newline accumulated instead of xterm consuming it.
The beforeunload/unload events occurred while that subtree still belonged to the child. This
qualifies the teardown-order defect, not a passing repaired native run. Mounted regression models
the proven document-teardown boundary and checks synchronous adoption, unchanged input-handler
and mounted-pane identity, stale/replacement entry guards and disposal ordering. Actual fresh-build
Electron terminal/diff/file native-close acceptance remains required after integration.
