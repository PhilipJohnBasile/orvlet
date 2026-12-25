// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Media tool routes (specs/media-tool-routes.md): the user's route file of media tools that run on
// this Mac or on a machine the user owns over SSH (a runner environment), the hybrid routes that
// chain a local stage into a runner stage, and the job-folder contract `orvlet.media-tool/1`. Pure,
// so the Local Host (media jobs, movie projects) and the CLI (`orvlet sound`) read the file the same
// way; running a tool is the caller's.
import { z } from "zod";

export const MEDIA_TOOL_CONTRACT = "orvlet.media-tool/1";
export const MEDIA_TOOL_MODALITIES = ["image", "audio", "music", "video", "document", "model3d"] as const;
export type MediaToolModality = (typeof MEDIA_TOOL_MODALITIES)[number];

/** Route ids as the media job service sees them. */
export const LOCAL_TOOL_ROUTE_PREFIX = "local:tool:";
export const RUNNER_TOOL_ROUTE_PREFIX = "runner:";
export const HYBRID_ROUTE_PREFIX = "hybrid:";

/** At most this many outputs, each at most this large, are imported from one tool run. */
export const MEDIA_TOOL_MAX_OUTPUTS = 8;
export const MEDIA_TOOL_MAX_OUTPUT_BYTES = 512 * 1024 * 1024;
/** report.json is read only up to this size. */
export const MEDIA_TOOL_MAX_REPORT_BYTES = 64 * 1024;
/** Runner job ids: `m-` and 12 hexadecimal characters. */
export const RUNNER_MEDIA_JOB_ID_PATTERN = /^m-[0-9a-f]{12}$/u;

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/u;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u;
const SECRET_NAME_PART = /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD)(?:_|$)/iu;
const ENVIRONMENT_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/u;
/** One argv element: no NUL, no newline (each element is single-quoted for the runner's sh). */
const ARG = z.string().min(1).max(2_000).refine((value) => !value.includes("\u0000") && !/[\n\r]/u.test(value), "Arguments cannot contain NUL or newlines");

const capabilitySchema = z
  .object({
    maxCount: z.number().int().min(1).max(MEDIA_TOOL_MAX_OUTPUTS).default(1),
    minDurationSeconds: z.number().positive().max(3600).optional(),
    maxDurationSeconds: z.number().positive().max(3600).optional(),
    acceptsInputAssets: z.boolean().default(false),
  })
  .strict()
  .refine((value) => value.minDurationSeconds === undefined || value.maxDurationSeconds !== undefined && value.minDurationSeconds <= value.maxDurationSeconds, {
    message: "minDurationSeconds needs a maxDurationSeconds at least as large",
  });

const modalitiesSchema = z
  .object({ image: capabilitySchema.optional(), audio: capabilitySchema.optional(), music: capabilitySchema.optional(), video: capabilitySchema.optional(), document: capabilitySchema.optional(), model3d: capabilitySchema.optional() })
  .strict()
  .refine((value) => Object.values(value).some(Boolean), { message: "Declare at least one modality" });

const envSchema = z
  .record(z.string().regex(ENV_NAME), z.string().max(4_096))
  .refine((value) => Object.keys(value).length <= 32, { message: "At most 32 variables" })
  .refine((value) => !Object.keys(value).some((name) => SECRET_NAME_PART.test(name)), {
    message: "Keep secrets out of the route file; name them in passEnv (local) or keep them on the runner.",
  });

const toolRouteBase = {
  id: z.string().regex(ID_PATTERN, "Use lowercase letters, digits and '-' (at most 40)"),
  label: z.string().min(1).max(120),
  /** The program and its arguments; Orvlet appends the job folder as the last argument. */
  command: z.array(ARG).min(1).max(40),
  model: z.string().min(1).max(200),
  revision: z.string().max(200).optional(),
  license: z.string().min(1).max(100),
  modalities: modalitiesSchema,
  timeoutMinutes: z.number().int().min(1).max(480).default(60),
  env: envSchema.default({}),
  note: z.string().max(500).default(""),
};

export const localToolRouteSchema = z
  .object({
    ...toolRouteBase,
    on: z.literal("local"),
    /** Names of variables copied from Orvlet's own environment; values are never stored. */
    passEnv: z.array(z.string().regex(ENV_NAME)).max(20).default([]),
  })
  .strict()
  .refine((route) => route.command[0]!.startsWith("/"), { message: "A local tool's program must be an absolute path", path: ["command"] });

export const runnerToolRouteSchema = z
  .object({
    ...toolRouteBase,
    on: z.literal("runner"),
    /** A runner environment name (Settings > Environments, `orvlet env add`). */
    environment: z.string().regex(ENVIRONMENT_NAME),
    /** The identity the user saw (`ssh://host[:port]/dir`); a changed environment is refused. */
    expectedIdentity: z.string().min(1).max(4_096),
  })
  .strict();

