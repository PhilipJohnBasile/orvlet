// Run with: pnpm exec tsx --test packages/ui/test/mediaViewerControls.row1679.test.ts
// Row 1679 (specs/media-viewer.md): the full-screen viewer's zoom-at-pointer geometry, frame
// stepping, frame-interval estimation, speed steps, key map and local-source rule.
import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_VIDEO_FRAME_SECONDS,
  VIEWER_DOUBLE_CLICK_SCALE,
  VIEWER_MAX_SCALE,
  VIEWER_MIN_SCALE,
  clampViewerScale,
  estimateFrameSeconds,
  frameSecondsFromPlaybackQuality,
  isLocalMediaSource,
  mediaViewerKeyAction,
  nextPlaybackRate,
  stepVideoFrame,
  toggleZoomAtPoint,
  zoomAtPoint,
} from "../src/components/ai-elements/mediaViewerControls.ts";
import enUS from "../src/i18n/locales/en-US.js";

/** Where a content point (in unscaled image coordinates) lands on screen. */
function screenOf(point: { x: number; y: number }, transform: { scale: number; offset: { x: number; y: number } }) {
  return { x: point.x * transform.scale + transform.offset.x, y: point.y * transform.scale + transform.offset.y };
}

test("zooming at a point keeps the content under the pointer fixed", () => {
  const start = { scale: 1.5, offset: { x: 20, y: -10 } };
  const pointer = { x: 120, y: -45 };
  const content = { x: (pointer.x - start.offset.x) / start.scale, y: (pointer.y - start.offset.y) / start.scale };
  const next = zoomAtPoint(start, 3, pointer);
  assert.equal(next.scale, 3);
  const landed = screenOf(content, next);
  assert.ok(Math.abs(landed.x - pointer.x) < 1e-9 && Math.abs(landed.y - pointer.y) < 1e-9);
});

test("double-click zooms in at the pointer and back to fit", () => {
  const zoomed = toggleZoomAtPoint({ scale: 1, offset: { x: 0, y: 0 } }, { x: 100, y: 50 });
  assert.equal(zoomed.scale, VIEWER_DOUBLE_CLICK_SCALE);
  assert.deepEqual(zoomed.offset, { x: 100 - 100 * VIEWER_DOUBLE_CLICK_SCALE, y: 50 - 50 * VIEWER_DOUBLE_CLICK_SCALE });
  assert.deepEqual(toggleZoomAtPoint(zoomed, { x: -30, y: 5 }), { scale: 1, offset: { x: 0, y: 0 } });
});

test("scale stays within bounds", () => {
  assert.equal(clampViewerScale(100), VIEWER_MAX_SCALE);
  assert.equal(clampViewerScale(0.01), VIEWER_MIN_SCALE);
  assert.equal(clampViewerScale(Number.NaN), 1);
  assert.equal(zoomAtPoint({ scale: 1, offset: { x: 0, y: 0 } }, 50, { x: 0, y: 0 }).scale, VIEWER_MAX_SCALE);
});

test("one-frame steps move by the frame interval and clamp to the media", () => {
  const frame = 1 / 24;
  assert.equal(stepVideoFrame(1, 1, frame, 10), 1 + frame);
  assert.equal(stepVideoFrame(1, -1, frame, 10), 1 - frame);
  assert.equal(stepVideoFrame(0.01, -1, frame, 10), 0);
  assert.equal(stepVideoFrame(9.99, 1, frame, 10), 10);
  assert.equal(stepVideoFrame(2, 1, 0, Number.NaN), 2 + DEFAULT_VIDEO_FRAME_SECONDS);
});

test("the frame interval comes from presented frame times, bounded, with a default", () => {
  assert.equal(estimateFrameSeconds([]), DEFAULT_VIDEO_FRAME_SECONDS);
  assert.equal(estimateFrameSeconds([0.5]), DEFAULT_VIDEO_FRAME_SECONDS);
  const at25 = [0, 0.04, 0.08, 0.12, 0.2, 0.24];
  assert.ok(Math.abs(estimateFrameSeconds(at25) - 0.04) < 1e-9);
  assert.equal(estimateFrameSeconds([0, 1, 2]), 1 / 10);
  assert.equal(estimateFrameSeconds([0, 0.001, 0.002]), 1 / 120);
});

test("the decoder's frame count gives the frame interval, snapped to a standard rate", () => {
  assert.equal(frameSecondsFromPlaybackQuality(21, 0.8), 1 / 25);
  assert.equal(frameSecondsFromPlaybackQuality(23, 0.8), 1 / 30, "a few frames decoded ahead still snap");
  assert.equal(frameSecondsFromPlaybackQuality(49, 2), 1 / 24);
  assert.equal(frameSecondsFromPlaybackQuality(2, 0.8), null);
  assert.equal(frameSecondsFromPlaybackQuality(30, 0), null);
  assert.ok(Math.abs(frameSecondsFromPlaybackQuality(41, 1)! - 1 / 40) < 1e-12, "a non-standard rate is kept");
});

test("speed steps through the list and stops at its ends", () => {
  assert.equal(nextPlaybackRate(1, 1), 1.5);
  assert.equal(nextPlaybackRate(1, -1), 0.5);
  assert.equal(nextPlaybackRate(2, 1), 2);
  assert.equal(nextPlaybackRate(0.25, -1), 0.25);
  assert.equal(nextPlaybackRate(3, 1), 1.5);
});

test("keys: comma and period step frames for video; zoom keys for images", () => {
  assert.equal(mediaViewerKeyAction(",", true), "frameBack");
  assert.equal(mediaViewerKeyAction(".", true), "frameForward");
  assert.equal(mediaViewerKeyAction(" ", true), "togglePlay");
  assert.equal(mediaViewerKeyAction(">", true), "faster");
  assert.equal(mediaViewerKeyAction(",", false), null);
  assert.equal(mediaViewerKeyAction("+", false), "zoomIn");
  assert.equal(mediaViewerKeyAction("0", false), "resetZoom");
  assert.equal(mediaViewerKeyAction("Escape", false), null);
});

test("only app-local sources count as local media", () => {
  for (const source of ["data:image/png;base64,AA", "blob:app://x/1", "orvlet-media://local/preview?path=%2Fa.mp4"]) {
    assert.equal(isLocalMediaSource(source), true, source);
  }
  for (const source of ["https://example.com/a.mp4", "http://127.0.0.1/a.png"]) {
    assert.equal(isLocalMediaSource(source), false, source);
  }
});

test("every viewer label has English text", () => {
  for (const id of ["mediaViewer.copy", "mediaViewer.copyFrame", "mediaViewer.previousFrame", "mediaViewer.nextFrame", "mediaViewer.speed", "mediaViewer.open"]) {
    assert.equal(typeof (enUS as Record<string, string>)[id], "string", id);
  }
});
