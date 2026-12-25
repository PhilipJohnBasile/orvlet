/**
 * The voice avatar (specs/voice-avatar.md): an original 2D face drawn in SVG that moves its mouth with
 * the synthesized speech, shows each sentence's expression and rests when speech stops or the user
 * talks over it. Bundled art only; nothing is downloaded. With reduced motion the face does not
 * blink or sway and the mouth holds one speaking shape instead of following the audio.
 */
import { memo, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { cn } from "@/components/lib/utils.js";
import type { AvatarExpression } from "@/lib/voiceAvatarExpression.js";
import type { MouthShape } from "@/lib/voiceAvatarMouth.js";
import { avatarPose, type AvatarPose } from "@/lib/voiceAvatarPose.js";
import type { VoiceAvatarSource } from "@/lib/voiceAvatarSource.js";

/** OS reduce-motion or Orvlet's own setting (`html[data-reduce-motion="reduce"]`). */
export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const read = () => setReduced(Boolean(media?.matches) || document.documentElement.dataset.reduceMotion === "reduce");
    read();
    media?.addEventListener?.("change", read);
    const observer = new MutationObserver(read);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-reduce-motion"] });
    return () => {
      media?.removeEventListener?.("change", read);
      observer.disconnect();
    };
  }, []);
  return reduced;
}

const BROWS: Record<AvatarExpression, { left: string; right: string }> = {
  neutral: { left: "M30 40 L48 40", right: "M72 40 L90 40" },
  happy: { left: "M30 40 Q39 33 48 38", right: "M72 38 Q81 33 90 40" },
  concerned: { left: "M30 41 L48 35", right: "M72 35 L90 41" },
  surprised: { left: "M30 33 Q39 26 48 31", right: "M72 31 Q81 26 90 33" },
  thinking: { left: "M30 41 L48 41", right: "M72 34 Q81 30 90 36" },
};

/** The mouth outline for a shape and openness, centred at (60, 84). */
function mouthPath(shape: MouthShape, open: number, expression: AvatarExpression): string {
  if (shape === "rest" || shape === "closed") {
    const curve = expression === "happy" ? 6 : expression === "concerned" ? -4 : expression === "surprised" ? 0 : 2;
    const half = shape === "closed" ? 9 : 11;
    return `M${60 - half} 84 Q60 ${84 + curve} ${60 + half} 84`;
  }
  const [halfWidth, maxHalfHeight] = shape === "wide" ? [14, 6] : shape === "round" ? [7, 9] : [11, 11];
  const halfHeight = Math.max(1.5, maxHalfHeight * open);
  return `M${60 - halfWidth} 84 Q60 ${84 - halfHeight} ${60 + halfWidth} 84 Q60 ${84 + halfHeight * 1.6} ${60 - halfWidth} 84 Z`;
}

function Face({ pose }: { pose: AvatarPose }) {
  const brows = BROWS[pose.expression];
  const eyeHeight = pose.blink ? 0.6 : pose.expression === "surprised" ? 6 : pose.expression === "happy" ? 3.5 : 5;
  const mouthOpen = pose.mouth !== "rest" && pose.mouth !== "closed";
  return (
    <svg viewBox="0 0 120 120" aria-hidden className="size-full" style={{ transform: `translateY(${(pose.bob * 64 / 120).toFixed(2)}px) rotate(${pose.tilt.toFixed(2)}deg)` }}>
      <circle cx="60" cy="62" r="48" className="fill-surface stroke-border" strokeWidth="2" />
      <ellipse cx="22" cy="60" rx="5" ry="9" className="fill-surface stroke-border" strokeWidth="2" />
      <ellipse cx="98" cy="60" rx="5" ry="9" className="fill-surface stroke-border" strokeWidth="2" />
      <path d={brows.left} className="stroke-foreground" strokeWidth="3" strokeLinecap="round" fill="none" />
      <path d={brows.right} className="stroke-foreground" strokeWidth="3" strokeLinecap="round" fill="none" />
      <ellipse cx="39" cy="54" rx="5" ry={eyeHeight} className="fill-foreground" />
      <ellipse cx="81" cy="54" rx="5" ry={eyeHeight} className="fill-foreground" />
      {pose.expression === "happy" ? (
        <>
          <circle cx="30" cy="72" r="5" className="fill-primary" opacity="0.25" />
          <circle cx="90" cy="72" r="5" className="fill-primary" opacity="0.25" />
        </>
      ) : null}
      <path
        d={mouthPath(pose.mouth, pose.open, pose.expression)}
        className={mouthOpen ? "fill-foreground stroke-foreground" : "stroke-foreground"}
        fill={mouthOpen ? undefined : "none"}
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function VoiceAvatarImpl({ source, className }: { source: VoiceAvatarSource; className?: string }) {
  const state = useSyncExternalStore(source.subscribe, source.get, source.get);
  const reduced = useReducedMotion();
  const [pose, setPose] = useState<AvatarPose>(() => avatarPose(state, 0, reduced));
  const frameRef = useRef<number | null>(null);
  useEffect(() => {
    const now = () => performance.now() / 1000;
    setPose(avatarPose(source.get(), now(), reduced));
    // Reduced motion: the pose changes only when the state does (no animation loop).
    if (reduced || typeof requestAnimationFrame !== "function") return;
    const tick = () => {
      setPose(avatarPose(source.get(), now(), false));
      frameRef.current = requestAnimationFrame(tick);
    };
    frameRef.current = requestAnimationFrame(tick);
    return () => {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    };
  }, [reduced, source, state]);
  const label =
    state.phase === "speaking" ? `Avatar speaking, ${state.expression}` : "Avatar idle";
  return (
    <div
      role="img"
      aria-label={label}
      data-testid="voice-avatar"
      data-avatar-phase={state.phase}
      data-avatar-expression={pose.expression}
      data-avatar-expression-source={state.expressionSource ?? "none"}
      data-avatar-mouth={pose.mouth}
      data-avatar-open={pose.open.toFixed(2)}
      data-avatar-drive={state.drive}
      data-avatar-sentence={state.sentence}
      data-avatar-motion={reduced ? "reduced" : "full"}
      data-avatar-gesture={pose.gesture}
      data-avatar-tilt={pose.tilt.toFixed(1)}
      data-avatar-bob={pose.bob.toFixed(1)}
      className={cn("size-16 shrink-0 text-foreground", className)}
    >
      <Face pose={pose} />
    </div>
  );
}

export const VoiceAvatar = memo(VoiceAvatarImpl);

const PREFERENCE_KEY = "orvlet.voiceAvatar";

/** Whether this window shows the avatar in voice mode (a per-window preference, off by default). */
export function useVoiceAvatarPreference(): { enabled: boolean; toggle(): void } {
  const [enabled, setEnabled] = useState(() => {
    try {
      return window.localStorage.getItem(PREFERENCE_KEY) === "on";
    } catch {
      return false;
    }
  });
  return {
    enabled,
    toggle: () =>
      setEnabled((current) => {
        const next = !current;
        try {
          window.localStorage.setItem(PREFERENCE_KEY, next ? "on" : "off");
        } catch {
          // The preference then lasts until the window closes.
        }
        return next;
      }),
  };
}
