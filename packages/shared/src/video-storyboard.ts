/**
 * Video storyboards (specs/video-storyboards-row2643.md, row 2643): pure schemas, 2-minute
 * duration budget validation, continuity-alignment tracking and shot reordering. No I/O.
 */
import { z } from "zod";
import { mediaWorkspaceRefSchema } from "./media-studio.js";

export const VIDEO_STORYBOARD_MAX_TOTAL_SECONDS = 120;
export const VIDEO_STORYBOARD_MIN_SHOT_SECONDS = 1;
export const VIDEO_STORYBOARD_MAX_SHOT_SECONDS = 30;
export const VIDEO_STORYBOARD_DEFAULT_SHOT_SECONDS = 4;
export const VIDEO_STORYBOARD_MAX_SHOTS = 40;
export const VIDEO_STORYBOARD_MAX_STORY_CHARS = 4000;
export const VIDEO_STORYBOARD_FPS_VALUES = [24, 25, 30] as const;
export const LOCAL_SYNTHETIC_STORYBOARD_ROUTE_ID = "orvlet-local-synthetic";

const storyboardIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{6,64}$/u);
const shotIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{2,48}$/u);
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/u);
const relativePathSchema = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .refine((value) => !value.startsWith("/") && !value.split(/[\\/]/u).includes(".."), "Use a path inside the project.");

export const storyboardShotStatusSchema = z.enum(["planned", "generating", "ready", "failed", "canceled"]);
export type StoryboardShotStatus = z.infer<typeof storyboardShotStatusSchema>;

export const storyboardShotContinuitySchema = z
  .object({
    conditionedFromShotId: shotIdSchema.nullable(),
    conditionedFromFramePath: relativePathSchema.nullable(),
    conditionedFromFrameSha256: sha256Schema.nullable(),
  })
  .strict();
export type StoryboardShotContinuity = z.infer<typeof storyboardShotContinuitySchema>;

export const storyboardShotSchema = z
  .object({
    id: shotIdSchema,
    title: z.string().trim().min(1).max(120),
    prompt: z.string().trim().min(1).max(2000),
    durationSeconds: z
      .number()
      .finite()
      .min(VIDEO_STORYBOARD_MIN_SHOT_SECONDS)
      .max(VIDEO_STORYBOARD_MAX_SHOT_SECONDS),
    cameraNote: z.string().trim().max(300),
    continuityNote: z.string().trim().max(400),
    status: storyboardShotStatusSchema,
    clipPath: relativePathSchema.optional(),
    clipSha256: sha256Schema.optional(),
    clipBytes: z.number().int().nonnegative().optional(),
    lastFramePath: relativePathSchema.optional(),
    lastFrameSha256: sha256Schema.optional(),
    continuity: storyboardShotContinuitySchema,
    error: z.string().max(1000).optional(),
    generatedAt: z.string().max(64).optional(),
  })
  .strict();
export type StoryboardShot = z.infer<typeof storyboardShotSchema>;

export const storyboardFinalClipSchema = z
  .object({
    path: relativePathSchema,
    provenancePath: relativePathSchema,
    sha256: sha256Schema,
    bytes: z.number().int().positive(),
    durationSeconds: z.number().finite().positive().max(VIDEO_STORYBOARD_MAX_TOTAL_SECONDS + 0.5),
    frames: z.number().int().positive(),
    width: z.number().int().min(64).max(3840),
    height: z.number().int().min(64).max(3840),
    fps: z.number().int().min(1).max(60),
    shotOrder: z.array(shotIdSchema).min(1).max(VIDEO_STORYBOARD_MAX_SHOTS),
    shotClipSha256s: z.array(sha256Schema).min(1).max(VIDEO_STORYBOARD_MAX_SHOTS),
    renderedAt: z.string().max(64),
  })
  .strict();
export type StoryboardFinalClip = z.infer<typeof storyboardFinalClipSchema>;

export const storyboardStatusSchema = z.enum(["draft", "generating", "joining", "ready", "failed", "canceled"]);
export type StoryboardStatus = z.infer<typeof storyboardStatusSchema>;

export const videoStoryboardSchema = z
  .object({
    schema: z.literal(1),
    id: storyboardIdSchema,
    workspaceIdentity: z.string().min(1).max(4096),
    title: z.string().trim().min(1).max(160),
    story: z.string().trim().min(1).max(VIDEO_STORYBOARD_MAX_STORY_CHARS),
    width: z.number().int().min(64).max(1920).multipleOf(2),
    height: z.number().int().min(64).max(1920).multipleOf(2),
    fps: z.union([z.literal(24), z.literal(25), z.literal(30)]),
    routeId: z.string().min(1).max(200),
    plannerSource: z.enum(["model", "deterministic"]),
    plannerModel: z.string().max(256).optional(),
    plannerNote: z.string().max(500).optional(),
    status: storyboardStatusSchema,
    activeShotId: shotIdSchema.optional(),
    progressMessage: z.string().max(400).optional(),
    shots: z.array(storyboardShotSchema).min(1).max(VIDEO_STORYBOARD_MAX_SHOTS),
    finalClip: storyboardFinalClipSchema.optional(),
    error: z.string().max(1000).optional(),
    createdAt: z.string().max(64),
    updatedAt: z.string().max(64),
  })
  .strict();
