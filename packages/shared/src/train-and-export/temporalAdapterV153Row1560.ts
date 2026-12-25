import { z } from "zod";
import { TEMPORAL_ROUTES, type TemporalExternalRequirements, type TemporalRouteDefinition } from "./temporalAdapterRoutesV153Row1560.js";

/**
 * Temporal video and joint audio/video adapter training admission (row 1560, see
 * specs/train-temporal-adapters-v153-row-1560.md).
 *
 * Pure rules: a training plan names one exact route (checkpoint + backend), licensed clips with
 * frame/time/audio alignment facts, the encoders it was prepared with and bounded resources. The
 * admission function either admits the plan for a qualified route or refuses it with every reason.
 * It never claims a route is qualified that the registry does not list, and never assumes that
 * CUDA instructions work on Metal.
 */

export const TEMPORAL_CLIP_CONTAINERS = ["npz-raw-v1", "mp4-h264", "mov-prores", "webm-vp9"] as const;
export const TEMPORAL_ALLOWED_LICENSES = ["CC0-1.0", "CC-BY-4.0", "CC-BY-SA-4.0", "user-licensed"] as const;
export const TEMPORAL_CLIP_SPLITS = ["train", "heldout"] as const;

const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const identifier = z.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/u);

export const temporalClipSchema = z
  .object({
    id: identifier,
    sha256: digest,
    split: z.enum(TEMPORAL_CLIP_SPLITS),
    license: z.string().min(1).max(80),
    trainingPermitted: z.boolean(),
    containsPeople: z.boolean(),
    consentedSubjects: z.boolean(),
    container: z.enum(TEMPORAL_CLIP_CONTAINERS),
    frames: z.number().int().positive().max(100_000),
    fps: z.number().int().positive().max(240),
    width: z.number().int().positive().max(16_384),
    height: z.number().int().positive().max(16_384),
    audio: z
      .object({ sampleRate: z.number().int().positive().max(384_000), samples: z.number().int().nonnegative().max(2_000_000_000) })
      .strict()
      .nullable(),
    provenance: z.string().min(1).max(500),
    /** The text the clip is trained with; routes with a text encoder require it. */
    caption: z.string().min(1).max(500).optional(),
  })
  .strict();
export type TemporalClip = z.infer<typeof temporalClipSchema>;

export const temporalAdapterPlanSchema = z
  .object({
    route: z.object({ checkpointId: z.string().min(1).max(300), backend: z.string().min(1).max(100) }).strict(),
    target: z.enum(["local", "external"]),
    platform: z
      .object({
        os: z.enum(["darwin", "linux", "win32"]),
        arch: z.enum(["arm64", "x64"]),
        memoryBytes: z.number().int().positive(),
        freeDiskBytes: z.number().int().nonnegative(),
      })
      .strict(),
    clips: z.array(temporalClipSchema).min(1).max(5_000),
    encoders: z
      .object({
        video: z.string().min(1).max(200),
        audio: z.string().min(1).max(200).nullable(),
        text: z.string().min(1).max(200).nullable(),
      })
      .strict(),
    hyperparameters: z
      .object({
        rank: z.number().int().min(1).max(256),
        steps: z.number().int().min(1).max(1_000_000),
        batchSize: z.number().int().min(1).max(1_024),
        learningRate: z.number().positive().max(1),
      })
      .strict(),
  })
  .strict();
export type TemporalAdapterPlan = z.infer<typeof temporalAdapterPlanSchema>;

export const temporalIssueCodeSchema = z.enum([
  "unknown-route",
  "unsupported-on-platform",
  "route-not-qualified",
  "target-mismatch",
  "license-not-allowed",
  "training-not-permitted",
  "consent-missing",
  "duplicate-clip",
  "no-train-clips",
  "no-heldout-clips",
  "heldout-overlap",
  "too-many-clips",
  "container-unsupported",
  "frame-count-unsupported",
  "frame-rate-mismatch",
  "resolution-unsupported",
  "audio-required",
  "audio-unexpected",
  "audio-sample-rate-unsupported",
  "audio-misaligned",
  "encoder-mismatch",
  "resource-limit",
  "disk-limit",
  "clip-hash-mismatch",
  "clip-unreadable",
  "caption-required",
  "checkpoint-missing",
  "interpreter-missing",
  "decoder-missing",
]);
export type TemporalIssueCode = z.infer<typeof temporalIssueCodeSchema>;