export const toolRouteSchema = z.union([localToolRouteSchema, runnerToolRouteSchema]);
export type LocalToolRouteConfig = z.infer<typeof localToolRouteSchema>;
export type RunnerToolRouteConfig = z.infer<typeof runnerToolRouteSchema>;
export type ToolRouteConfig = LocalToolRouteConfig | RunnerToolRouteConfig;

export const hybridRouteSchema = z
  .object({
    id: z.string().regex(ID_PATTERN),
    label: z.string().min(1).max(120),
    /** Stage 1 on this Mac: a built-in local route id (`local:orvlet-engine-image`) or `local:tool:<id>`. */
    first: z.string().min(1).max(200),
    firstModality: z.enum(MEDIA_TOOL_MODALITIES),
    /** Fixed settings of stage 1 (for example its size), merged under nothing from the request. */
    firstSettings: z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9]{0,39}$/u), z.union([z.string().max(2_000), z.number().finite(), z.boolean()])).default({}),
    /** Stage 2 on the runner: `runner:<id>`; it receives stage 1's outputs as input assets. */
    second: z.string().min(1).max(200),
    modality: z.enum(MEDIA_TOOL_MODALITIES),
    note: z.string().max(500).default(""),
  })
  .strict();
export type HybridRouteConfig = z.infer<typeof hybridRouteSchema>;

export const mediaToolRoutesFileSchema = z
  .object({ schema: z.literal(1), routes: z.array(toolRouteSchema).max(40).default([]), hybrids: z.array(hybridRouteSchema).max(20).default([]) })
  .strict()
  .superRefine((file, context) => {
    const seen = new Set<string>();
    for (const route of [...file.routes, ...file.hybrids]) {
      if (seen.has(route.id)) context.addIssue({ code: "custom", message: `The route id ${route.id} is used twice` });
      seen.add(route.id);
    }
    const runnerIds = new Set(file.routes.filter((route) => route.on === "runner").map((route) => `${RUNNER_TOOL_ROUTE_PREFIX}${route.id}`));
    for (const hybrid of file.hybrids) {
      if (!hybrid.first.startsWith("local:")) context.addIssue({ code: "custom", message: `Hybrid ${hybrid.id}: the first stage must be a local route` });
      if (!runnerIds.has(hybrid.second)) context.addIssue({ code: "custom", message: `Hybrid ${hybrid.id}: ${hybrid.second} is not a runner route of this file` });
    }
  });
export type MediaToolRoutesFile = z.infer<typeof mediaToolRoutesFileSchema>;

export function toolRouteId(route: ToolRouteConfig): string {
  return route.on === "local" ? `${LOCAL_TOOL_ROUTE_PREFIX}${route.id}` : `${RUNNER_TOOL_ROUTE_PREFIX}${route.id}`;
}

export function hybridRouteId(route: HybridRouteConfig): string {
  return `${HYBRID_ROUTE_PREFIX}${route.id}`;
}

/** Parses the route file text; a problem is a readable message and no routes (never a partial file). */
export function parseMediaToolRoutes(text: string): { file: MediaToolRoutesFile; problem?: undefined } | { file?: undefined; problem: string } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { problem: `The media route file is not JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  const parsed = mediaToolRoutesFileSchema.safeParse(value);
  if (!parsed.success) {
    return {
      problem: `The media route file is not valid: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "file"}: ${issue.message}`).join("; ")}`,
    };
  }
  return { file: parsed.data };
}

/** request.json of one tool run. Input paths are relative to the job folder. */
export interface MediaToolRequest {
  contract: typeof MEDIA_TOOL_CONTRACT;
  jobId: string;
  modality: MediaToolModality;
  prompt: string;
  durationSeconds?: number;
  count: number;
  settings: Record<string, string | number | boolean>;
  inputs: string[];
}

const MIME_BY_EXTENSION: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".md": "text/markdown",
  ".ply": "model/x-ply",
};

/** An output file name a tool may write: letters, digits, `.`, `_`, `-`, with a known media extension. */
export const MEDIA_TOOL_OUTPUT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;

/** The MIME type of a tool output for the requested modality, or why it is refused. */
export function mediaToolOutputMime(fileName: string, modality: MediaToolModality): { mime: string } | { problem: string } {
  if (!MEDIA_TOOL_OUTPUT_NAME.test(fileName)) return { problem: `The tool wrote an output with an unsafe name (${fileName.slice(0, 60)}).` };
  const dot = fileName.lastIndexOf(".");
  const mime = dot > 0 ? MIME_BY_EXTENSION[fileName.slice(dot).toLowerCase()] : undefined;
  if (!mime) return { problem: `The tool wrote ${fileName}, which is not a known image, audio, video, Markdown or PLY file.` };
  const family = modality === "image" ? "image/" : modality === "video" ? "video/" : modality === "document" ? "text/" : modality === "model3d" ? "model/" : "audio/";
  if (!mime.startsWith(family)) return { problem: `The tool wrote ${fileName} (${mime}) for a ${modality} request.` };
  return { mime };
}

