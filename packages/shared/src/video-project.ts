/**
 * Multi-shot video project model (specs/video-creation.md): runtime-validated schema, whole-frame
 * timeline arithmetic, validation issues, edit operations, revision log and remix. Pure; no I/O.
 */
import { z } from "zod";

export const VIDEO_FPS_VALUES = [24, 25, 30, 48, 50, 60] as const;
export const VIDEO_AUDIO_SAMPLE_RATE = 48_000;
export const VIDEO_MAX_SHOTS = 64;
export const VIDEO_MAX_CUES = 256;
export const VIDEO_MAX_REFERENCES = 32;
export const VIDEO_MAX_REVISIONS = 500;
export const VIDEO_MAX_TOTAL_SECONDS = 600;

const isoTime = z.string().datetime({ offset: true });
const entityId = z.string().regex(/^[a-z]{1,3}[0-9]{1,6}$/u);
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/u);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);

export const videoShotSchema = z
  .object({
    id: entityId,
    prompt: z.string().max(2000),
    color,
    durationFrames: z.number().int().min(1).max(VIDEO_MAX_TOTAL_SECONDS * 60),
    referenceIds: z.array(entityId).max(VIDEO_MAX_REFERENCES),
  })
  .strict();
export type VideoShot = z.infer<typeof videoShotSchema>;

export const videoAudioCueSchema = z
  .object({
    id: entityId,
    shotId: entityId,
    offsetFrames: z.number().int().min(0),
    durationFrames: z.number().int().min(1),
    frequencyHz: z.number().min(50).max(8000),
    gain: z.number().min(0.01).max(1),
    label: z.string().max(120),
  })
  .strict();
export type VideoAudioCue = z.infer<typeof videoAudioCueSchema>;

export const videoReferenceConsentSchema = z
  .object({
    state: z.enum(["granted", "revoked"]),
    providers: z.array(z.string().min(1).max(80)).max(16),
    allowSharedDrafts: z.boolean(),
    allowRemix: z.boolean(),
    grantedAt: isoTime,
    revokedAt: isoTime.optional(),
  })
  .strict();
export type VideoReferenceConsent = z.infer<typeof videoReferenceConsentSchema>;

export const videoReferenceSchema = z
  .object({
    id: entityId,
    label: z.string().trim().min(1).max(120),
    kind: z.enum(["likeness", "object", "style"]),
    sourceName: z.string().min(1).max(260),
    sha256,
    license: z.string().trim().min(1).max(500),
    consent: videoReferenceConsentSchema,
  })
  .strict();
export type VideoReference = z.infer<typeof videoReferenceSchema>;

export const videoRevisionSchema = z
  .object({
    id: entityId,
    parentId: entityId.nullable(),
    createdAt: isoTime,
    operation: z.string().min(1).max(60),
    summary: z.string().min(1).max(300),
    fingerprint: z.string().regex(/^[0-9a-f]{16}$/u),
    snapshot: z.object({ shots: z.array(videoShotSchema), audioCues: z.array(videoAudioCueSchema) }).strict(),
  })
  .strict();
export type VideoRevision = z.infer<typeof videoRevisionSchema>;

export const videoProjectSchema = z
  .object({
    schema: z.literal(1),
    id: z.string().regex(/^[A-Za-z0-9-]{8,64}$/u),
    title: z.string().trim().min(1).max(160),
    fps: z.union([z.literal(24), z.literal(25), z.literal(30), z.literal(48), z.literal(50), z.literal(60)]),
    width: z.number().int().min(16).max(3840).multipleOf(2),
    height: z.number().int().min(16).max(3840).multipleOf(2),
    providerId: z.string().min(1).max(80),
    draftVisibility: z.enum(["private", "shared"]),
    shots: z.array(videoShotSchema).max(VIDEO_MAX_SHOTS),
    audioCues: z.array(videoAudioCueSchema).max(VIDEO_MAX_CUES),
    references: z.array(videoReferenceSchema).max(VIDEO_MAX_REFERENCES),
    revisions: z.array(videoRevisionSchema).min(1).max(VIDEO_MAX_REVISIONS),
    headRevisionId: entityId,
    remixOf: z.object({ projectId: z.string().min(1).max(64), revisionId: entityId }).strict().optional(),
  })
  .strict();
export type VideoProject = z.infer<typeof videoProjectSchema>;

export class VideoProjectError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "VideoProjectError";
  }
}

export interface VideoIssue {
  code: string;
  message: string;
}

// ---------------------------------------------------------------------------------------------
// Timeline

export interface VideoTimelineShot {
  id: string;
  startFrame: number;
  endFrame: number;
  startSeconds: number;
  endSeconds: number;
}
export interface VideoTimelineCue {
  id: string;
  shotId: string;
  startFrame: number;
  endFrame: number;
  startSeconds: number;
  endSeconds: number;
  startSample: number;
  durationSamples: number;
  frequencyHz: number;
  gain: number;
}
export interface VideoTimeline {
  fps: number;
  totalFrames: number;
  totalSeconds: number;
  totalSamples: number;
  shots: VideoTimelineShot[];
  cues: VideoTimelineCue[];
}

