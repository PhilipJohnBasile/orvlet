import { z } from "zod";

/**
 * Background training that yields to interactive use (row 2809, specs/model-studio-background-row2809.md).
 * With "only while I am away" on, a running fine-tune pauses once the user touches the Mac (system idle time
 * below the threshold) and resumes from its exact-state checkpoint after the Mac has been idle that long.
 * The engine's own battery/thermal policy still applies on top.
 */
export const BACKGROUND_IDLE_SECONDS_MIN = 2;
export const BACKGROUND_IDLE_SECONDS_MAX = 3600;
export const BACKGROUND_IDLE_SECONDS_DEFAULT = 120;

export const backgroundTrainingSettingsSchema = z.object({
  idleOnly: z.boolean(),
  /** The Mac counts as idle after this many seconds without keyboard, mouse or trackpad input. */
  idleSeconds: z.number().int().min(BACKGROUND_IDLE_SECONDS_MIN).max(BACKGROUND_IDLE_SECONDS_MAX),
});
export type BackgroundTrainingSettings = z.infer<typeof backgroundTrainingSettingsSchema>;

export const DEFAULT_BACKGROUND_TRAINING: BackgroundTrainingSettings = { idleOnly: false, idleSeconds: BACKGROUND_IDLE_SECONDS_DEFAULT };

export interface BackgroundTrainingView extends BackgroundTrainingSettings {
  /** Seconds since the last user input, when the system reports it. */
  readonly idleNow?: number;
  readonly userActive: boolean;
}

/** True when the user is using the Mac: idle-only is on and the idle time is below the threshold. */
export function userIsActive(settings: BackgroundTrainingSettings, idleSeconds: number | undefined): boolean {
  return settings.idleOnly && idleSeconds !== undefined && Number.isFinite(idleSeconds) && idleSeconds < settings.idleSeconds;
}

export const backgroundTrainingRequestSchemas = [
  z.object({ op: z.literal("getBackgroundTraining") }),
  z.object({ op: z.literal("setBackgroundTraining"), settings: backgroundTrainingSettingsSchema }),
] as const;
