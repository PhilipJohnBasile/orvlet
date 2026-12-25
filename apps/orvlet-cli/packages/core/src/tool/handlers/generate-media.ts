// ============================================================
// GenerateMedia Tool Handler (specs/media-creation-jobs.md)
// ============================================================
// Runs one media creation job (image, speech or a short video clip) on a local route of the owning
// Host and reports the artifacts the Host retained under .orvlet/media/<jobId>/. An optional
// reference image was admitted by the Read permission flow before this handler reads it.

import { basename, isAbsolute, relative } from "node:path";
import {
  GENERATE_MEDIA_TOOL_NAME,
  GenerateMediaInputJsonSchema,
  GenerateMediaInputSchema,
  GenerateMediaOutputJsonSchema,
  GenerateMediaOutputSchema,
  MediaGenerationUnavailableError,
  isFileSystemPortError,
  type GenerateMediaOutput,
} from "@orvlet/contracts";
import { resolveWorkspacePath } from "../path-policy.js";
import type { ToolEntry, ToolHandler } from "../types.js";

const GENERATE_MEDIA_TIMEOUT_MS = 30 * 60_000;
const REFERENCE_MAX_BYTES = 25 * 1024 * 1024;

const GENERATE_MEDIA_DESCRIPTION = [
  "Creates media on this Mac through a local media route of the Orvlet host and keeps it in the workspace under .orvlet/media/<job id>/ with a provenance file.",
  "",
  "- `modality`: image (the chosen image model), audio (speech of `prompt`), music (from a local music tool the user set up) video (a short clip from a local video model the user set up) or model3d (a 3D Gaussian splat .ply of the object in `reference_path`, from a local image-to-3D route the user set up).",
  "- `route_id` names a local route; omit it when only one local route creates that modality. External services are never used.",
  "- Optional: `count` (images), `duration_seconds` (music, video), `size`, `seed`, `steps`, `voice`.",
  "- Optional `reference_path`: a workspace image used as the first frame of a video, or with `control_type` (canny, lineart, depth, pose) as a ControlNet control image. It follows Read permission.",
].join("\n");

function isInside(root: string, path: string): boolean {
  const inside = relative(root, path);
  return inside !== "" && inside !== ".." && !inside.startsWith("../") && !isAbsolute(inside);
}

const generateMediaHandler: ToolHandler = async (input, context) => {
  const parsed = GenerateMediaInputSchema.parse(input);
  if (parsed.modality === "model3d" && !parsed.reference_path) {
    return { status: "failed", error: "A model3d job needs reference_path: the workspace image of the object." } satisfies GenerateMediaOutput;
  }
  const port = context.mediaGenerationPort;
  if (!port) return { status: "unavailable", error: "Media generation is not available in this session." } satisfies GenerateMediaOutput;
  let reference: { name: string; bytes: Uint8Array } | undefined;
  if (parsed.reference_path) {
    const fileSystem = context.fileSystemPort;
    if (!fileSystem) return { status: "unavailable", error: "This host cannot read the reference image." } satisfies GenerateMediaOutput;
    const absolutePath = resolveWorkspacePath({
      inputPath: parsed.reference_path,
      operation: "read",
      workingDirectory: context.workingDirectory,
      workspaceRoot: context.workspaceRoot,
    });
    if (!isInside(context.workspaceRoot, absolutePath) && !isInside(context.workingDirectory, absolutePath)) {
      return { status: "failed", error: "The reference image must be inside the workspace." } satisfies GenerateMediaOutput;
    }
    try {
      const read = await fileSystem.readBinaryFile({ path: absolutePath, maxBytes: REFERENCE_MAX_BYTES }, { signal: context.abortSignal });
      reference = { name: basename(absolutePath), bytes: read.content };
    } catch (error) {
      if (isFileSystemPortError(error)) {
        return { status: "failed", error: `The reference image could not be read (${error.code}).` } satisfies GenerateMediaOutput;
      }
      throw error;
    }
  }
  const settings: Record<string, string | number | boolean> = {};
  if (parsed.size) {
    if (parsed.modality === "video") {
      const [width, height] = parsed.size.split("x").map(Number);
      settings.width = width!;
      settings.height = height!;
    } else settings.size = parsed.size;
  }
  if (parsed.seed !== undefined) settings.seed = parsed.seed;
  if (parsed.steps !== undefined) settings.steps = parsed.steps;
  if (parsed.voice) settings.voice = parsed.voice;
  if (parsed.control_type) settings.controlType = parsed.control_type;
  try {
    const result = await port.generate({
      sessionId: String(context.sessionId),
      prompt: parsed.prompt,
      modality: parsed.modality,
      ...(parsed.route_id ? { routeId: parsed.route_id } : {}),
      ...(parsed.count !== undefined ? { count: parsed.count } : {}),
      ...(parsed.duration_seconds !== undefined ? { durationSeconds: parsed.duration_seconds } : {}),
      ...(Object.keys(settings).length ? { settings } : {}),
      ...(reference ? { reference } : {}),
      abortSignal: context.abortSignal,
    });
    return { status: "success", jobId: result.jobId, routeId: result.routeId, model: result.model, artifacts: result.artifacts } satisfies GenerateMediaOutput;
  } catch (error) {
    if (context.abortSignal.aborted) throw error;
    return {
      status: error instanceof MediaGenerationUnavailableError ? "unavailable" : "failed",
      error: error instanceof Error ? error.message : String(error),
    } satisfies GenerateMediaOutput;
  }
};

