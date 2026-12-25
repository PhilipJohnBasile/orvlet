// ============================================================
// GenerateImage Tool Handler (specs/orvlet-engine-images.md)
// ============================================================
// Generates or edits an image with the Orvlet Engine on this Mac (through the owning Host) and
// saves it as a new PNG in the workspace. The destination uses Write permission; optional source
// and mask reads receive separate Read permission before bytes are accessed.

import { isAbsolute, relative } from "node:path";
import {
  GENERATE_IMAGE_TOOL_NAME,
  GenerateImageInputJsonSchema,
  GenerateImageInputSchema,
  GenerateImageOutputJsonSchema,
  GenerateImageOutputSchema,
  ImageGenerationUnavailableError,
  isFileSystemPortError,
  type GenerateImageOutput,
} from "@orvlet/contracts";
import { ENGINE_IMAGE_MAX_PNG_BYTES, isPngBytes } from "@orvlet/shared";
import { resolveWorkspacePath } from "../path-policy.js";
import type { ToolEntry, ToolHandler } from "../types.js";

/** A model load and a large image can take minutes. */
const GENERATE_IMAGE_TIMEOUT_MS = 30 * 60_000;

const GENERATE_IMAGE_DESCRIPTION = [
  "Generates or edits an image with the image model on this Mac (Orvlet Engine) and saves it as a new PNG file in the workspace.",
  "",
  "- Describe the subject, setting, style, lighting and composition in `prompt`.",
  "- `path` is a new .png file inside the workspace; an existing file is not replaced.",
  "- Optional: `size` (WIDTHxHEIGHT), `steps`, `seed` (reuse a seed to reproduce an image).",
  "- Optional: `background: \"transparent\"` saves the subject on a transparent background (the image is made on a plain background that is then removed).",
  "- Optional: `source_artifact` edits a PNG that is already in the conversation (a pasted or attached image), named by the artifact address shown beside it.",
  "- Optional: `source_path` edits a PNG with the local Stable Diffusion model; `mask_path` edits only white areas and requires `source_path`; `strength` controls the edit from just above 0 to 1.",
  "- Optional: `control_path` with `control_type` (canny, lineart, depth or pose) steers the composition with a local ControlNet for Stable Diffusion; `control_model` names one, `control_scale` (0–2) sets its strength. Not combinable with `source_path`.",
  "- The destination follows Write permission. Each source, mask or control image follows Read permission, including the normal secret-file and outside-the-project checks.",
].join("\n");

function isInside(root: string, path: string): boolean {
  const inside = relative(root, path);
  return inside !== "" && inside !== ".." && !inside.startsWith("../") && !isAbsolute(inside);
}

