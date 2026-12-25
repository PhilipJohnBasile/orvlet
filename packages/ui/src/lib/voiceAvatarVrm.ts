// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure pose-to-expression and head-rotation mapping for voice character avatars
// (specs/voice-avatar.md, specs/macos-native-preview-and-ui-diet.md).

import type { AvatarExpression } from "@/lib/voiceAvatarExpression.js";
import type { AvatarPose } from "@/lib/voiceAvatarPose.js";

/** VRM 1.0 preset expression names Orvlet drives from the voice avatar pose. */
export const VRM_DRIVEN_EXPRESSIONS = [
  "aa",
  "ih",
  "ou",
  "happy",
  "sad",
  "surprised",
  "relaxed",
  "neutral",
  "blink",
] as const;
export type VrmDrivenExpression = (typeof VRM_DRIVEN_EXPRESSIONS)[number];

export interface VrmAvatarFrame {
  expressions: Record<VrmDrivenExpression, number>;
  /** Head rotation in radians: pitch (x, positive looks down) and roll (z). */
  head: { pitch: number; roll: number };
}

const EMOTION: Record<AvatarExpression, VrmDrivenExpression> = {
  neutral: "neutral",
  happy: "happy",
  concerned: "sad",
  surprised: "surprised",
  thinking: "relaxed",
};

const DEGREES = Math.PI / 180;

export function vrmAvatarFrame(pose: AvatarPose): VrmAvatarFrame {
  const expressions = Object.fromEntries(
    VRM_DRIVEN_EXPRESSIONS.map((name) => [name, 0]),
  ) as Record<VrmDrivenExpression, number>;
  const open = Math.max(0, Math.min(1, pose.open));
  if (pose.mouth === "open") expressions.aa = open;
  else if (pose.mouth === "wide") expressions.ih = open;
  else if (pose.mouth === "round") expressions.ou = open;
  // An emotion at 0.7 weight keeps a speaking mouth readable while blending visemes over emotions.
  expressions[EMOTION[pose.expression]] = pose.expression === "neutral" ? 0 : 0.7;
  expressions.blink = pose.blink;
  // Bob pitches the head ~2.5 degrees per unit; tilt rolls the head.
  return {
    expressions,
    head: {
      pitch: pose.bob ? pose.bob * 2.5 * DEGREES : 0,
      roll: pose.tilt ? -pose.tilt * DEGREES : 0,
    },
  };
}