export interface TemporalIssue {
  readonly code: TemporalIssueCode;
  readonly message: string;
  readonly clipId?: string;
}

export interface TemporalAdmission {
  readonly admitted: boolean;
  readonly route?: TemporalRouteDefinition;
  readonly issues: readonly TemporalIssue[];
  readonly externalRequirements?: TemporalExternalRequirements;
  readonly summary: {
    readonly trainClips: number;
    readonly heldoutClips: number;
    readonly totalFrames: number;
    readonly estimatedMemoryBytes: number | null;
    readonly estimatedDiskBytes: number | null;
  };
}

/** A conservative bound for the reference route: base parameters, adapter, Adam state and activations. */
export function estimateReferenceRouteMemoryBytes(plan: Pick<TemporalAdapterPlan, "hyperparameters" | "clips">): number {
  const hidden = 48;
  const adapterParams = 4 * 2 * hidden * plan.hyperparameters.rank;
  const frames = Math.max(...plan.clips.map((clip) => clip.frames));
  const activations = plan.hyperparameters.batchSize * frames * hidden * 12;
  const clipBytes = plan.clips.reduce((sum, clip) => sum + clip.frames * clip.width * clip.height * 4, 0);
  return Math.ceil((adapterParams * 4 * 4 + activations * 4 + clipBytes) * 2 + 64 * 1024 * 1024);
}

/**
 * A conservative bound for the LTX-Video 2B LoRA route: the fp32 transformer, the bf16 T5-XXL encoder, the VAE,
 * LoRA gradients with Adam state, and activations that grow with the latent token count and batch.
 */
export function estimateLtxRouteMemoryBytes(plan: Pick<TemporalAdapterPlan, "hyperparameters" | "clips">): number {
  const gib = 2 ** 30;
  const tokens = Math.max(...plan.clips.map((clip) => latentTokens(clip)));
  const adapterBytes = 28 * 2 * 6 * 2048 * plan.hyperparameters.rank * 2 * 4 * 4;
  const activations = plan.hyperparameters.batchSize * (tokens + 128) * 2048 * 28 * 40 * 4;
  return Math.ceil(8 * gib + 10 * gib + 4 * gib + adapterBytes + activations);
}

function latentTokens(clip: { frames: number; width: number; height: number }): number {
  return (Math.floor((clip.frames - 1) / 8) + 1) * Math.ceil(clip.width / 32) * Math.ceil(clip.height / 32);
}

function frameRuleOk(route: TemporalRouteDefinition, frames: number): boolean {
  if (route.frameRule.kind === "range") return frames >= route.frameRule.min && frames <= route.frameRule.max;
  return frames >= 9 && frames <= route.frameRule.max && (frames - 1) % 8 === 0;
}