export type VideoStoryboard = z.infer<typeof videoStoryboardSchema>;

export const storyboardRefSchema = z
  .object({ workspace: mediaWorkspaceRefSchema, storyboardId: storyboardIdSchema })
  .strict();
export type StoryboardRef = z.infer<typeof storyboardRefSchema>;

export const storyboardPlanRequestSchema = z
  .object({
    workspace: mediaWorkspaceRefSchema,
    story: z.string().trim().min(1).max(VIDEO_STORYBOARD_MAX_STORY_CHARS),
    title: z.string().trim().min(1).max(160).optional(),
    routeId: z.string().min(1).max(200).optional(),
    plannerModel: z.string().trim().min(1).max(256).optional(),
    targetDurationSeconds: z
      .number()
      .finite()
      .min(VIDEO_STORYBOARD_MIN_SHOT_SECONDS)
      .max(VIDEO_STORYBOARD_MAX_TOTAL_SECONDS)
      .optional(),
    maxShotSeconds: z
      .number()
      .finite()
      .min(VIDEO_STORYBOARD_MIN_SHOT_SECONDS)
      .max(VIDEO_STORYBOARD_MAX_SHOT_SECONDS)
      .optional(),
    shotCount: z.number().int().min(1).max(VIDEO_STORYBOARD_MAX_SHOTS).optional(),
    width: z.number().int().min(64).max(1920).multipleOf(2).optional(),
    height: z.number().int().min(64).max(1920).multipleOf(2).optional(),
    fps: z.union([z.literal(24), z.literal(25), z.literal(30)]).optional(),
  })
  .strict();
export type StoryboardPlanRequest = z.infer<typeof storyboardPlanRequestSchema>;

export const storyboardShotEditSchema = z
  .object({
    id: shotIdSchema,
    title: z.string().trim().min(1).max(120),
    prompt: z.string().trim().min(1).max(2000),
    durationSeconds: z
      .number()
      .finite()
      .min(VIDEO_STORYBOARD_MIN_SHOT_SECONDS)
      .max(VIDEO_STORYBOARD_MAX_SHOT_SECONDS),
    cameraNote: z.string().trim().max(300),
    continuityNote: z.string().trim().max(400),
  })
  .strict();
export type StoryboardShotEdit = z.infer<typeof storyboardShotEditSchema>;

export const storyboardUpdateShotsRequestSchema = z
  .object({
    workspace: mediaWorkspaceRefSchema,
    storyboardId: storyboardIdSchema,
    title: z.string().trim().min(1).max(160).optional(),
    routeId: z.string().min(1).max(200).optional(),
    shots: z.array(storyboardShotEditSchema).min(1).max(VIDEO_STORYBOARD_MAX_SHOTS),
  })
  .strict();
export type StoryboardUpdateShotsRequest = z.infer<typeof storyboardUpdateShotsRequestSchema>;

export const storyboardGenerateRequestSchema = z
  .object({
    workspace: mediaWorkspaceRefSchema,
    storyboardId: storyboardIdSchema,
    routeId: z.string().min(1).max(200).optional(),
    shotId: shotIdSchema.optional(),
    cascade: z.boolean().optional(),
    initialFramePath: relativePathSchema.optional(),
    seedBase: z.number().int().min(0).max(2_147_483_000).optional(),
  })
  .strict();
export type StoryboardGenerateRequest = z.infer<typeof storyboardGenerateRequestSchema>;

export const storyboardJoinRequestSchema = z
  .object({ workspace: mediaWorkspaceRefSchema, storyboardId: storyboardIdSchema })
  .strict();
export type StoryboardJoinRequest = z.infer<typeof storyboardJoinRequestSchema>;

export interface StoryboardValidationIssue {
  code:
    | "no-shots"
    | "too-many-shots"
    | "duplicate-shot-id"
    | "empty-prompt"
    | "invalid-duration"
    | "shot-too-long"
    | "duration-cap-exceeded";
  message: string;
  shotId?: string;
}

export function roundDurationSeconds(value: number): number {
  return Math.round(value * 10) / 10;
}

export function storyboardTotalDurationSeconds(shots: readonly Pick<StoryboardShot, "durationSeconds">[]): number {
  return roundDurationSeconds(shots.reduce((sum, shot) => sum + shot.durationSeconds, 0));
}

export function formatStoryboardDuration(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(safe / 60);
  const remainder = safe % 60;
  return `${minutes}:${String(remainder).padStart(2, "0")}`;
}

