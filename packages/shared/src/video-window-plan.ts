// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Long single-shot video in overlapping windows (specs/video-long-windows.md, row 1634). Pure: the
// plan of a clip longer than one model window, and where every output frame comes from. Each window
// after the first is conditioned on the last `overlapFrames` frames of the previous one, so its own
// first `overlapFrames` frames re-create that overlap; the last `blendFrames` of the overlap are
// crossfaded from the previous window to the new one (0 is a hard cut at the end of the overlap).
import { z } from "zod";

export const MAX_VIDEO_WINDOWS = 24;

export const windowPlanRequestSchema = z
  .object({
    /** Frames of the finished clip. */
    totalFrames: z.number().int().min(2).max(24 * 600),
    /** Frames one model run makes (for LTX-Video a multiple of 8 plus 1). */
    windowFrames: z.number().int().min(2).max(1_025),
    /** Frames of the previous window that condition the next one. */
    overlapFrames: z.number().int().min(1).max(1_024),
    /** Frames crossfaded at each seam; at most the overlap. 0 is a hard cut. */
    blendFrames: z.number().int().min(0).max(1_024),
    /** When set, window and overlap frame counts must be `frameStep * k + 1` (LTX-Video: 8). */
    frameStep: z.number().int().min(1).max(64).optional(),
  })
  .strict();
export type WindowPlanRequest = z.infer<typeof windowPlanRequestSchema>;

export interface PlannedWindow {
  index: number;
  /** Frames the model makes for this window. */
  frames: number;
  /** Frames of the previous window that condition this one (0 for the first). */
  conditionFrames: number;
  /** Output position of this window's first frame (its first frames re-create the overlap). */
  startFrame: number;
  /** Frames of this window that reach the output (the last window may be cut). */
  usedFrames: number;
}

export interface PlannedSeam {
  /** The window that ends at this seam. */
  after: number;
  /** First output frame of the overlap. */
  overlapStart: number;
  overlapFrames: number;
  /** First output frame of the crossfade (overlapStart + overlap - blend). */
  blendStart: number;
  blendFrames: number;
}

export interface WindowPlan {
  totalFrames: number;
  windowFrames: number;
  overlapFrames: number;
  blendFrames: number;
  windows: PlannedWindow[];
  seams: PlannedSeam[];
}

export class WindowPlanError extends Error {
  constructor(
    readonly code: "invalid-plan" | "too-many-windows",
    message: string,
  ) {
    super(message);
  }
}

function stepOk(frames: number, step: number | undefined): boolean {
  return step === undefined || (frames - 1) % step === 0;
}

/** Plans the windows for one long clip; a clip that fits in one window is a one-window plan. */
export function planVideoWindows(input: WindowPlanRequest): WindowPlan {
  const parsed = windowPlanRequestSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new WindowPlanError("invalid-plan", `${issue?.path.join(".") || "plan"}: ${issue?.message ?? "invalid"}`);
  }
  const { totalFrames, windowFrames, overlapFrames, blendFrames, frameStep } = parsed.data;
  if (overlapFrames >= windowFrames) throw new WindowPlanError("invalid-plan", "The overlap must be shorter than a window.");
  if (overlapFrames * 2 > windowFrames) throw new WindowPlanError("invalid-plan", "The overlap can be at most half a window, so only neighbouring windows overlap.");
  if (blendFrames > overlapFrames) throw new WindowPlanError("invalid-plan", "The crossfade cannot be longer than the overlap.");
  if (!stepOk(windowFrames, frameStep) || !stepOk(overlapFrames, frameStep)) {
    throw new WindowPlanError("invalid-plan", `Window and overlap frames must be ${frameStep}k+1 for this model.`);
  }
  const advance = windowFrames - overlapFrames;
  const count = totalFrames <= windowFrames ? 1 : 1 + Math.ceil((totalFrames - windowFrames) / advance);
  if (count > MAX_VIDEO_WINDOWS) {
    throw new WindowPlanError("too-many-windows", `The clip needs ${count} windows; at most ${MAX_VIDEO_WINDOWS} are allowed.`);
  }
  const windows: PlannedWindow[] = [];
  const seams: PlannedSeam[] = [];
  for (let index = 0; index < count; index += 1) {
    const startFrame = index * advance;
    const frames = count === 1 ? Math.max(1, Math.min(windowFrames, totalFrames)) : windowFrames;
    windows.push({
      index,
      frames: count === 1 ? snapUp(frames, frameStep, windowFrames) : frames,
      conditionFrames: index === 0 ? 0 : overlapFrames,
      startFrame,
      usedFrames: Math.min(frames, totalFrames - startFrame),
    });
    if (index > 0) {
      const overlapStart = startFrame;
      seams.push({ after: index - 1, overlapStart, overlapFrames, blendStart: overlapStart + overlapFrames - blendFrames, blendFrames });
    }
  }
  return { totalFrames, windowFrames, overlapFrames, blendFrames, windows, seams };
}

/** A one-window clip still runs the model at a frame count it accepts; the output is cut. */
function snapUp(frames: number, step: number | undefined, max: number): number {
  if (step === undefined) return frames;
  return Math.min(max, step * Math.ceil((frames - 1) / step) + 1);
}

/**
 * Where output frame `frame` comes from: one window's frame, or a crossfade of the previous window's
 * frame (weight 1 - `weight`) and the next window's frame (`weight`). Linear weights j/(B+1), so the
 * first blended frame already moves toward the new window and the last does not reach it fully.
 */
export type FrameSource =
  | { kind: "window"; window: number; frame: number }
  | { kind: "blend"; from: { window: number; frame: number }; to: { window: number; frame: number }; weight: number };

export function frameSource(plan: WindowPlan, frame: number): FrameSource {
  if (!Number.isInteger(frame) || frame < 0 || frame >= plan.totalFrames) throw new RangeError(`frame ${frame} is outside the clip`);
  // The latest window that has started at or before this frame, unless the frame is still inside the
  // overlap before the crossfade, where the previous window keeps it.
  for (let index = plan.windows.length - 1; index >= 0; index -= 1) {
    const window = plan.windows[index]!;
    if (frame < window.startFrame) continue;
    if (index === 0) return { kind: "window", window: 0, frame };
    const seam = plan.seams[index - 1]!;
    const previous = plan.windows[index - 1]!;
    const local = frame - window.startFrame;
    if (frame < seam.blendStart) return { kind: "window", window: index - 1, frame: frame - previous.startFrame };
    if (frame < seam.overlapStart + seam.overlapFrames) {
      const j = frame - seam.blendStart + 1;
      return { kind: "blend", from: { window: index - 1, frame: frame - previous.startFrame }, to: { window: index, frame: local }, weight: j / (seam.blendFrames + 1) };
    }
    return { kind: "window", window: index, frame: local };
  }
  return { kind: "window", window: 0, frame };
}