const generateImageHandler: ToolHandler = async (input, context) => {
  const parsed = GenerateImageInputSchema.parse(input);
  const base = { filePath: parsed.path };
  const port = context.imageGenerationPort;
  if (!port) {
    return { ...base, status: "unavailable", error: "Image generation is not available in this session." } satisfies GenerateImageOutput;
  }
  const fileSystem = context.fileSystemPort;
  if (!fileSystem?.writeBinaryFile) {
    return { ...base, status: "unavailable", error: "This host cannot write binary files." } satisfies GenerateImageOutput;
  }
  const absolutePath = resolveWorkspacePath({
    inputPath: parsed.path,
    operation: "write",
    workingDirectory: context.workingDirectory,
    workspaceRoot: context.workspaceRoot,
  });
  if (!isInside(context.workspaceRoot, absolutePath) && !isInside(context.workingDirectory, absolutePath)) {
    return { ...base, status: "failed", error: "Save generated images inside the workspace." } satisfies GenerateImageOutput;
  }
  // Refuse an existing file before spending time on the image.
  try {
    await fileSystem.stat({ path: absolutePath }, { signal: context.abortSignal });
    return {
      ...base,
      status: "failed",
      error: `${parsed.path} already exists. Choose a new file name; GenerateImage does not replace files.`,
    } satisfies GenerateImageOutput;
  } catch (error) {
    if (!isFileSystemPortError(error) || error.code !== "not_found") throw error;
  }
  let sourcePng: Uint8Array | undefined;
  let maskPng: Uint8Array | undefined;
  let controlPng: Uint8Array | undefined;
  let workspacePath: string | undefined;
  let workspaceRealPath: string | undefined;
  if (parsed.source_path || parsed.mask_path || parsed.control_path) {
    try {
      workspacePath = resolveWorkspacePath({
        inputPath: context.workspaceRoot,
        operation: "read",
        workingDirectory: context.workingDirectory,
        workspaceRoot: context.workspaceRoot,
      });
      const rootStat = await fileSystem.stat(
        { path: workspacePath },
        { signal: context.abortSignal },
      );
      if (rootStat.kind === "directory" && rootStat.realPath) workspaceRealPath = rootStat.realPath;
    } catch {
      workspaceRealPath = undefined;
    }
    if (!workspaceRealPath) {
      return { ...base, status: "failed", error: "GenerateImage could not verify the workspace before reading image inputs." } satisfies GenerateImageOutput;
    }
  }
  const confinedWorkspacePath = workspacePath;
  const confinedWorkspaceRealPath = workspaceRealPath;
  if (parsed.source_path || parsed.mask_path || parsed.control_path) {
    if (!confinedWorkspacePath || !confinedWorkspaceRealPath) {
      return {
        ...base,
        status: "failed",
        error: "GenerateImage could not verify the workspace before reading image inputs.",
      } satisfies GenerateImageOutput;
    }
    for (const target of [
      ...(parsed.source_path ? [{ field: "source image", path: parsed.source_path, key: "source" as const }] : []),
      ...(parsed.mask_path ? [{ field: "mask", path: parsed.mask_path, key: "mask" as const }] : []),
      ...(parsed.control_path ? [{ field: "control image", path: parsed.control_path, key: "control" as const }] : []),
    ]) {
      const absoluteInputPath = resolveWorkspacePath({
        inputPath: target.path,
        operation: "read",
        workingDirectory: context.workingDirectory,
        workspaceRoot: context.workspaceRoot,
      });
      const insideWorkspacePath = isInside(confinedWorkspacePath, absoluteInputPath);
      const insideWorkspaceRealPath = isInside(confinedWorkspaceRealPath, absoluteInputPath);
      if (!insideWorkspacePath && !insideWorkspaceRealPath) {
        return {
          ...base,
          status: "failed",
          error: `${target.field} must resolve inside the active workspace.`,
        } satisfies GenerateImageOutput;
      }
      let inputStat;
      try {
        inputStat = await fileSystem.stat({ path: absoluteInputPath }, { signal: context.abortSignal });
      } catch {
        return {
          ...base,
          status: "failed",
          error: `GenerateImage could not verify ${target.field} before reading it.`,
        } satisfies GenerateImageOutput;
      }
      if (
        inputStat.kind !== "file" ||
        !inputStat.realPath ||
        !isInside(confinedWorkspaceRealPath, inputStat.realPath)
      ) {
        return {
          ...base,
          status: "failed",
          error: `${target.field} must resolve inside the active workspace; symbolic links to outside files are refused.`,
        } satisfies GenerateImageOutput;
      }
      let read: Awaited<ReturnType<typeof fileSystem.readBinaryFile>>;
      try {
        read = await fileSystem.readBinaryFile(
          { path: inputStat.realPath, maxBytes: ENGINE_IMAGE_MAX_PNG_BYTES },
          { signal: context.abortSignal },
        );
      } catch (error) {
        if (isFileSystemPortError(error) && error.code === "too_large") {
          return {
            ...base,
            status: "failed",
            error: `The ${target.field} must be at most ${ENGINE_IMAGE_MAX_PNG_BYTES / (1024 * 1024)} MB.`,
          } satisfies GenerateImageOutput;
        }
        throw error;
      }
      if (read.content.length > ENGINE_IMAGE_MAX_PNG_BYTES || !isPngBytes(read.content)) {
        return {
          ...base,
          status: "failed",
          error: `The ${target.field} must be a valid PNG no larger than ${ENGINE_IMAGE_MAX_PNG_BYTES / (1024 * 1024)} MB.`,
        } satisfies GenerateImageOutput;
      }
      if (target.key === "source") sourcePng = read.content;
      else if (target.key === "mask") maskPng = read.content;
      else controlPng = read.content;
    }
  }
  if (parsed.source_artifact) {
    const readArtifact = context.artifactStore?.readToolResultBinaryArtifact;
    if (!readArtifact) {
      return { ...base, status: "failed", error: "This session cannot read conversation images by address." } satisfies GenerateImageOutput;
    }
    try {
      const artifact = await readArtifact.call(context.artifactStore, { uri: parsed.source_artifact }, { signal: context.abortSignal });
      if (artifact.bytes.length > ENGINE_IMAGE_MAX_PNG_BYTES || !isPngBytes(artifact.bytes)) {
        return {
          ...base,
          status: "failed",
          error: `The conversation image must be a PNG no larger than ${ENGINE_IMAGE_MAX_PNG_BYTES / (1024 * 1024)} MB; convert it to PNG first.`,
        } satisfies GenerateImageOutput;
      }
      sourcePng = artifact.bytes;
    } catch {
      return { ...base, status: "failed", error: `GenerateImage could not read the conversation image ${parsed.source_artifact}.` } satisfies GenerateImageOutput;
    }
  }
  const transparent = parsed.background === "transparent";
  let image;
  try {
    image = await port.generate({
      sessionId: String(context.sessionId),
      // A transparent result starts as the subject on a plain background, which the port then removes.
      prompt: transparent ? `${parsed.prompt}. Isolated subject on a plain, solid white background; no scenery, shadow or gradient.` : parsed.prompt,
      ...(transparent ? { background: "transparent" as const } : {}),
      ...(parsed.size ? { size: parsed.size } : {}),
      ...(parsed.steps !== undefined ? { steps: parsed.steps } : {}),
      ...(parsed.seed !== undefined ? { seed: parsed.seed } : {}),
      ...(sourcePng ? { sourcePng } : {}),
      ...(maskPng ? { maskPng } : {}),
      ...(parsed.strength !== undefined ? { strength: parsed.strength } : {}),
      ...(controlPng && parsed.control_type
        ? {
            control: {
              png: controlPng,
              type: parsed.control_type,
              ...(parsed.control_model !== undefined ? { model: parsed.control_model } : {}),
              ...(parsed.control_scale !== undefined ? { scale: parsed.control_scale } : {}),
            },
          }
        : {}),
      abortSignal: context.abortSignal,
    });
  } catch (error) {
    if (context.abortSignal.aborted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...base,
      status: error instanceof ImageGenerationUnavailableError ? "unavailable" : "failed",
      error: message,
    } satisfies GenerateImageOutput;
  }
  try {
    const written = await fileSystem.writeBinaryFile(
      { path: absolutePath, content: image.png, createParents: true, exclusive: true },
      { signal: context.abortSignal },
    );
    return {
      status: "success",
      filePath: parsed.path,
      absolutePath,
      width: image.width,
      height: image.height,
      seed: image.seed,
      steps: image.steps,
      model: image.model,
      seconds: image.seconds,
      bytes: written.bytesWritten,
      ...(transparent ? { background: "transparent" as const } : {}),
      ...(image.control ? { control: image.control } : {}),
      ...(image.conditioning ? { conditioningManifest: image.conditioning.manifestPath } : {}),
    } satisfies GenerateImageOutput;
  } catch (error) {
    if (isFileSystemPortError(error) && error.code === "already_exists") {
      return { ...base, status: "failed", error: `${parsed.path} was created meanwhile; nothing was replaced.` } satisfies GenerateImageOutput;
    }
    throw error;
  }
};