/** Absolute timeline from whole-frame durations; shots are laid end to end with no gaps. */
export function computeVideoTimeline(project: Pick<VideoProject, "fps" | "shots" | "audioCues">): VideoTimeline {
  const { fps } = project;
  const samplesPerFrame = VIDEO_AUDIO_SAMPLE_RATE / fps;
  let cursor = 0;
  const shots: VideoTimelineShot[] = [];
  const starts = new Map<string, number>();
  for (const shot of project.shots) {
    starts.set(shot.id, cursor);
    shots.push({
      id: shot.id,
      startFrame: cursor,
      endFrame: cursor + shot.durationFrames,
      startSeconds: cursor / fps,
      endSeconds: (cursor + shot.durationFrames) / fps,
    });
    cursor += shot.durationFrames;
  }
  const cues: VideoTimelineCue[] = [];
  for (const cue of project.audioCues) {
    const base = starts.get(cue.shotId);
    if (base === undefined) continue;
    const startFrame = base + cue.offsetFrames;
    cues.push({
      id: cue.id,
      shotId: cue.shotId,
      startFrame,
      endFrame: startFrame + cue.durationFrames,
      startSeconds: startFrame / fps,
      endSeconds: (startFrame + cue.durationFrames) / fps,
      startSample: startFrame * samplesPerFrame,
      durationSamples: cue.durationFrames * samplesPerFrame,
      frequencyHz: cue.frequencyHz,
      gain: cue.gain,
    });
  }
  return { fps, totalFrames: cursor, totalSeconds: cursor / fps, totalSamples: cursor * samplesPerFrame, shots, cues };
}

/** Identifier of a timeline (FNV-1a 64); it is not a security hash. */
export function videoTimelineFingerprint(project: Pick<VideoProject, "fps" | "width" | "height" | "shots" | "audioCues">): string {
  const text = JSON.stringify([
    project.fps,
    project.width,
    project.height,
    project.shots.map((s) => [s.id, s.color, s.durationFrames, [...s.referenceIds].sort()]),
    project.audioCues.map((c) => [c.id, c.shotId, c.offsetFrames, c.durationFrames, c.frequencyHz, c.gain]),
  ]);
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

/** Converts seconds to whole frames; throws when the value is not an exact number of frames. */
export function secondsToFrames(seconds: number, fps: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) throw new VideoProjectError("invalid-duration", "A duration must be a positive number of seconds.");
  const exact = seconds * fps;
  const frames = Math.round(exact);
  if (Math.abs(exact - frames) > 1e-6 || frames < 1) {
    throw new VideoProjectError("not-whole-frames", `${seconds} s is not a whole number of frames at ${fps} fps (one frame is ${(1 / fps).toFixed(6)} s).`);
  }
  return frames;
}

export function validateVideoProject(project: VideoProject): VideoIssue[] {
  const issues: VideoIssue[] = [];
  const shotIds = new Set<string>();
  const refIds = new Set(project.references.map((r) => r.id));
  const timeline = computeVideoTimeline(project);
  for (const shot of project.shots) {
    if (shotIds.has(shot.id)) issues.push({ code: "duplicate-shot", message: `Shot ${shot.id} appears twice.` });
    shotIds.add(shot.id);
    for (const ref of shot.referenceIds) {
      if (!refIds.has(ref)) issues.push({ code: "unknown-reference", message: `Shot ${shot.id} uses unknown reference ${ref}.` });
    }
  }
  const byId = new Map(project.shots.map((s) => [s.id, s]));
  for (const cue of project.audioCues) {
    const shot = byId.get(cue.shotId);
    if (!shot) {
      issues.push({ code: "cue-orphan", message: `Cue ${cue.id} belongs to missing shot ${cue.shotId}.` });
    } else if (cue.offsetFrames + cue.durationFrames > shot.durationFrames) {
      issues.push({
        code: "cue-past-shot",
        message: `Cue ${cue.id} ends at frame ${cue.offsetFrames + cue.durationFrames} of shot ${shot.id}, which has only ${shot.durationFrames} frames.`,
      });
    }
  }
  if (project.shots.length === 0) issues.push({ code: "no-shots", message: "The project has no shots." });
  if (timeline.totalSeconds > VIDEO_MAX_TOTAL_SECONDS) {
    issues.push({ code: "too-long", message: `The project is ${timeline.totalSeconds.toFixed(2)} s; the limit is ${VIDEO_MAX_TOTAL_SECONDS} s.` });
  }
  if (!project.revisions.some((r) => r.id === project.headRevisionId)) {
    issues.push({ code: "bad-head", message: "The head revision is missing from the revision log." });
  }
  return issues;
}

export interface NewVideoProjectOptions {
  id: string;
  title: string;
  fps: (typeof VIDEO_FPS_VALUES)[number];
  width: number;
  height: number;
  providerId: string;
  now?: Date;
}

export function createVideoProject(options: NewVideoProjectOptions): VideoProject {
  const now = options.now ?? new Date();
  const base: VideoProject = {
    schema: 1,
    id: options.id,
    title: options.title,
    fps: options.fps,
    width: options.width,
    height: options.height,
    providerId: options.providerId,
    draftVisibility: "private",
    shots: [],
    audioCues: [],
    references: [],
    revisions: [
      {
        id: "r1",
        parentId: null,
        createdAt: now.toISOString(),
        operation: "create",
        summary: "Project created",
        fingerprint: videoTimelineFingerprint({ fps: options.fps, width: options.width, height: options.height, shots: [], audioCues: [] }),
        snapshot: { shots: [], audioCues: [] },
      },
    ],
    headRevisionId: "r1",
  };
  return videoProjectSchema.parse(base);
}

/** Parses and validates untrusted project JSON. */
export function parseVideoProject(value: unknown): VideoProject {
  const result = videoProjectSchema.safeParse(value);
  if (!result.success) {
    throw new VideoProjectError("invalid-project", `The video project file is not valid: ${result.error.issues[0]?.path.join(".") ?? ""} ${result.error.issues[0]?.message ?? ""}`.trim());
  }
  return result.data;
}

export function usedReferences(project: VideoProject): VideoReference[] {
  const used = new Set(project.shots.flatMap((s) => s.referenceIds));
  return project.references.filter((r) => used.has(r.id));
}
