// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Zero-dependency 2D SVG character avatar fallback for VRM character files
// (specs/voice-avatar.md, specs/macos-native-preview-and-ui-diet.md).

import { memo, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { checkVoiceAvatarCharacter } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import { avatarPose, type AvatarPose } from "@/lib/voiceAvatarPose.js";
import type { VoiceAvatarSource } from "@/lib/voiceAvatarSource.js";
import {
  VRM_DRIVEN_EXPRESSIONS,
  vrmAvatarFrame,
  type VrmAvatarFrame,
} from "@/lib/voiceAvatarVrm.js";

function characterMouthPath(frame: VrmAvatarFrame): { d: string; filled: boolean } {
  const { aa, ih, ou, happy, sad } = frame.expressions;
  const open = Math.max(aa, ih, ou);
  if (open > 0.05) {
    const halfW = ih >= aa && ih >= ou ? 13 : ou > aa ? 7 : 10;
    const halfH = Math.max(1.8, (ou > aa ? 8 : 10) * open);
    return {
      d: `M${64 - halfW} 82 Q64 ${82 - halfH} ${64 + halfW} 82 Q64 ${82 + halfH * 1.4} ${64 - halfW} 82 Z`,
      filled: true,
    };
  }
  const curve = happy > 0 ? 5.5 : sad > 0 ? -4 : 1.5;
  return {
    d: `M54 82 Q64 ${82 + curve} 74 82`,
    filled: false,
  };
}

function CharacterBustSvg({ frame }: { frame: VrmAvatarFrame }) {
  const { blink, happy, sad, surprised, relaxed } = frame.expressions;
  const eyeRy = blink > 0.5 ? 0.7 : surprised > 0 ? 5.8 : happy > 0 ? 3.4 : 4.6;
  const leftBrow =
    surprised > 0
      ? "M38 44 Q46 38 54 42"
      : sad > 0
        ? "M38 46 L54 41"
        : happy > 0
          ? "M38 45 Q46 40 54 44"
          : "M38 45 L54 45";
  const rightBrow =
    surprised > 0
      ? "M74 42 Q82 38 90 44"
      : sad > 0
        ? "M74 41 L90 46"
        : relaxed > 0
          ? "M74 41 Q82 38 90 43"
          : happy > 0
            ? "M74 44 Q82 40 90 45"
            : "M74 45 L90 45";
  const mouth = characterMouthPath(frame);
  const pitchOffset = (frame.head.pitch * 180) / Math.PI;
  const rollDeg = (-frame.head.roll * 180) / Math.PI;

  return (
    <svg viewBox="0 0 128 128" aria-hidden className="size-full">
      <path
        d="M20 122 C24 98 42 92 64 92 C86 92 104 98 108 122 Z"
        className="fill-surface stroke-border"
        strokeWidth="2"
      />
      <rect x="56" y="82" width="16" height="16" rx="6" className="fill-card stroke-border" strokeWidth="2" />
      <g
        style={{
          transformOrigin: "64px 58px",
          transform: `translateY(${(pitchOffset * 0.45).toFixed(2)}px) rotate(${rollDeg.toFixed(2)}deg)`,
        }}
      >
        <rect x="28" y="20" width="72" height="72" rx="34" className="fill-card stroke-border" strokeWidth="2" />
        <path
          d="M30 48 C32 24 50 16 64 16 C78 16 96 24 98 48 C88 36 76 32 64 32 C52 32 40 36 30 48 Z"
          className="fill-primary"
          opacity="0.18"
        />
        <path d={leftBrow} className="stroke-foreground" strokeWidth="2.5" strokeLinecap="round" fill="none" />
        <path d={rightBrow} className="stroke-foreground" strokeWidth="2.5" strokeLinecap="round" fill="none" />
        <ellipse cx="46" cy="56" rx="4.5" ry={eyeRy} className="fill-foreground" />
        <ellipse cx="82" cy="56" rx="4.5" ry={eyeRy} className="fill-foreground" />
        {happy > 0 ? (
          <>
            <circle cx="37" cy="70" r="4.5" className="fill-primary" opacity="0.25" />
            <circle cx="91" cy="70" r="4.5" className="fill-primary" opacity="0.25" />
          </>
        ) : null}
        <path
          d={mouth.d}
          className={mouth.filled ? "fill-foreground stroke-foreground" : "stroke-foreground"}
          fill={mouth.filled ? undefined : "none"}
          strokeWidth="2.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
    </svg>
  );
}

function VoiceAvatarVrmImpl({
  source,
  bytes,
  reducedMotion,
  onFailed,
  className,
}: {
  source: VoiceAvatarSource;
  bytes: Uint8Array;
  reducedMotion: boolean;
  onFailed(): void;
  className?: string;
}) {
  const state = useSyncExternalStore(source.subscribe, source.get, source.get);
  const validation = useMemo(() => checkVoiceAvatarCharacter(bytes), [bytes]);
  const [clockSec, setClockSec] = useState(0);

  useEffect(() => {
    if (!validation.ok) {
      onFailed();
    }
  }, [onFailed, validation.ok]);

  useEffect(() => {
    if (!validation.ok) return;
    const now = () => (typeof performance !== "undefined" ? performance.now() / 1000 : 0);
    setClockSec(now());
    if (reducedMotion || state.phase !== "speaking" || typeof requestAnimationFrame !== "function") {
      return;
    }
    let rafId: number | null = null;
    const tick = () => {
      setClockSec(now());
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [reducedMotion, state, validation.ok]);

  const pose: AvatarPose = avatarPose(state, clockSec, reducedMotion);
  const frame = vrmAvatarFrame(pose);
  const status = validation.ok ? "loaded" : "failed";
  const label =
    state.phase === "speaking" ? `3D character speaking, ${state.expression}` : "3D character idle";
  const weights = Object.fromEntries(
    VRM_DRIVEN_EXPRESSIONS.map((name) => [
      `data-vrm-expression-${name}`,
      (validation.ok ? frame.expressions[name] : 0).toFixed(2),
    ]),
  );

  return (
    <div
      role="img"
      aria-label={label}
      data-testid="voice-avatar-vrm"
      data-avatar-vrm={status}
      data-avatar-phase={state.phase}
      data-avatar-expression={pose.expression}
      data-avatar-expression-source={state.expressionSource ?? "none"}
      data-avatar-mouth={pose.mouth}
      data-avatar-open={pose.open.toFixed(2)}
      data-avatar-drive={state.drive}
      data-avatar-sentence={state.sentence}
      data-avatar-motion={reducedMotion ? "reduced" : "full"}
      data-avatar-gesture={pose.gesture}
      data-avatar-tilt={pose.tilt.toFixed(1)}
      data-avatar-bob={pose.bob.toFixed(1)}
      {...weights}
      className={cn("size-32 shrink-0 text-foreground", className)}
    >
      {validation.ok ? <CharacterBustSvg frame={frame} /> : null}
    </div>
  );
}

export const VoiceAvatarVrm = memo(VoiceAvatarVrmImpl);