export function formatGenerateMediaModelContent(output: unknown): string {
  const parsed = GenerateMediaOutputSchema.safeParse(output);
  if (!parsed.success) return "GenerateMedia returned an invalid result.";
  const data = parsed.data;
  if (data.status !== "success") {
    return `GenerateMedia ${data.status === "unavailable" ? "is unavailable" : "failed"}: ${data.error ?? "unknown error"}`;
  }
  const files = (data.artifacts ?? []).map((artifact) => `${artifact.path} (${artifact.mime}, ${artifact.bytes} bytes)`).join(", ");
  return `Job ${data.jobId} on ${data.routeId} (model ${data.model}) kept: ${files}. Each file has a .provenance.json next to it.`;
}

export const generateMediaToolEntry: ToolEntry = {
  capability: "Create an image, speech or a short video clip on this Mac and keep it in the workspace",
  metadata: {
    name: GENERATE_MEDIA_TOOL_NAME,
    description: GENERATE_MEDIA_DESCRIPTION,
    modelInstructions: [
      "Use GenerateMedia for speech audio or a short video clip, or for images kept as media jobs; GenerateImage remains the way to save one PNG at a path you choose.",
    ],
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: GENERATE_MEDIA_TIMEOUT_MS,
    maxOutputBytes: 4_000,
    sideEffectScope: "workspace",
    riskLevel: "medium",
    needsApproval: true,
  },
  handler: generateMediaHandler,
  formatModelContent: formatGenerateMediaModelContent,
  inputSchema: GenerateMediaInputJsonSchema,
  outputSchema: GenerateMediaOutputJsonSchema,
  runtimeInputSchema: GenerateMediaInputSchema,
  runtimeOutputSchema: GenerateMediaOutputSchema,
  permission: {
    permission: "media.generate",
    reason: "GenerateMedia runs a local media job and writes its result under .orvlet/media in the workspace",
    riskLevel: "medium",
    sideEffectScope: "workspace",
    needsApproval: true,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: 4_000,
    maxModelBytes: 4_000,
    strategy: "truncate",
    preview: { maxBytes: 4_000, direction: "head" },
  },
  timeout: {
    kind: "timed",
    defaultMs: GENERATE_MEDIA_TIMEOUT_MS,
    maxMs: GENERATE_MEDIA_TIMEOUT_MS,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "GenerateMedia was cancelled; the media job was canceled",
  },
  trace: {
    required: true,
    propagateToAdapters: false,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