export function validateStoryboardShots(
  shots: readonly Pick<StoryboardShot, "id" | "prompt" | "durationSeconds">[],
  options: { maxTotalSeconds?: number; maxShotSeconds?: number } = {},
): StoryboardValidationIssue[] {
  const maxTotal = Math.min(VIDEO_STORYBOARD_MAX_TOTAL_SECONDS, options.maxTotalSeconds ?? VIDEO_STORYBOARD_MAX_TOTAL_SECONDS);
  const maxShot = Math.min(VIDEO_STORYBOARD_MAX_SHOT_SECONDS, options.maxShotSeconds ?? VIDEO_STORYBOARD_MAX_SHOT_SECONDS);
  const issues: StoryboardValidationIssue[] = [];
  if (shots.length === 0) {
    issues.push({ code: "no-shots", message: "A storyboard needs at least one shot." });
    return issues;
  }
  if (shots.length > VIDEO_STORYBOARD_MAX_SHOTS) {
    issues.push({ code: "too-many-shots", message: `A storyboard supports at most ${VIDEO_STORYBOARD_MAX_SHOTS} shots.` });
  }
  const seen = new Set<string>();
  for (const shot of shots) {
    if (seen.has(shot.id)) {
      issues.push({ code: "duplicate-shot-id", shotId: shot.id, message: `Shot ${shot.id} is repeated.` });
    }
    seen.add(shot.id);
    if (!shot.prompt.trim()) {
      issues.push({ code: "empty-prompt", shotId: shot.id, message: `Shot ${shot.id} needs a visual prompt.` });
    }
    if (!Number.isFinite(shot.durationSeconds) || shot.durationSeconds < VIDEO_STORYBOARD_MIN_SHOT_SECONDS) {
      issues.push({
        code: "invalid-duration",
        shotId: shot.id,
        message: `Shot ${shot.id} must be at least ${VIDEO_STORYBOARD_MIN_SHOT_SECONDS} s.`,
      });
    } else if (shot.durationSeconds > maxShot + 1e-6) {
      issues.push({
        code: "shot-too-long",
        shotId: shot.id,
        message: `Shot ${shot.id} is ${shot.durationSeconds} s; the maximum per shot is ${maxShot} s.`,
      });
    }
  }
  const total = storyboardTotalDurationSeconds(shots);
  if (total > maxTotal + 1e-6) {
    issues.push({
      code: "duration-cap-exceeded",
      message: `Total storyboard duration is ${total.toFixed(1)} s (${formatStoryboardDuration(total)}), exceeding the ${maxTotal} s (${formatStoryboardDuration(maxTotal)}) limit.`,
    });
  }
  return issues;
}

/** Reorders shots immutably without discarding already-generated clips or last frames. */
export function reorderStoryboardShots<T>(shots: readonly T[], fromIndex: number, toIndex: number): T[] {
  if (fromIndex < 0 || fromIndex >= shots.length || toIndex < 0 || toIndex >= shots.length || fromIndex === toIndex) {
    return [...shots];
  }
  const next = [...shots];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved!);
  return next;
}

export function moveStoryboardShot<T extends { id: string }>(shots: readonly T[], shotId: string, toIndex: number): T[] {
  const fromIndex = shots.findIndex((shot) => shot.id === shotId);
  if (fromIndex < 0) return [...shots];
  return reorderStoryboardShots(shots, fromIndex, Math.max(0, Math.min(shots.length - 1, toIndex)));
}

/** True when a generated shot's recorded conditioning frame matches its current immediate predecessor. */
export function isShotContinuityAligned(shots: readonly StoryboardShot[], index: number): boolean {
  const shot = shots[index];
  if (!shot || shot.status !== "ready") return true;
  if (index === 0) return shot.continuity.conditionedFromShotId === null;
  const previous = shots[index - 1];
  if (!previous) return true;
  if (shot.continuity.conditionedFromShotId !== previous.id) return false;
  if (previous.lastFrameSha256 && shot.continuity.conditionedFromFrameSha256 !== previous.lastFrameSha256) return false;
  return true;
}

/** True when a rendered final clip no longer matches the current shot order or generated clip hashes. */
export function isFinalClipStale(storyboard: Pick<VideoStoryboard, "shots" | "finalClip">): boolean {
  const clip = storyboard.finalClip;
  if (!clip) return false;
  const currentIds = storyboard.shots.map((shot) => shot.id);
  if (clip.shotOrder.length !== currentIds.length) return true;
  for (let i = 0; i < currentIds.length; i += 1) {
    if (clip.shotOrder[i] !== currentIds[i]) return true;
    const sha = storyboard.shots[i]?.clipSha256;
    if (!sha || clip.shotClipSha256s[i] !== sha) return true;
  }
  return false;
}

export function createInitialStoryboardShots(
  planned: readonly Pick<StoryboardShot, "id" | "title" | "prompt" | "durationSeconds" | "cameraNote" | "continuityNote">[],
): StoryboardShot[] {
  return planned.map((shot) =>
    storyboardShotSchema.parse({
      ...shot,
      status: "planned",
      continuity: {
        conditionedFromShotId: null,
        conditionedFromFramePath: null,
        conditionedFromFrameSha256: null,
      },
    }),
  );
}
