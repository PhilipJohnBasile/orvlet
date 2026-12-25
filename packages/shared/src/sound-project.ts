/** Sound project schema and timeline rules (specs/sound-timeline.md "Project"). Pure. */
import { z } from "zod";
import { SOUND_LOOP_SEAM_LIMIT } from "./sound-synth.js";
import { SOUND_SAMPLE_RATES } from "./sound-wav.js";

export const SOUND_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;
export const SOUND_MAX_CLIP_SECONDS = 3600;
const id = z.string().regex(SOUND_ID_PATTERN);
const sha = z.string().regex(/^[0-9a-f]{64}$/u);
const time = z.string().datetime({ offset: true });
const seconds = z.number().finite().min(0);

export const soundAssetSchema = z
  .object({
    id,
    file: z.string().regex(/^assets\/[A-Za-z0-9._-]+\.wav$/u),
    sha256: sha,
    bytes: z.number().int().min(44),
    samples: z.number().int().min(1),
    durationSeconds: z.number().finite().positive(),
    peakDbfs: z.number().finite(),
    rmsDbfs: z.number().finite(),
    /** BS.1770-4 integrated loudness; null for silence; absent in projects written before LUFS existed. */
    integratedLufs: z.number().finite().nullable().optional(),
    loopable: z.boolean(),
    loop: z.object({ seamDeltaRatio: z.number().finite().min(0), crossfadeSeconds: z.number().finite().min(0) }).strict().optional(),
    source: z
      .object({
        route: z.string().min(1),
        kind: z.string().min(1).max(64),
        prompt: z.string().max(2000).optional(),
        seed: z.number().int().optional(),
        settings: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
      })
      .strict(),
    provenance: z
      .object({
        routeId: z.string(),
        model: z.string().nullable(),
        license: z.string(),
        providerHost: z.string().optional(),
        declaredCostUsd: z.number().finite().min(0).optional(),
        /** Media tool routes on a runner (specs/media-tool-routes.md): the machine the sound was made on. */
        runnerIdentity: z.string().max(4096).optional(),
        /** CC0 library samples the tool layered in, with their own provenance. */
        samples: z
          .array(z.object({ id: z.string().max(200), license: z.string().max(100), source: z.string().max(2000), sha256: z.string().regex(/^[0-9a-f]{64}$/u) }).strict())
          .max(16)
          .optional(),
      })
      .strict(),
    createdAt: time,
  })
  .strict();
export type SoundAsset = z.infer<typeof soundAssetSchema>;

export const soundTrackSchema = z.object({ id, name: z.string().min(1).max(80), gainDb: z.number().finite().min(-60).max(24), muted: z.boolean() }).strict();
export type SoundTrack = z.infer<typeof soundTrackSchema>;

export const soundClipSchema = z
  .object({
    id,
    assetId: id,
    trackId: id,
    startSeconds: seconds,
    durationSeconds: z.number().finite().positive().max(SOUND_MAX_CLIP_SECONDS),
    assetOffsetSeconds: seconds,
    loop: z.boolean(),
    fadeInSeconds: seconds,
    fadeOutSeconds: seconds,
    gainDb: z.number().finite().min(-60).max(24),
  })
  .strict();
export type SoundClip = z.infer<typeof soundClipSchema>;

export const soundJobSchema = z
  .object({
    id,
    route: z.string(),
    state: z.enum(["running", "completed", "failed", "canceled"]),
    request: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
    assetId: id.optional(),
    error: z.string().max(2000).optional(),
    billing: z
      .object({
        scope: z.string(),
        estimatedCostUsd: z.number().finite().min(0),
        chargedCostUsd: z.number().finite().min(0).nullable(),
        uploadedBytes: z.number().int().min(0),
        note: z.string().optional(),
      })
      .strict()
      .optional(),
    requestedAt: time,
    finishedAt: time.optional(),
  })
  .strict();
export type SoundJob = z.infer<typeof soundJobSchema>;

export const soundProjectSchema = z
  .object({
    object: z.literal("orvlet.sound-project"),
    version: z.literal(1),
    name: z.string().min(1).max(120),
    sampleRate: z.union([z.literal(44_100), z.literal(48_000)]),
    createdAt: time,
    assets: z.array(soundAssetSchema),
    tracks: z.array(soundTrackSchema),
    clips: z.array(soundClipSchema),
    jobs: z.array(soundJobSchema),
  })
  .strict();
export type SoundProject = z.infer<typeof soundProjectSchema>;

export const SOUND_DEFAULT_SAMPLE_RATE = SOUND_SAMPLE_RATES[1];

const EPSILON = 1e-9;

/** Timeline rules; returns every violation (empty = valid). */
export function validateSoundProject(project: SoundProject): string[] {
  const problems: string[] = [];
  const assets = new Map(project.assets.map((asset) => [asset.id, asset]));
  const tracks = new Set(project.tracks.map((track) => track.id));
  for (const [kind, list] of [["asset", project.assets], ["track", project.tracks], ["clip", project.clips], ["job", project.jobs]] as const) {
    const seen = new Set<string>();
    for (const item of list) {
      if (seen.has(item.id)) problems.push(`Duplicate ${kind} id "${item.id}".`);
      seen.add(item.id);
    }
  }
  for (const asset of project.assets) {
    if (asset.loopable && (!asset.loop || asset.loop.seamDeltaRatio > SOUND_LOOP_SEAM_LIMIT)) {
      problems.push(`Asset "${asset.id}" is marked loopable without a seam ratio of at most ${SOUND_LOOP_SEAM_LIMIT}.`);
    }
  }
  for (const clip of project.clips) {
    const asset = assets.get(clip.assetId);
    if (!asset) problems.push(`Clip "${clip.id}" names missing asset "${clip.assetId}".`);
    if (!tracks.has(clip.trackId)) problems.push(`Clip "${clip.id}" names missing track "${clip.trackId}".`);
    if (clip.fadeInSeconds + clip.fadeOutSeconds > clip.durationSeconds + EPSILON) {
      problems.push(`Clip "${clip.id}": fade-in plus fade-out (${clip.fadeInSeconds + clip.fadeOutSeconds} s) exceeds its duration (${clip.durationSeconds} s).`);
    }
    if (!asset) continue;
    if (clip.assetOffsetSeconds >= asset.durationSeconds - EPSILON) problems.push(`Clip "${clip.id}": offset ${clip.assetOffsetSeconds} s is past the asset end (${asset.durationSeconds} s).`);
    if (clip.loop && !asset.loopable) problems.push(`Clip "${clip.id}" loops asset "${asset.id}", which is not loopable.`);
    if (!clip.loop && clip.assetOffsetSeconds + clip.durationSeconds > asset.durationSeconds + EPSILON) {
      problems.push(`Clip "${clip.id}": ${clip.assetOffsetSeconds + clip.durationSeconds} s needed but asset "${asset.id}" is ${asset.durationSeconds} s. No stretching or padding is done; shorten the clip or loop a loopable asset.`);
    }
  }
  for (const job of project.jobs) {
    if (job.state === "completed" && !job.assetId) problems.push(`Completed job "${job.id}" has no asset.`);
    if (job.state !== "completed" && job.assetId) problems.push(`Job "${job.id}" is ${job.state} but names an asset.`);
    if (job.assetId && !assets.has(job.assetId)) problems.push(`Job "${job.id}" names missing asset "${job.assetId}".`);
  }
  return problems;
}

export function projectEndSeconds(project: SoundProject): number {
  return project.clips.reduce((end, clip) => Math.max(end, clip.startSeconds + clip.durationSeconds), 0);
}
