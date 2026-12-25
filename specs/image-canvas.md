# Image canvas: comments across generated images (ledger row 1883)

The Deliverables dialog (`specs/present-deliverables.md`) opens an expanded viewer for the images the
open task generated. It has two views; both are keyboard operable and built from the existing dialog,
tabs, button and textarea components.

## Product rules

- **Entry.** In the "This task" view of Deliverables, **Image canvas** appears when the task has at
  least one image output that was not deleted. It opens `ImageCanvasViewer` on up to 12 of them,
  newest first. Each image is read with `IFileService.readMediaPreview`; an unreadable file stays
  listed as "could not be read" and cannot be commented.
- **Focused view.** One image large, with Previous / Next (also ← and →), its comments, and the
  Keep toggle.
- **Canvas view.** Up to four images side by side per row (a grid). Every tile has the image, a
  comment list and the same Keep toggle.
- **Comments.** A comment is pinned to an image: either to the whole image or to a point on it. A
  click on the image places the point (stored as fractions 0-1 of its width and height); with the
  keyboard the image surface takes focus, arrows move the crosshair by 5 %, Enter places it, and
  Escape clears it. The comment text is typed in a textarea; Cmd/Ctrl+Enter or **Add comment** saves
  it. A comment can be removed until it has been sent.
- **Picks.** **Keep this version** toggles a pick on an image (`aria-pressed`). Picks are shown on
  both views and are never sent to the agent as an edit.
- **Send edits.** **Send edits** composes one prompt per image that has open, unsent comments and
  sends each to the task as a steer message (the same message path as review comments). Each prompt
  tells the agent to use the GenerateImage tool with that image as `sourcePath`, to save the result
  as a new file beside it (never overwriting the original), lists the image's comments in order
  (`Pin 1 at 35% from the left, 60% from the top: ...`, or `Whole image: ...`) and nothing from other
  images. The tool keeps its normal approvals (`specs/orvlet-engine-image-editing.md`); the viewer
  starts no inference itself. A kept image with open comments is still edited: a pick does not
  suppress a comment. After the task accepts a message, that image's comments are marked sent
  (read-only); a refusal leaves them unsent and the viewer shows the reason.

## State ownership

No new store. Comments and picks are review comments (`specs/review-feedback.md`, section 1) of the
task, owned by `IReviewCommentService` on the host that owns the workspace, with the existing
persistence, encryption, locking and remote routing. They use the anchor
`{ kind: "image", path, point?: { x, y }, keep?: true }` in `packages/shared/src/review-feedback.ts`.
A pick is a comment whose anchor has `keep: true` and whose body is "Keep this version"; removing
the pick removes that comment. Image anchors are excluded from the review pane's file list and from
"Send comments" (`selectCommentsToSend`) so they are only ever delivered by the canvas. The viewer
holds only transient UI state (the open view, the pending point, the draft text).

## Acceptance scenario

1. A task generated three images. Open Deliverables, choose **Image canvas**, switch to **Canvas**:
   three tiles appear.
2. On the first image click a point and add "Make the door red"; on the second add a whole-image
   comment "Warmer light"; Keep the third.
3. Close and reopen the dialog, or relaunch: the two comments and the pick are still there.
4. **Send edits** sends two messages: one names image 1 with its point comment only, the other image 2
   with its whole-image comment only. The third image is not edited. Sent comments become read-only.

## Verification

- `packages/ui/test/imageCanvas.row1883.test.ts`: anchors, per-image grouping, pick state, composed
  edit prompts (one per image, only that image's comments, point wording, sent and kept excluded),
  schema round trip.
- `packages/ui/test/imageCanvas.row1883.test.tsx`: mounted viewer: Focused and Canvas views, point and
  whole-image comments with the keyboard, remove, pick toggle, Send edits calls with one request per
  image, refusal keeps comments unsent.
- Not run: a real Electron session with a real generated image set and a real GenerateImage edit
  through the agent (this lane did not launch the app).

## In-dialog image annotation editor and secret redaction (row 3324)

`packages/ui/src/image-preview-editor/` adds an interactive annotation and secret-redaction surface directly
inside `ImagePreviewDialog` (`packages/ui/src/components/ai-elements/image-preview-dialog.tsx`):

- **Entry toggle:** Non-video preview items expose an **Annotate** toggle button (`data-testid="media-viewer-annotate"`,
  `aria-pressed`) in the dialog action bar. Toggling it mounts `ImagePreviewEditorSurface` over the image while
  preserving zoom, download, copy, and gallery navigation.
- **Natural-pixel annotation model:** Annotations are stored in natural image pixel coordinates (`geometry.ts`)
  and support `select`, `pen`, `text`, `rectangle`, `ellipse`, `arrow`, and `redact` (solid
  rectangle for masking secrets and PII before sending screenshots to a model).
- **Solid redaction on export:** During PNG export (`exportAnnotatedImage`), every `redact` region is overwritten
  with a solid opaque block, rounded outward to whole pixels, before vector annotations are composited. This matches
  what the editor shows. Pixelation is not used, because text can sometimes be reconstructed from averaged tiles.
- **Undo/redo and keyboard shortcuts:** Full immutable `past / present / future` history stack supporting
  `Cmd/Ctrl+Z` (undo), `Cmd/Ctrl+Shift+Z` (redo), `Delete`/`Backspace` (remove selected annotation), and
  `Escape` (cancel active text input or invoke the unsaved-change guard).
- **Unsaved-change guard:** Closing the dialog or navigating to another gallery item while annotations exist
  prompts an `AlertDialog` confirmation (`Keep editing`, `Discard`, `Add to chat`) before discarding work.
- **Active composer target registry (row 3464):** `registerImageComposerTarget` and `captureImageComposerTarget`
  synchronously capture the active composer target before async PNG export begins so switching conversations
  mid-export never appends the annotated PNG to the wrong task. `useComposerAttachments`
  (`packages/ui/src/v4/composer/useComposerAttachments.ts`), owned by `ConversationComposer`, registers the
  active editable composer (`listenAddToChatEvents && !disabled`) keyed by `(workspaceKey, scopeId)`, routes
  exported PNG files directly into the composer attachment pipeline (`addAttachmentFiles`), refuses appends
  when the composer is at `MAX_CHAT_ATTACHMENTS` or exceeds attachment size limits, and unregisters cleanly
  on unmount, disable, blur, or task/workspace switch.
- **Edited draft images are replaced, not duplicated:** the editor passes the preview URL of the image it edited.
  When that image is an attachment of the same draft, the exported PNG replaces it (also when the draft is full),
  so the unredacted original is never sent next to its redacted copy. A rejected export leaves the draft as it was.
  Images from elsewhere (answers, tool results, files) are only added.

### Verification

- `packages/ui/test/imageEditorAndComposerEditScope.row3324.test.tsx`: covers annotation geometry, undo/redo,
  solid redaction during export, composer target capture/unregistration, `ImagePreviewDialog`
  Annotate toggle, keyboard shortcuts, and unsaved-change confirmation guard.
- `packages/ui/test/imageComposerTargetWiring.row3464.test.tsx`: verifies live `useComposerAttachments`
  registration of `registerImageComposerTarget`, delivery of annotated/redacted PNG bytes into the active
  composer attachment store, disabled/unfocused exclusion, `MAX_CHAT_ATTACHMENTS` refusal, and cleanup on
  unmount and task/scope switches.
