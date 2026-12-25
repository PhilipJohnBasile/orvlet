// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

export interface StreamingStepSettings {
  /** Fraction of the viewport height (from the top) the response edge must pass before a step happens. */
  triggerFraction: number;
  /** Fraction of the viewport height at which the response edge lands after a step. */
  settleFraction: number;
}

export const DEFAULT_STREAMING_STEP_SETTINGS: StreamingStepSettings = {
  triggerFraction: 0.9,
  settleFraction: 0.6,
};

/** Clamp to a sane band and keep the settle point above the trigger point. */
export function normalizeStreamingStepSettings(value: Partial<StreamingStepSettings>): StreamingStepSettings {
  const clamp = (n: unknown, fallback: number, lo: number, hi: number) =>
    typeof n === "number" && Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
  const trigger = clamp(value.triggerFraction, DEFAULT_STREAMING_STEP_SETTINGS.triggerFraction, 0.5, 0.98);
  const settle = clamp(value.settleFraction, DEFAULT_STREAMING_STEP_SETTINGS.settleFraction, 0.2, 0.9);
  return { triggerFraction: trigger, settleFraction: Math.round(Math.min(settle, trigger - 0.05) * 1000) / 1000 };
}

export interface StreamingStepInput {
  following: boolean;
  /** Response edge (bottom of streamed text) relative to the viewport top, in px. */
  edgeInViewport: number;
  viewportHeight: number;
  settings: StreamingStepSettings;
}

/**
 * Scroll delta (px, positive = scroll down) for one eased step, or 0 to stay still. The transcript does not
 * move while the edge is above the trigger point, so the line being read never creeps; once it passes, one
 * step lands the edge on the settle point.
 */
export function streamingStepDelta(input: StreamingStepInput): number {
  if (!input.following || input.viewportHeight <= 0) return 0;
  const trigger = input.viewportHeight * input.settings.triggerFraction;
  if (input.edgeInViewport <= trigger) return 0;
  return Math.round(input.edgeInViewport - input.viewportHeight * input.settings.settleFraction);
}

/** Eased progress for the short step (easeOutCubic), t in [0, 1]. */
export function easeStep(t: number): number {
  const c = Math.min(1, Math.max(0, t));
  return 1 - Math.pow(1 - c, 3);
}
