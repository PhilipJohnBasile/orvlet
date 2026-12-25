// GenerateImage results in the transcript (specs/orvlet-engine-images.md): parsing only, no React.
import { isGenerateImageToolName } from "@/lib/generatedMediaTools.js";
import type { ToolCallBlockRenderContext } from "@/ToolCallBlocks/shared.js";

type ToolCall = ToolCallBlockRenderContext["toolCallNode"]["toolCall"];

export interface GenerateImageView {
  status: string;
  filePath?: string;
  absolutePath?: string;
  width?: number;
  height?: number;
  seed?: number;
  steps?: number;
  model?: string;
  seconds?: number;
  transparent?: boolean;
  error?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonCandidate(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

export function isGenerateImageToolCall(toolCall: Pick<ToolCall, "toolName" | "kind">): boolean {
  return isGenerateImageToolName(toolCall.toolName) || isGenerateImageToolName(toolCall.kind);
}

const numberField = (record: Record<string, unknown>, key: string): number | undefined =>
  typeof record[key] === "number" ? record[key] : undefined;
const stringField = (record: Record<string, unknown>, key: string): string | undefined =>
  typeof record[key] === "string" && record[key].trim() ? record[key].trim() : undefined;

const SAVED_PATTERN =
  /^Saved a (\d+)×(\d+) PNG to (.+?)(?: \(([/~][^()\n]+|[A-Za-z]:[\\/][^()\n]+)\))?(?: \(([^()\n]+)\))?(?: with transparent background)?\. /u;

function parseSavedFacts(factsText: string | undefined): {
  model?: string;
  seed?: number;
  steps?: number;
  seconds?: number;
  transparent?: boolean;
} {
  if (!factsText) return {};
  const model = /(?:^|,\s*)model ([^,]+)/u.exec(factsText)?.[1]?.trim();
  const seedRaw = /(?:^|,\s*)seed (\d+)/u.exec(factsText)?.[1];
  const stepsRaw = /(?:^|,\s*)(\d+) steps\b/u.exec(factsText)?.[1];
  const secondsRaw = /(?:^|,\s*)([\d.]+) s\b/u.exec(factsText)?.[1];
  const transparent = /\btransparent background\b/iu.test(factsText);
  return {
    ...(model ? { model } : {}),
    ...(seedRaw ? { seed: Number(seedRaw) } : {}),
    ...(stepsRaw ? { steps: Number(stepsRaw) } : {}),
    ...(secondsRaw ? { seconds: Number(secondsRaw) } : {}),
    ...(transparent ? { transparent: true } : {}),
  };
}

/** The path a relative tool path names inside the workspace (the tool refuses paths outside it). */
export function absoluteImagePath(path: string, workspacePath: string | undefined): string | undefined {
  if (path.startsWith("/")) return path;
  if (!workspacePath) return undefined;
  return `${workspacePath.replace(/\/+$/u, "")}/${path.replace(/^\.\//u, "")}`;
}

/**
 * The result. The transcript carries the tool's model-facing text ("Saved a 512×512 PNG to …"),
 * which is parsed; a structured JSON output is read when a host provides one.
 */
export function readGenerateImageView(
  toolCall: Pick<ToolCall, "output" | "raw" | "status">,
  workspacePath?: string,
): GenerateImageView | null {
  const raw = isPlainRecord(toolCall.raw) ? toolCall.raw : null;
  for (const candidate of [toolCall.output, raw?.rawOutput]) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    const match = SAVED_PATTERN.exec(`${trimmed} `);
    if (match) {
      const [, width, height, filePath, explicitAbsPath, factsText] = match;
      const absolutePath = explicitAbsPath ?? absoluteImagePath(filePath!, workspacePath);
      const facts = parseSavedFacts(factsText);
      const transparent = facts.transparent || /\btransparent background\b/iu.test(trimmed);
      return {
        status: "success",
        filePath: filePath!,
        ...(absolutePath ? { absolutePath } : {}),
        width: Number(width),
        height: Number(height),
        ...(facts.model ? { model: facts.model } : {}),
        ...(facts.seed !== undefined ? { seed: facts.seed } : {}),
        ...(facts.steps !== undefined ? { steps: facts.steps } : {}),
        ...(facts.seconds !== undefined ? { seconds: facts.seconds } : {}),
        ...(transparent ? { transparent: true } : {}),
      };
    }
    const failed = /^GenerateImage (is unavailable|failed): (.*)$/su.exec(trimmed);
    if (failed) return { status: failed[1] === "failed" ? "failed" : "unavailable", error: failed[2]! };
  }
  for (const candidate of [toolCall.output, raw?.rawOutput, raw?.output, raw?.result]) {
    const record = parseJsonCandidate(candidate);
    if (!isPlainRecord(record) || typeof record.status !== "string") continue;
    const view: GenerateImageView = { status: record.status };
    for (const key of ["filePath", "absolutePath", "model", "error"] as const) {
      const value = stringField(record, key);
      if (value) view[key] = value;
    }
    if (!view.absolutePath && view.filePath) {
      const absolutePath = absoluteImagePath(view.filePath, workspacePath);
      if (absolutePath) view.absolutePath = absolutePath;
    }
    for (const key of ["width", "height", "seed", "steps", "seconds"] as const) {
      const value = numberField(record, key);
      if (value !== undefined) view[key] = value;
    }
    if (record.transparent === true || record.background === "transparent") {
      view.transparent = true;
    }
    return view;
  }
  return null;
}

export interface GenerateImageInputView {
  prompt?: string;
  path?: string;
  /** An edit (specs/orvlet-engine-image-editing.md): the PNG that was edited, never changed. */
  sourcePath?: string;
  /** Conversation artifact edited via `source_artifact` (specs/orvlet-engine-images.md). */
  sourceArtifact?: string;
  /** White areas of this PNG were edited; requires `sourcePath` or `sourceArtifact`. */
  maskPath?: string;
  strength?: number;
  background?: "opaque" | "transparent";
  controlPath?: string;
  controlType?: string;
  controlScale?: number;
}

/** "Source art/photo.png · mask art/mask.png (white areas change) · strength 0.6" for an edit. */
export function describeImageEdit(input: GenerateImageInputView): string | undefined {
  const sourceLabel = input.sourcePath
    ? `Source ${input.sourcePath}`
    : input.sourceArtifact
      ? "Source conversation image"
      : undefined;
  if (!sourceLabel) return undefined;
  return [
    sourceLabel,
    input.maskPath ? `mask ${input.maskPath} (white areas change)` : "whole image",
    input.strength !== undefined ? `strength ${input.strength}` : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Describes ControlNet guidance inputs when present. */
export function describeImageControl(input: GenerateImageInputView): string | undefined {
  if (!input.controlPath) return undefined;
  return [
    `Control ${input.controlPath}`,
    input.controlType ? `type ${input.controlType}` : undefined,
    input.controlScale !== undefined ? `scale ${input.controlScale}` : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function readGenerateImageInput(toolCall: Pick<ToolCall, "input" | "raw">): GenerateImageInputView {
  const raw = isPlainRecord(toolCall.raw) ? toolCall.raw : null;
  for (const candidate of [toolCall.input, raw?.rawInput, raw?.input]) {
    const record = parseJsonCandidate(candidate);
    if (isPlainRecord(record)) {
      const sourcePath = stringField(record, "source_path");
      const sourceArtifact = stringField(record, "source_artifact");
      const hasSource = Boolean(sourcePath || sourceArtifact);
      const maskPath = hasSource ? stringField(record, "mask_path") : undefined;
      const strength = hasSource ? numberField(record, "strength") : undefined;
      const rawBg = stringField(record, "background");
      const background = rawBg === "transparent" || rawBg === "opaque" ? rawBg : undefined;
      const controlPath = stringField(record, "control_path");
      const controlType = controlPath ? stringField(record, "control_type") : undefined;
      const controlScale = controlPath ? numberField(record, "control_scale") : undefined;
      return {
        ...(stringField(record, "prompt") ? { prompt: stringField(record, "prompt") } : {}),
        ...(stringField(record, "path") ? { path: stringField(record, "path") } : {}),
        ...(sourcePath ? { sourcePath } : {}),
        ...(sourceArtifact ? { sourceArtifact } : {}),
        ...(maskPath ? { maskPath } : {}),
        ...(strength !== undefined ? { strength } : {}),
        ...(background ? { background } : {}),
        ...(controlPath ? { controlPath } : {}),
        ...(controlType ? { controlType } : {}),
        ...(controlScale !== undefined ? { controlScale } : {}),
      };
    }
  }
  return {};
}
