/**
 * Runtime schemas of the Local Host media services the renderer and the agent call
 * (specs/media-creation-jobs.md, "Local Host service"; specs/media-finishing.md, "Local Host
 * service"; specs/video-creation.md, "Desktop"). Pure; no I/O.
 */
import { z } from "zod";
import { orvletWorkspaceRefSchema } from "./orvlet-protocol-legacy-types.js";

export const mediaWorkspaceRefSchema = z
  .object({
    workspacePath: z.string().min(1).max(4096),
    workspaceIdentity: z.string().max(4096).optional(),
  })
  .strict();
export type MediaWorkspaceRef = z.infer<typeof mediaWorkspaceRefSchema>;

export const MEDIA_STUDIO_MODALITIES = ["image", "audio", "music", "video", "document", "model3d"] as const;
export const MEDIA_INPUT_ASSET_MAX_BYTES = 25 * 1024 * 1024;
export const MEDIA_INPUT_ASSET_MAX_COUNT = 4;

const relativePathSchema = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .refine((path) => !path.startsWith("/") && !path.split(/[\\/]/u).includes(".."), "Use a path inside the project.");

const settingValueSchema = z.union([z.string().max(2000), z.number().finite(), z.boolean()]);

export const mediaCreationSubmitRequestSchema = z
  .object({
    workspace: mediaWorkspaceRefSchema,
    routeId: z.string().min(1).max(200),
    modality: z.enum(MEDIA_STUDIO_MODALITIES),
    prompt: z.string().max(8000),
    durationSeconds: z.number().positive().max(3600).optional(),
    count: z.number().int().min(1).max(16).optional(),
    settings: z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9]{0,39}$/u), settingValueSchema).optional(),
    /** Workspace-relative files sent as input assets, in order. */
    inputAssetPaths: z.array(relativePathSchema).max(MEDIA_INPUT_ASSET_MAX_COUNT).optional(),
    consent: z
      .object({
        routeId: z.string().min(1).max(200),
        uploadScope: z.array(z.enum(["prompt", "inputAssets", "generatedAssets"])).max(3),
        maxCost: z.number().min(0).max(1_000_000),
      })
      .strict()
      .optional(),
    idempotencyKey: z.string().min(1).max(200).optional(),
  })
  .strict();
export type MediaCreationSubmitRequest = z.infer<typeof mediaCreationSubmitRequestSchema>;

export const mediaJobRefSchema = z
  .object({ workspace: mediaWorkspaceRefSchema, jobId: z.string().uuid() })
  .strict();
export type MediaJobRef = z.infer<typeof mediaJobRefSchema>;

export const mediaTranscribeRequestSchema = z
  .object({ workspace: mediaWorkspaceRefSchema, routeId: z.string().min(1).max(200), audioPath: z.string().min(1).max(1_000) })
  .strict();

export const mediaWorkspaceRequestSchema = z.object({ workspace: mediaWorkspaceRefSchema }).strict();

/** The agent's GenerateMedia request as the Host receives it (inputs already read by the agent). */
export const orvletGenerateMediaRequestParamsSchema = z
  .object({
    requestId: z.string().min(1).max(300),
    sessionId: z.string().min(1).max(300),
    /** Must equal the runtime's own workspace; the Host refuses any other. */
    workspace: orvletWorkspaceRefSchema,
    prompt: z.string().trim().min(1).max(8000),
    modality: z.enum(["image", "audio", "music", "video", "document", "model3d"]),
    routeId: z.string().min(1).max(200).optional(),
    count: z.number().int().min(1).max(4).optional(),
    durationSeconds: z.number().positive().max(600).optional(),
    settings: z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9]{0,39}$/u), settingValueSchema).optional(),
    inputAssets: z
      .array(z.object({ name: z.string().min(1).max(255), base64: z.string().min(1).max(36 * 1024 * 1024) }).strict())
      .max(1)
      .optional(),
  })
  .strict();
export type OrvletGenerateMediaRequestParams = z.infer<typeof orvletGenerateMediaRequestParamsSchema>;

export const orvletGenerateMediaResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      jobId: z.string(),
      state: z.string(),
      routeId: z.string(),
      model: z.string(),
      message: z.string().optional(),
      artifacts: z.array(z.object({ path: z.string(), mime: z.string(), bytes: z.number(), sha256: z.string() }).strict()),
    })
    .strict(),
  z.object({ ok: z.literal(false), errorMessage: z.string() }).strict(),
]);
export type OrvletGenerateMediaResponse = z.infer<typeof orvletGenerateMediaResponseSchema>;

/** The session preference that offers GenerateMedia (specs/media-creation-jobs.md). */
export const mediaGenerationRuntimePreferenceSchema = z.object({ enabled: z.boolean() }).strict();
export type MediaGenerationRuntimePreference = z.infer<typeof mediaGenerationRuntimePreferenceSchema>;
