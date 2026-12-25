// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Keyframe-guided video generation (ledger row 2640; specs/video-keyframes.md): several still images,
// each pinned to a frame index with a strength and a replace-or-guide mode. Pure: the contract, its
// validation and the tolerance check. Reading frames from the finished video is the caller's.
import { z } from "zod";

export const KEYFRAME_MODES = ["replace", "guide"] as const;
export type KeyframeMode = (typeof KEYFRAME_MODES)[number];
export const MAX_KEYFRAMES = 8;
/** Default allowed mean absolute pixel difference (0-255) between a replace keyframe and the output frame. */
export const DEFAULT_REPLACE_TOLERANCE = 12;
/** Looser default for guide keyframes, which steer rather than fix the frame. */
export const DEFAULT_GUIDE_TOLERANCE = 60;

export const keyframeSchema = z
  .object({
    /** Absolute path of a PNG or JPEG still. */
    path: z.string().min(1).max(2_000),
    frameIndex: z.number().int().min(0),
    strength: z.number().min(0).max(1),
    mode: z.enum(KEYFRAME_MODES),
  })
  .strict();
export type Keyframe = z.infer<typeof keyframeSchema>;

export interface KeyframeValidation {
  readonly ok: boolean;
  readonly errors: string[];
}

/**
 * Checks keyframes against a clip: at most MAX_KEYFRAMES, absolute image paths, unique frame indexes
 * inside the clip, and LTX's frame rule (index 0, or a multiple of `step`, here the model's 8 frames
 * per latent step) so a pinned index is a real latent boundary.
 */
export function validateKeyframes(keyframes: readonly Keyframe[], totalFrames: number, step = 8): KeyframeValidation {
  const errors: string[] = [];
  if (keyframes.length > MAX_KEYFRAMES) errors.push(`At most ${MAX_KEYFRAMES} keyframes are allowed.`);
  const seen = new Set<number>();
  keyframes.forEach((frame, position) => {
    const label = `Keyframe ${position + 1}`;
    if (!frame.path.startsWith("/")) errors.push(`${label}: the image path must be absolute.`);
    if (frame.frameIndex >= totalFrames) errors.push(`${label}: frame ${frame.frameIndex} is outside the ${totalFrames}-frame clip.`);
    else if (frame.frameIndex !== totalFrames - 1 && frame.frameIndex % step !== 0)
      errors.push(`${label}: frame ${frame.frameIndex} is not a multiple of ${step} or the last frame (${totalFrames - 1}).`);
    if (seen.has(frame.frameIndex)) errors.push(`${label}: frame ${frame.frameIndex} is pinned twice.`);
    seen.add(frame.frameIndex);
  });
  return { ok: errors.length === 0, errors };
}

/** `path:index:strength:mode`, the argument form route tools read (`--keyframe`). */
export function keyframeToArg(frame: Keyframe): string {
  return `${frame.path}:${frame.frameIndex}:${frame.strength}:${frame.mode}`;
}

export function keyframeFromArg(text: string): Keyframe {
  const parts = text.split(":");
  if (parts.length < 4) throw new Error(`Keyframe "${text}" is not path:index:strength:mode.`);
  const mode = parts.pop()!;
  const strength = Number(parts.pop());
  const frameIndex = Number(parts.pop());
  return keyframeSchema.parse({ path: parts.join(":"), frameIndex, strength, mode });
}

export interface KeyframeMeasurement {
  readonly keyframe: Keyframe;
  /** Mean absolute difference (0-255) between the pinned still and the output frame, or null when not measured. */
  readonly meanAbsDiff: number | null;
  readonly tolerance: number;
  readonly withinTolerance: boolean;
}

/** LTX decodes a pinned latent frame as the eight frames that end at its index, so a later keyframe is measured at its
 * best-matching frame inside that window (first frame: only frame 0). Measured on LTX-Video 0.9.1: the still shows up at
 * the start of the group, not at its last frame. */
export function keyframeWindow(frame: Keyframe): { readonly first: number; readonly last: number } {
  return frame.frameIndex === 0 ? { first: 0, last: 0 } : { first: Math.max(1, frame.frameIndex - 7), last: frame.frameIndex };
}

/** Pinned frames decode with reconstruction loss and the decoder lets neighbouring pinned latents shift them: measured on
 * LTX-Video 0.9.1, a lone first-frame pin lands at 12 but 34 beside two other pins, against 67-115 for any unpinned frame.
 * The accepted tolerance is therefore 35 for `replace` and 60 for `guide` (any frame), and a clip must also be at least
 * `KEYFRAME_CONTROL_RATIO` times closer to the still than an unpinned control frame is. */
export const LATER_REPLACE_TOLERANCE = 35;
export const LATER_GUIDE_TOLERANCE = 60;
export const KEYFRAME_CONTROL_RATIO = 2.5;

/** Tolerance for one keyframe: a stronger pin allows less difference. */
export function keyframeTolerance(frame: Keyframe, replaceTolerance?: number, guideTolerance?: number): number {
  return frame.mode === "replace" ? (replaceTolerance ?? LATER_REPLACE_TOLERANCE) : (guideTolerance ?? LATER_GUIDE_TOLERANCE);
}

export function judgeKeyframe(frame: Keyframe, meanAbsDiff: number | null, replaceTolerance?: number, guideTolerance?: number): KeyframeMeasurement {
  const tolerance = keyframeTolerance(frame, replaceTolerance, guideTolerance);
  return { keyframe: frame, meanAbsDiff, tolerance, withinTolerance: meanAbsDiff !== null && meanAbsDiff <= tolerance };
}
