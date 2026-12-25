// The voice avatar's pose at one moment (specs/voice-avatar.md, "Face" and "Gestures"): mouth, brows,
// eyes, head sway and each sentence's opening gesture from the avatar state and the clock. Pure, so
// tests read it without animation.
import type { AvatarExpression } from "@/lib/voiceAvatarExpression.js";
import { mouthAt, type MouthShape } from "@/lib/voiceAvatarMouth.js";
import type { AvatarSpeechState } from "@/lib/voiceAvatarSource.js";

/**
 * The head movement in progress: a sentence opens with the gesture of its expression (`nod` happy,
 * `shake` concerned, `tilt` thinking, `lift` surprised), then the head sways (`sway`) with a small
 * beat on loud syllables; `none` when idle or with reduced motion.
 */
export type AvatarGesture = "none" | "sway" | "nod" | "shake" | "tilt" | "lift";

export interface AvatarPose {
  mouth: MouthShape;
  open: number;
  expression: AvatarExpression;
  /** 0 open eyes, 1 closed (a blink). */
  blink: number;
  /** Head tilt in degrees. */
  tilt: number;
  /** Vertical head offset in face units (positive is down: a nod or a beat). */
  bob: number;
  gesture: AvatarGesture;
}

/** A still mouth while speaking without audio to follow (system voice) or with reduced motion. */
const STILL_SPEAKING = { mouth: "open" as const, open: 0.3 };
const BLINK_PERIOD_SECONDS = 4.2;
const BLINK_SECONDS = 0.14;
/** How long each expression's opening gesture lasts, in seconds. */
export const GESTURE_SECONDS: Record<AvatarExpression, number> = { neutral: 0, happy: 1.2, concerned: 1, thinking: Number.POSITIVE_INFINITY, surprised: 0.6 };

/**
 * The head at `t` seconds into a sentence with this expression; `open` (0–1) adds a beat to the sway.
 * The thinking tilt is held for the whole sentence; the others play once and return to the sway.
 */
export function avatarGesture(expression: AvatarExpression, t: number, swayAt: number, open: number): { gesture: AvatarGesture; tilt: number; bob: number } {
  const sway = Math.sin(swayAt * 1.7) * 2;
  const beat = 1.2 * Math.max(0, Math.min(1, open));
  const elapsed = Math.max(0, t);
  if (elapsed < GESTURE_SECONDS[expression]) {
    switch (expression) {
      case "happy":
        // Three nods: down and back every 0.4 s.
        return { gesture: "nod", tilt: sway * 0.5, bob: 3 * Math.sin((Math.PI * elapsed) / 0.4) ** 2 };
      case "concerned":
        // A slow shake that fades out.
        return { gesture: "shake", tilt: 5 * Math.sin((2 * Math.PI * elapsed) / 0.5) * (1 - elapsed / GESTURE_SECONDS.concerned), bob: beat };
      case "thinking":
        // The head eases into a tilt and holds it while the sentence lasts.
        return { gesture: "tilt", tilt: 7 * Math.min(1, elapsed / 0.4) + sway * 0.25, bob: beat };
      case "surprised":
        // A quick lift of the head.
        return { gesture: "lift", tilt: sway * 0.5, bob: -4 * Math.sin((Math.PI * elapsed) / GESTURE_SECONDS.surprised) };
      default:
        break;
    }
  }
  return { gesture: "sway", tilt: sway, bob: beat };
}

export function avatarPose(state: AvatarSpeechState, nowSeconds: number, reducedMotion: boolean): AvatarPose {
  const expression = state.expression;
  const blink = reducedMotion ? 0 : nowSeconds % BLINK_PERIOD_SECONDS < BLINK_SECONDS ? 1 : 0;
  const still = { tilt: 0, bob: 0, gesture: "none" as const };
  if (state.phase === "idle") return { mouth: "rest", open: 0, expression, blink, ...still };
  if (reducedMotion) return { ...STILL_SPEAKING, expression, blink: 0, ...still };
  const intoSentence = state.startedAt === null ? Number.POSITIVE_INFINITY : nowSeconds - state.startedAt;
  // A system voice gives no audio to follow; engine audio still being rendered keeps the mouth at rest.
  const frame = state.drive === "none"
    ? STILL_SPEAKING
    : state.drive === "pending" || !state.track || !state.clock
      ? { mouth: "rest" as const, open: 0 }
      : (() => {
          const at = mouthAt(state.track, state.clock());
          return { mouth: at.shape, open: at.open };
        })();
  const head = avatarGesture(expression, intoSentence, nowSeconds, state.drive === "audio" ? frame.open : 0);
  return { mouth: frame.mouth, open: frame.open, expression, blink, ...head };
}
