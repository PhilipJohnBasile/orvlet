/**
 * Background training that yields to interactive use (specs/train-background-yield-row-2809.md): the
 * pure rules that decide when a job marked `background` may run. The engine's power policy stays the
 * authority for battery and heat; this file adds the user-activity gate and a defensive condition check.
 */

/** A background job starts or resumes only after the Mac has had no input for this long. */
export const BACKGROUND_IDLE_START_SECONDS = 120;
/** Any input within this many seconds counts as the user being active again and pauses the job. */
export const BACKGROUND_ACTIVE_BELOW_SECONDS = 5;

/**
 * Hysteresis over the system idle time. Below `BACKGROUND_ACTIVE_BELOW_SECONDS` the user is active; at or
 * above `BACKGROUND_IDLE_START_SECONDS` they are idle; in between the previous answer stands, so a
 * momentary pause in typing does not resume a job and a stray mouse nudge does not thrash it.
 * An unknown idle time (no sampler, or a failed read) keeps the user "active": a background job never
 * runs on a guess.
 */
export function nextUserActive(previouslyActive: boolean, idleSeconds: number | undefined): boolean {
  if (idleSeconds === undefined || !Number.isFinite(idleSeconds) || idleSeconds < 0) return true;
  if (idleSeconds < BACKGROUND_ACTIVE_BELOW_SECONDS) return true;
  if (idleSeconds >= BACKGROUND_IDLE_START_SECONDS) return false;
  return previouslyActive;
}

export interface BackgroundConditions {
  readonly userActive: boolean;
  readonly idleKnown: boolean;
  readonly engine?: {
    readonly backgroundPaused: boolean;
    readonly reasons: readonly string[];
    readonly conditions?: { readonly thermalState?: number; readonly powerSource?: string; readonly lowPowerMode?: boolean };
  };
}

/** Why a background job must not run now (empty: it may run). Battery and heat hold even in Performance mode. */
export function backgroundHoldReasons(input: BackgroundConditions): string[] {
  const reasons: string[] = [];
  if (input.userActive) reasons.push(input.idleKnown ? "user-active" : "idle-unknown");
  const engine = input.engine;
  if (engine?.backgroundPaused) reasons.push(...engine.reasons);
  if (engine?.conditions?.powerSource === "battery" && !reasons.includes("battery")) reasons.push("battery");
  if ((engine?.conditions?.thermalState ?? 0) >= 2 && !reasons.some((reason) => reason.startsWith("thermal"))) reasons.push("thermal");
  if (engine?.conditions?.lowPowerMode && !reasons.includes("low-power-mode")) reasons.push("low-power-mode");
  return reasons;
}

const REASON_TEXT: Record<string, string> = {
  "user-active": "you are using the Mac",
  "idle-unknown": "the Mac's idle time is unknown",
  battery: "on battery",
  "battery-drain": "high battery drain",
  "thermal": "the Mac is hot",
  "thermal-serious": "the Mac is hot",
  "thermal-critical": "the Mac is very hot",
  "low-power-mode": "Low Power Mode is on",
  quiet: "Quiet mode",
};

/** The Train page line for a job held for these reasons. */
export function backgroundHoldText(reasons: readonly string[]): string {
  const parts = [...new Set(reasons.map((reason) => REASON_TEXT[reason] ?? reason))];
  return `Paused: ${parts.join(", ")}. It resumes from its checkpoint when the Mac is idle, cool and plugged in.`;
}