export function admitTemporalAdapterPlan(input: TemporalAdapterPlan): TemporalAdmission {
  const plan = temporalAdapterPlanSchema.parse(input);
  const issues: TemporalIssue[] = [];
  const add = (code: TemporalIssueCode, message: string, clipId?: string) => issues.push({ code, message, ...(clipId ? { clipId } : {}) });
  const train = plan.clips.filter((clip) => clip.split === "train");
  const heldout = plan.clips.filter((clip) => clip.split === "heldout");
  const summary = {
    trainClips: train.length,
    heldoutClips: heldout.length,
    totalFrames: plan.clips.reduce((sum, clip) => sum + clip.frames, 0),
    estimatedMemoryBytes: null as number | null,
    estimatedDiskBytes: null as number | null,
  };
  const sameCheckpoint = TEMPORAL_ROUTES.filter((route) => route.checkpointId === plan.route.checkpointId);
  if (sameCheckpoint.length === 0) {
    add("unknown-route", `Checkpoint ${plan.route.checkpointId} is not a known temporal adapter checkpoint. Orvlet will not guess a training recipe for it.`);
    return { admitted: false, issues, summary };
  }
  const route = sameCheckpoint.find((candidate) => candidate.backend === plan.route.backend);
  if (!route) {
    add(
      "unknown-route",
      `Backend ${plan.route.backend} is not a known training backend for ${plan.route.checkpointId}. Known: ${sameCheckpoint.map((candidate) => candidate.backend).join(", ")}.`,
    );
    return { admitted: false, issues, summary };
  }
  const withRoute = (extra: Partial<TemporalAdmission>): TemporalAdmission => ({
    admitted: false,
    route,
    issues,
    summary,
    ...(route.external ? { externalRequirements: route.external } : {}),
    ...extra,
  });

  if (!route.platforms.some((platform) => platform.os === plan.platform.os && platform.arch === plan.platform.arch) && plan.target === "local") {
    add(
      "unsupported-on-platform",
      `${route.label} does not run on ${plan.platform.os}/${plan.platform.arch}.` +
        (route.external ? " Its kernels need a CUDA host; they do not run on Metal." : ""),
    );
  }
  if (!route.targets.includes(plan.target)) {
    add("target-mismatch", `${route.label} is ${route.targets.includes("external") ? "an external" : "a local"} route, not ${plan.target}.`);
  }
  if (route.status === "unqualified-on-mac") {
    add("route-not-qualified", `${route.label} has no qualified Mac kernel route yet; Orvlet refuses to start it instead of attempting an untested conversion.`);
  }
  if (route.status === "external-only" && plan.target === "local") {
    add("route-not-qualified", `${route.label} is an external-compute route. Orvlet does not train it locally.`);
  }
  if (issues.length > 0) return withRoute({});

  if (plan.encoders.video !== route.encoders.video) {
    add("encoder-mismatch", `Video encoder ${plan.encoders.video} does not match this checkpoint's ${route.encoders.video}.`);
  }
  if ((plan.encoders.audio ?? null) !== route.encoders.audio) {
    add(
      "encoder-mismatch",
      route.encoders.audio
        ? `Audio encoder ${plan.encoders.audio ?? "none"} does not match this checkpoint's ${route.encoders.audio}.`
        : `This checkpoint has no audio encoder, but the plan names ${plan.encoders.audio}.`,
    );
  }
  if ((plan.encoders.text ?? null) !== route.encoders.text) {
    add(
      "encoder-mismatch",
      route.encoders.text
        ? `Text encoder ${plan.encoders.text ?? "none"} does not match this checkpoint's ${route.encoders.text}.`
        : `This checkpoint has no text encoder, but the plan names ${plan.encoders.text}.`,
    );
  }
  if (train.length === 0) add("no-train-clips", "The plan has no training clips.");
  if (heldout.length === 0) add("no-heldout-clips", "The plan has no held-out clips, so the adapter cannot be evaluated on unseen clips.");
  if (plan.clips.length > route.limits.maxClips) add("too-many-clips", `${plan.clips.length} clips exceed this route's limit of ${route.limits.maxClips}.`);

  const seenIds = new Set<string>();
  const trainDigests = new Set(train.map((clip) => clip.sha256));
  for (const clip of plan.clips) {
    if (seenIds.has(clip.id)) add("duplicate-clip", `Clip id ${clip.id} appears twice.`, clip.id);
    seenIds.add(clip.id);
    if (!(TEMPORAL_ALLOWED_LICENSES as readonly string[]).includes(clip.license)) {
      add("license-not-allowed", `Clip ${clip.id} has license "${clip.license}", which is not on the allowed list (${TEMPORAL_ALLOWED_LICENSES.join(", ")}).`, clip.id);
    }
    if (!clip.trainingPermitted) add("training-not-permitted", `Clip ${clip.id} does not permit model training.`, clip.id);
    if (clip.containsPeople && !clip.consentedSubjects) add("consent-missing", `Clip ${clip.id} shows people without recorded consent.`, clip.id);
    if (clip.split === "heldout" && trainDigests.has(clip.sha256)) {
      add("heldout-overlap", `Held-out clip ${clip.id} has the same bytes as a training clip.`, clip.id);
    }
    if (clip.container !== route.container) {
      add("container-unsupported", `Clip ${clip.id} is ${clip.container}; this route reads ${route.container} only.`, clip.id);
    }
    if (!frameRuleOk(route, clip.frames)) {
      add(
        "frame-count-unsupported",
        route.frameRule.kind === "range"
          ? `Clip ${clip.id} has ${clip.frames} frames; this route takes ${route.frameRule.min} to ${route.frameRule.max}.`
          : `Clip ${clip.id} has ${clip.frames} frames; this route needs 8n+1 frames (9, 17, 25 ...) up to ${route.frameRule.max}.`,
        clip.id,
      );
    }
    if (route.fps !== null && clip.fps !== route.fps) add("frame-rate-mismatch", `Clip ${clip.id} runs at ${clip.fps} fps; this route needs ${route.fps}.`, clip.id);
    const { width, height, multipleOf } = route.resolution;
    const sizeOk = multipleOf === 1 ? clip.width === width && clip.height === height : clip.width % multipleOf === 0 && clip.height % multipleOf === 0;
    if (!sizeOk) {
      add(
        "resolution-unsupported",
        multipleOf === 1
          ? `Clip ${clip.id} is ${clip.width}x${clip.height}; this route needs ${width}x${height}.`
          : `Clip ${clip.id} is ${clip.width}x${clip.height}; both sides must be multiples of ${multipleOf}.`,
        clip.id,
      );
    }
    if (route.captionRequired && !clip.caption) {
      add("caption-required", `Clip ${clip.id} has no caption, which this checkpoint's text encoder needs.`, clip.id);
    }
    if (route.limits.maxLatentTokens !== undefined && latentTokens(clip) > route.limits.maxLatentTokens) {
      add("resource-limit", `Clip ${clip.id} needs ${latentTokens(clip)} latent tokens; this route is limited to ${route.limits.maxLatentTokens}.`, clip.id);
    }
    if (route.audio) {
      if (!clip.audio) {
        if (route.audio.required) add("audio-required", `Clip ${clip.id} has no audio track, which this joint audio/video route requires.`, clip.id);
      } else if (clip.audio.sampleRate !== route.audio.sampleRate) {
        add("audio-sample-rate-unsupported", `Clip ${clip.id} audio is ${clip.audio.sampleRate} Hz; this route needs ${route.audio.sampleRate} Hz.`, clip.id);
      } else if (clip.audio.sampleRate % clip.fps !== 0 || clip.audio.samples !== (clip.audio.sampleRate / clip.fps) * clip.frames) {
        add(
          "audio-misaligned",
          `Clip ${clip.id} has ${clip.audio.samples} audio samples; ${clip.frames} frames at ${clip.fps} fps need ${(clip.audio.sampleRate / clip.fps) * clip.frames} at ${clip.audio.sampleRate} Hz.`,
          clip.id,
        );
      }
    } else if (clip.audio) {
      add("audio-unexpected", `Clip ${clip.id} carries audio, but this checkpoint has no audio encoder.`, clip.id);
    }
  }

  const h = plan.hyperparameters;
  if (h.rank > route.limits.maxRank) add("resource-limit", `Rank ${h.rank} exceeds this route's limit of ${route.limits.maxRank}.`);
  if (h.steps > route.limits.maxSteps) add("resource-limit", `${h.steps} steps exceed this route's limit of ${route.limits.maxSteps}.`);
  if (h.batchSize > route.limits.maxBatch) add("resource-limit", `Batch size ${h.batchSize} exceeds this route's limit of ${route.limits.maxBatch}.`);
  if (route.status === "qualified") {
    summary.estimatedMemoryBytes = route.worker === "ltx-torch-mps" ? estimateLtxRouteMemoryBytes(plan) : estimateReferenceRouteMemoryBytes(plan);
    // Adapter files and the job record; the checkpoint itself is read in place and never copied.
    summary.estimatedDiskBytes = route.worker === "ltx-torch-mps" ? 512 * 1024 * 1024 : 64 * 1024 * 1024;
    if (summary.estimatedMemoryBytes > plan.platform.memoryBytes * 0.5) {
      add("resource-limit", `The estimated ${summary.estimatedMemoryBytes} bytes of memory exceed half of this machine's memory.`);
    }
    if (summary.estimatedDiskBytes > plan.platform.freeDiskBytes) {
      add("disk-limit", `The job needs about ${summary.estimatedDiskBytes} bytes of disk and ${plan.platform.freeDiskBytes} are free.`);
    }
  }
  return withRoute({ admitted: issues.length === 0 });
}