/** Row 2990: Open image generator media-tool routes (`orvlet.media-tool/1`). */
export interface OpenImageToolRouteSpec {
  readonly id: "bonsai-image" | "glm-image" | "hunyuan-image";
  readonly routeId: string;
  readonly label: string;
  readonly model: string;
  readonly engine: string;
  readonly license: string;
  readonly licenseUrl: string;
  readonly licenseSummary: string;
  readonly wrapperScript: string;
  readonly requiredFlags: readonly string[];
  readonly sizeMultiple: 16 | 32;
  readonly defaultSize: "1024x1024" | "512x512";
  readonly defaultSteps: number;
  readonly lane: "standard" | "exclusive";
  readonly summary: string;
}

export const OPEN_IMAGE_TOOL_ROUTES: readonly OpenImageToolRouteSpec[] = [
  {
    id: "bonsai-image",
    routeId: "local:tool:bonsai-image",
    label: "Bonsai Image ternary 4B (MLX 2-bit)",
    model: "prism-ml/bonsai-image-ternary-4B-mlx-2bit",
    engine: "Bonsai Image Studio backend (MLX 2-bit)",
    license: "Apache-2.0",
    licenseUrl: "https://www.apache.org/licenses/LICENSE-2.0",
    licenseSummary: "Permissive Apache-2.0 license allowing local use, modification and redistribution with notices.",
    wrapperScript: "scripts/media-tools/orvlet_bonsai_image.py",
    requiredFlags: ["--studio-dir", "--model-dir"],
    sizeMultiple: 16,
    defaultSize: "1024x1024",
    defaultSteps: 4,
    lane: "standard",
    summary: "Ternary 4B 2-bit MLX text-to-image (6.27 s warm at 1024x1024, 4 steps, 3.0 GB MLX peak, byte-identical seed renders).",
  },
  {
    id: "glm-image",
    routeId: "local:tool:glm-image",
    label: "GLM-Image (PyTorch MPS bf16)",
    model: "zai-org/GLM-Image",
    engine: "diffusers GlmImagePipeline (PyTorch MPS bf16)",
    license: "MIT",
    licenseUrl: "https://opensource.org/licenses/MIT",
    licenseSummary: "Permissive MIT license allowing local use, modification and redistribution with copyright notice.",
    wrapperScript: "scripts/media-tools/orvlet_glm_image.py",
    requiredFlags: ["--model-dir"],
    sizeMultiple: 32,
    defaultSize: "512x512",
    defaultSteps: 30,
    lane: "exclusive",
    summary: "GLM-Image text-to-image on PyTorch MPS bf16 (pixel-identical seed renders; multiples of 32; exclusive memory lane).",
  },
  {
    id: "hunyuan-image",
    routeId: "local:tool:hunyuan-image",
    label: "HunyuanImage 3.0 (hymlx MLX)",
    model: "tencent/HunyuanImage-3.0",
    engine: "hymlx tools/dream.py (MLX)",
    license: "Tencent Hunyuan Community License",
    licenseUrl: "https://github.com/Tencent-Hunyuan/HunyuanImage-3.0/blob/main/LICENSE",
    licenseSummary: "Tencent Hunyuan Community License (territory and MAU terms apply; read the upstream LICENSE before commercial distribution).",
    wrapperScript: "scripts/media-tools/orvlet_hunyuan_image.py",
    requiredFlags: ["--runner-dir", "--model-dir"],
    sizeMultiple: 16,
    defaultSize: "1024x1024",
    defaultSteps: 14,
    lane: "exclusive",
    summary: "HunyuanImage 3.0 via hymlx MLX runner (multiples of 16; deterministic seed propagation; exclusive memory lane).",
  },
];

export function findOpenImageToolRouteSpec(routeIdOrModel: string | undefined): OpenImageToolRouteSpec | undefined {
  if (!routeIdOrModel) return undefined;
  const trimmed = routeIdOrModel.trim();
  return OPEN_IMAGE_TOOL_ROUTES.find(
    (entry) => entry.routeId === trimmed || entry.id === trimmed || entry.model === trimmed,
  );
}

export function validateOpenImageToolSize(routeIdOrModel: string | undefined, size: string): string | null {
  const trimmed = size.trim();
  if (!trimmed) return null;
  const match = /^(\d{2,4})x(\d{2,4})$/iu.exec(trimmed);
  if (!match) return "Size looks like 512x512.";
  const spec = findOpenImageToolRouteSpec(routeIdOrModel);
  if (!spec) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (width < 256 || width > 2048 || height < 256 || height > 2048 || width % spec.sizeMultiple !== 0 || height % spec.sizeMultiple !== 0) {
    return `${spec.label} size must be multiples of ${spec.sizeMultiple} between 256 and 2048 (for example ${spec.defaultSize}).`;
  }
  return null;
}
