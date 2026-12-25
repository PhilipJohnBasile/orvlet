// Pure geometry and playback rules of the full-screen media viewer (specs/media-viewer.md,
// ledger row 1679). The dialog component owns the DOM; this module owns the arithmetic so it can be
// tested without a browser.

export interface ViewerPoint {
  x: number;
  y: number;
}

export interface ViewerTransform {
  scale: number;
  offset: ViewerPoint;
}

export const VIEWER_MIN_SCALE = 0.5;
export const VIEWER_MAX_SCALE = 4;
/** Double-click zooms from fit to this scale at the pointer, and back to fit. */
export const VIEWER_DOUBLE_CLICK_SCALE = 2.5;
export const VIDEO_PLAYBACK_RATES = [0.25, 0.5, 1, 1.5, 2] as const;
/** Used until the decoder reports two frames; 30 fps is the common screen-recording rate. */
export const DEFAULT_VIDEO_FRAME_SECONDS = 1 / 30;

export function clampViewerScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  return Math.min(VIEWER_MAX_SCALE, Math.max(VIEWER_MIN_SCALE, scale));
}

/**
 * Zooms to `nextScale` keeping the content point under `pointer` fixed. `pointer` is relative to
 * the viewport centre (the transform origin), in CSS pixels.
 */
export function zoomAtPoint(current: ViewerTransform, nextScale: number, pointer: ViewerPoint): ViewerTransform {
  const scale = clampViewerScale(nextScale);
  const ratio = scale / current.scale;
  return {
    scale,
    offset: {
      x: pointer.x - (pointer.x - current.offset.x) * ratio,
      y: pointer.y - (pointer.y - current.offset.y) * ratio,
    },
  };
}

/** Double-click: fit (scale 1, centred) when zoomed in, otherwise zoom in at the pointer. */
export function toggleZoomAtPoint(current: ViewerTransform, pointer: ViewerPoint): ViewerTransform {
  if (current.scale > 1.01) return { scale: 1, offset: { x: 0, y: 0 } };
  return zoomAtPoint(current, VIEWER_DOUBLE_CLICK_SCALE, pointer);
}

/** The time one frame away, clamped to the media; NaN durations clamp only at zero. */
export function stepVideoFrame(
  currentTime: number,
  direction: -1 | 1,
  frameSeconds: number,
  duration: number,
): number {
  const step = Number.isFinite(frameSeconds) && frameSeconds > 0 ? frameSeconds : DEFAULT_VIDEO_FRAME_SECONDS;
  const next = currentTime + direction * step;
  const upper = Number.isFinite(duration) && duration > 0 ? duration : Number.POSITIVE_INFINITY;
  return Math.min(upper, Math.max(0, next));
}

/**
 * Frame duration from presented media times (requestVideoFrameCallback `mediaTime` values): the
 * smallest positive delta, bounded to 10–120 fps; the default when fewer than two frames are known.
 */
export function estimateFrameSeconds(mediaTimes: readonly number[]): number {
  const deltas: number[] = [];
  for (let index = 1; index < mediaTimes.length; index += 1) {
    const delta = (mediaTimes[index] ?? 0) - (mediaTimes[index - 1] ?? 0);
    if (delta > 0 && Number.isFinite(delta)) deltas.push(delta);
  }
  if (deltas.length === 0) return DEFAULT_VIDEO_FRAME_SECONDS;
  // A slow or hidden window drops presented frames, so deltas are whole multiples of one frame:
  // the smallest one is the frame interval.
  return Math.min(1 / 10, Math.max(1 / 120, Math.min(...deltas)));
}

/**
 * Frame duration from the decoder's counters (`getVideoPlaybackQuality().totalVideoFrames`, which
 * counts decoded frames including dropped ones) over the media time played from the start. Null
 * when too little has played to tell.
 */
export function frameSecondsFromPlaybackQuality(totalVideoFrames: number, playedSeconds: number): number | null {
  if (!Number.isFinite(totalVideoFrames) || !Number.isFinite(playedSeconds) || totalVideoFrames < 3 || playedSeconds <= 0) return null;
  // The first frame is decoded at time 0, so n frames span n - 1 intervals. The decoder may run a
  // few frames ahead, so the measured rate snaps to a standard rate within 10 %.
  const fps = (totalVideoFrames - 1) / playedSeconds;
  const standard = [...STANDARD_FRAME_RATES]
    .filter((rate) => Math.abs(fps - rate) / rate <= 0.1)
    .sort((a, b) => Math.abs(fps - a) / a - Math.abs(fps - b) / b)[0];
  return Math.min(1 / 10, Math.max(1 / 120, 1 / (standard ?? fps)));
}

const STANDARD_FRAME_RATES = [24, 25, 30, 48, 50, 60, 90, 120, 15, 12, 10] as const;

export function nextPlaybackRate(current: number, direction: -1 | 1): number {
  const rates: readonly number[] = VIDEO_PLAYBACK_RATES;
  const index = rates.indexOf(current);
  const base = index === -1 ? rates.indexOf(1) : index;
  return rates[Math.min(rates.length - 1, Math.max(0, base + direction))] ?? 1;
}

export type MediaViewerKeyAction =
  | "frameBack"
  | "frameForward"
  | "togglePlay"
  | "slower"
  | "faster"
  | "zoomIn"
  | "zoomOut"
  | "resetZoom";

/** Keyboard map; Escape is handled by the dialog itself (it closes the viewer). */
export function mediaViewerKeyAction(key: string, isVideo: boolean): MediaViewerKeyAction | null {
  if (isVideo) {
    if (key === ",") return "frameBack";
    if (key === ".") return "frameForward";
    if (key === " " || key === "k") return "togglePlay";
    if (key === "<") return "slower";
    if (key === ">") return "faster";
    return null;
  }
  if (key === "+" || key === "=") return "zoomIn";
  if (key === "-") return "zoomOut";
  if (key === "0") return "resetZoom";
  return null;
}

/** Whether a source is already local to the app, so reading it for Copy or Save is not a network request. */
export function isLocalMediaSource(source: string): boolean {
  return /^(?:data:|blob:|orvlet-media:|orvlet-artifact:|file:)/iu.test(source);
}
