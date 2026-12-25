import { z } from "zod";

export const GENERATED_DETAIL_STATEMENT =
  "Pixels or frames added by this job are computed from the source; they are not recovered facts and may differ from the real scene.";

const Strength = z.enum(["light", "medium", "strong"]);

export const FinishingOperationSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("spatial-upscale"),
      factor: z.number().min(1.01).max(4).optional(),
      width: z.number().int().min(2).max(16384).optional(),
      height: z.number().int().min(2).max(16384).optional(),
      algorithm: z.enum(["lanczos", "bicubic"]).default("lanczos"),
    })
    .refine((v) => v.factor !== undefined || (v.width !== undefined && v.height !== undefined), {
      message: "spatial-upscale needs factor or both width and height",
    })
    .refine((v) => v.factor === undefined || (v.width === undefined && v.height === undefined), {
      message: "spatial-upscale takes factor or width/height, not both",
    }),
  z.object({ kind: z.literal("denoise"), strength: Strength.default("medium") }),
  z.object({ kind: z.literal("sharpen"), amount: z.number().min(0).max(2).default(0.5) }),
  z.object({
    kind: z.literal("color"),
    brightness: z.number().min(-1).max(1).default(0),
    contrast: z.number().min(0).max(2).default(1),
    saturation: z.number().min(0).max(3).default(1),
    gamma: z.number().min(0.1).max(4).default(1),
  }),
  z.object({
    kind: z.literal("frame-interpolate"),
    fps: z.number().min(1).max(120),
    mode: z.enum(["blend", "motion"]).default("motion"),
  }),
  z.object({ kind: z.literal("learned-upscale"), scale: z.union([z.literal(2), z.literal(3), z.literal(4)]) }),
  z.object({
    kind: z.literal("audio-finish"),
    loudnessLufs: z.number().min(-70).max(-5).default(-16),
    truePeakDb: z.number().min(-9).max(0).default(-1.5),
    highpassHz: z.number().min(10).max(500).optional(),
  }),
]);
export type FinishingOperation = z.infer<typeof FinishingOperationSchema>;
export type FinishingOperationInput = z.input<typeof FinishingOperationSchema>;

export const FinishingRouteSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("local"), ffmpegPath: z.string().min(1).optional() }),
  z.object({
    kind: z.literal("external"),
    executable: z.string().min(1),
    /** Argument template. Must contain {input} and {output}. Never run through a shell. */
    args: z.array(z.string()).min(2),
    versionArgs: z.array(z.string()).default(["-version"]),
    /** File extension of what the tool writes, for example "mp4" or "png". */
    outputExtension: z.string().regex(/^[a-z0-9]{2,5}$/),
  }),
  // A learned model the user installed, run by a tool the user installed (specs/media-finishing.md, "Model routes").
  z
    .object({
      kind: z.literal("model"),
      id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
      label: z.string().min(1).max(120),
      executable: z.string().min(1).max(1000),
      /** Must contain {input}, {output} and {scale}. Never run through a shell. */
      args: z.array(z.string().max(2000)).min(3).max(60),
      model: z
        .object({
          id: z.string().min(1).max(200),
          weights: z.string().min(1).max(1000),
          weightsSha256: z.string().regex(/^[0-9a-f]{64}$/),
          license: z.string().min(1).max(200),
        })
        .strict(),
      scales: z.array(z.union([z.literal(2), z.literal(3), z.literal(4)])).min(1).max(3),
      timeoutSeconds: z.number().min(10).max(7200).default(3600),
    })
    .strict(),
]);
export type FinishingRoute = z.infer<typeof FinishingRouteSchema>;
export type FinishingRouteInput = z.input<typeof FinishingRouteSchema>;

export const MediaProbeSchema = z.object({
  kind: z.enum(["image", "video", "audio"]),
  container: z.string(),
  durationSeconds: z.number().nullable(),
  video: z
    .object({
      codec: z.string(),
      width: z.number(),
      height: z.number(),
      fps: z.number().nullable(),
      frames: z.number().nullable(),
      durationSeconds: z.number().nullable(),
    })
    .nullable(),
  audio: z
    .object({
      codec: z.string(),
      sampleRate: z.number().nullable(),
      channels: z.number().nullable(),
      durationSeconds: z.number().nullable(),
    })
    .nullable(),
});
export type MediaProbe = z.infer<typeof MediaProbeSchema>;

export const FileFactSchema = z.object({
  path: z.string(),
  sha256: z.string().length(64),
  size: z.number(),
  probe: MediaProbeSchema,
});
export type FileFact = z.infer<typeof FileFactSchema>;

export const ValidationCheckSchema = z.object({
  name: z.string(),
  ok: z.boolean(),
  detail: z.string(),
});
export type ValidationCheck = z.infer<typeof ValidationCheckSchema>;

export const FinishingManifestSchema = z.object({
  schemaVersion: z.literal(1),
  jobId: z.string(),
  parentJobId: z.string().nullable(),
  createdAt: z.string(),
  route: z.object({
    kind: z.enum(["local", "external", "model"]),
    executable: z.string(),
    version: z.string(),
    /** Model routes: the model that ran, identified by the hash of its weights file. */
    model: z.object({ id: z.string(), weights: z.string(), weightsSha256: z.string(), license: z.string() }).optional(),
  }),
  operations: z.array(FinishingOperationSchema),
  arguments: z.array(z.string()),
  source: FileFactSchema,
  output: FileFactSchema,
  generatedDetail: z.boolean(),
  generatedDetailStatement: z.string().nullable(),
  validation: z.object({
    ok: z.boolean(),
    checks: z.array(ValidationCheckSchema),
    ssimToSource: z.number().nullable(),
    sourceSceneCuts: z.number().nullable(),
    warnings: z.array(z.string()),
  }),
});
export type FinishingManifest = z.infer<typeof FinishingManifestSchema>;

export const HistoryEntrySchema = z.object({
  jobId: z.string(),
  parentJobId: z.string().nullable(),
  createdAt: z.string(),
  sourcePath: z.string(),
  sourceSha256: z.string(),
  outputPath: z.string(),
  outputSha256: z.string(),
  manifestPath: z.string(),
  operations: z.array(z.string()),
});
export type HistoryEntry = z.infer<typeof HistoryEntrySchema>;
export const HistoryFileSchema = z.object({ schemaVersion: z.literal(1), entries: z.array(HistoryEntrySchema) });