export function formatGenerateImageModelContent(output: unknown): string {
  const parsed = GenerateImageOutputSchema.safeParse(output);
  if (!parsed.success) return "GenerateImage returned an invalid result.";
  const data = parsed.data;
  if (data.status !== "success") {
    return `GenerateImage ${data.status === "unavailable" ? "is unavailable" : "failed"}: ${data.error ?? "unknown error"}`;
  }
  const facts = [
    data.model ? `model ${data.model}` : undefined,
    data.seed !== undefined ? `seed ${data.seed}` : undefined,
    data.steps !== undefined ? `${data.steps} steps` : undefined,
    data.seconds !== undefined ? `${data.seconds.toFixed(1)} s` : undefined,
    data.background === "transparent" ? "transparent background" : undefined,
    data.control ? `${data.control.type} ControlNet ${data.control.model} at scale ${data.control.scale}` : undefined,
    data.conditioningManifest ? `conditioning retained in ${data.conditioningManifest}` : undefined,
  ].filter(Boolean);
  // The exact saved path goes into the model context so a follow-up edit can pass it as source_path
  // (specs/orvlet-engine-images.md, "Image file paths").
  const saved = data.absolutePath && data.absolutePath !== data.filePath ? `${data.filePath} (${data.absolutePath})` : data.filePath;
  return `Saved a ${data.width}×${data.height} PNG to ${saved}${facts.length ? ` (${facts.join(", ")})` : ""}. The user sees it in the transcript. To change it later, pass this path as source_path.`;
}

export const generateImageToolEntry: ToolEntry = {
  capability: "Generate an image on this Mac and save it as a PNG in the workspace",
  metadata: {
    name: GENERATE_IMAGE_TOOL_NAME,
    description: GENERATE_IMAGE_DESCRIPTION,
    modelInstructions: [
      "Use GenerateImage when the user asks for a picture, illustration or icon; save it under a new .png path in the workspace. Use source_path for an image edit and mask_path to limit the edited region. Use control_path and control_type to follow a reference's edges, line art, depth or an OpenPose skeleton.",
    ],
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: GENERATE_IMAGE_TIMEOUT_MS,
    maxOutputBytes: 4_000,
    sideEffectScope: "workspace",
    riskLevel: "medium",
    needsApproval: true,
  },
  handler: generateImageHandler,
  formatModelContent: formatGenerateImageModelContent,
  inputSchema: GenerateImageInputJsonSchema,
  outputSchema: GenerateImageOutputJsonSchema,
  runtimeInputSchema: GenerateImageInputSchema,
  runtimeOutputSchema: GenerateImageOutputSchema,
  permission: {
    permission: "edit",
    reason: "GenerateImage writes a new PNG file in the workspace",
    riskLevel: "medium",
    sideEffectScope: "workspace",
    needsApproval: true,
    patternSources: ["path"],
    alwaysAllowPatternSources: ["path"],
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
    defaultMs: GENERATE_IMAGE_TIMEOUT_MS,
    maxMs: GENERATE_IMAGE_TIMEOUT_MS,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "GenerateImage was cancelled before the image was saved",
  },
  trace: {
    required: true,
    propagateToAdapters: false,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
