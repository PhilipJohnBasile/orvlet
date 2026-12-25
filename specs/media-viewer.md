# Full-screen media viewer (ledger row 1679)

One shared, read-only, full-screen viewer for images and videos:
`packages/ui/src/components/ai-elements/image-preview-dialog.tsx` (`ImagePreviewDialog`). Its
geometry and playback rules are pure functions in `mediaViewerControls.ts`.

## Where it opens

- Transcript images and image galleries (Markdown images, message attachments, generated images,
  code-mode image grids), composer attachment previews and task-context sources already open this
  dialog by click.
- The file preview pane: an image (`previewPaneImageContent.tsx`) and a video
  (`previewPaneMediaContent.tsx`) show an **Open full screen** button (top right) that opens the
  same viewer for that one file (`MediaViewerTrigger`).
- An image artifact (`specs/artifacts.md`, kind `image`) keeps rendering inside the artifact
  sandbox; its toolbar adds **Open full screen** (`artifact-open-media-viewer`), which opens this
  viewer on the version being shown. The viewer gets that version's entry bytes, already read from
  the Host's artifact store, as a `data:` URL with the artifact's media type, so opening, zooming,
  Copy and Save make no request and never reach into the sandbox.

## Images

- Zoom buttons (−/+, 50%–400%), keyboard `+`/`=`, `-` and `0` (reset), pinch on a trackpad (a wheel
  event with Ctrl, zooming at the pointer) and two-finger touch pinch.
- **Double-click zooms at the pointer**: from fit to 250% keeping the point under the pointer in
  place, and back to fit. `zoomAtPoint` computes the new offset as
  `pointer − (pointer − offset) × (next / current)` relative to the viewport centre (the transform
  origin); the result is clamped so the image cannot be dragged out of view.
- Drag to pan while zoomed; ←/→ move between items of a gallery.

## Videos

- The native player keeps play, seek and volume. The viewer adds a control bar: **Previous frame**,
  **Play/Pause**, **Next frame** and a **Playback speed** list (0.25×, 0.5×, 1×, 1.5×, 2×).
- Keyboard: `,` and `.` step one frame back and forward (pausing first), Space or `k` play/pause,
  `<` and `>` change speed. Keys typed into a form field and modified keys are ignored.
- One frame is measured from the decoder. After continuous playback from the start,
  `getVideoPlaybackQuality().totalVideoFrames` (decoded frames, dropped ones included) over the
  played time gives the rate, snapped to the nearest standard rate (24, 25, 30, 48, 50, 60, 90, 120,
  15, 12, 10 fps) within 10 % because the decoder can run a few frames ahead
  (`frameSecondsFromPlaybackQuality`). Otherwise: `requestVideoFrameCallback` presented media times give the
  smallest interval between presented frames (a slow or hidden window drops frames, so intervals
  are whole multiples of one frame; the first real-app run with a median measured 0.1 s for a
  25 fps clip), bounded to 10–120 fps; until two frames are known a step is 1/30 s. A step
  is clamped to the start and the duration.

## Copy and Save

- **Copy** puts the image, or the current video frame, on the clipboard as PNG, drawn from the
  element that is already showing it.
- **Save** (download icon) uses the platform save panel (`IPlatformService.saveFile`): an image as
  before; a video only when its source is local to the app (`data:`, `blob:`, `orvlet-media:`,
  `orvlet-artifact:`, `file:`), read from those bytes (at most 512 MiB). A remote video shows no Save.
- **No network request** is made by the viewer for local media: Copy and Save read the bytes the
  viewer already shows. A remote image (an `http(s)` Markdown image the transcript already loads)
  keeps its existing Save behaviour, which downloads it through Main's save path.
- Escape, the close button or an outside click closes the viewer. Nothing in the viewer edits,
  uploads or deletes a file.

## Verification

- `packages/ui/test/mediaViewerControls.row1679.test.ts`: zoom at a point keeps the point fixed,
  double-click toggles, scale bounds, frame stepping and clamping, frame-interval estimation,
  speed steps, the key map and local-source detection.
- Real app acceptance: an attached image zooms (double-click at a point) and pans by dragging, a
  video steps one frame with `,` and `.`, seeks and changes volume with the native controls and
  changes speed, an image artifact opens the viewer from its toolbar, Save writes through the save
  panel, and no network request is recorded while doing so.
