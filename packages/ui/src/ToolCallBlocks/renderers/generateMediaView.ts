// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// GenerateMedia results in the transcript (specs/media-creation-jobs.md): pure parsing only, no React.
import { getMediaPreviewFormat } from "@orvlet/shared";
import { isImagePreviewPath } from "@/lib/codeViewer.js";
import { isGenerateMediaToolName } from "@/lib/generatedMediaTools.js";
import type { ToolCallBlockRenderContext } from "@/ToolCallBlocks/shared.js";
import { absoluteImagePath } from "./generateImageView.js";

type ToolCall = ToolCallBlockRenderContext["toolCallNode"]["toolCall"];

export type GenerateMediaModality = "image" | "audio" | "music" | "video" | "model3d";
export type GenerateMediaArtifactKind = "image" | "audio" | "video" | "other";

export interface GenerateMediaArtifactView {
  path: string;
  absolutePath?: string;
  mime: string;
  bytes?: number;
  kind: GenerateMediaArtifactKind;
}

export interface GenerateMediaView {
  status: string;
  jobId?: string;
  routeId?: string;
  model?: string;
  artifacts: GenerateMediaArtifactView[];
  error?: string;
}

export interface GenerateMediaInputView {
  prompt?: string;
  modality?: GenerateMediaModality;
  routeId?: string;
  count?: number;
  durationSeconds?: number;
  size?: string;
  voice?: string;
  referencePath?: string;
  controlType?: string;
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

const stringField = (record: Record<string, unknown>, key: string): string | undefined =>
  typeof record[key] === "string" && record[key].trim() ? record[key].trim() : undefined;
const numberField = (record: Record<string, unknown>, key: string): number | undefined =>
  typeof record[key] === "number" && Number.isFinite(record[key]) ? record[key] : undefined;

export function isGenerateMediaToolCall(toolCall: Pick<ToolCall, "toolName" | "kind">): boolean {
  return isGenerateMediaToolName(toolCall.toolName) || isGenerateMediaToolName(toolCall.kind);
}

export function classifyMediaArtifactKind(path: string, mime?: string): GenerateMediaArtifactKind {
  const normalizedMime = mime?.toLowerCase().trim() ?? "";
  if (normalizedMime.startsWith("image/")) return "image";
  if (normalizedMime.startsWith("audio/")) return "audio";
  if (normalizedMime.startsWith("video/")) return "video";
  if (isImagePreviewPath(path)) return "image";
  const format = getMediaPreviewFormat(path);
  if (format?.kind === "audio") return "audio";
  if (format?.kind === "video") return "video";
  return "other";
}

function normalizeArtifact(
  path: string,
  mime: string,
  bytes: number | undefined,
  workspacePath: string | undefined,
): GenerateMediaArtifactView {
  const absolutePath = absoluteImagePath(path, workspacePath);
  return {
    path,
    ...(absolutePath ? { absolutePath } : {}),
    mime,
    ...(bytes !== undefined ? { bytes } : {}),
    kind: classifyMediaArtifactKind(path, mime),
  };
}

const JOB_SUMMARY_PATTERN =
  /^Job\s+(\S+)\s+on\s+(\S+)\s+\(model\s+(.+?)\)\s+kept:\s+(.+?)\.\s+Each file has a \.provenance\.json next to it\.?$/u;
const ARTIFACT_ENTRY_PATTERN = /([^,]+?)\s+\(([^,()]+),\s*(\d+)\s+bytes\)/gu;

function parseSummaryArtifacts(listText: string, workspacePath: string | undefined): GenerateMediaArtifactView[] {
  const artifacts: GenerateMediaArtifactView[] = [];
  for (const match of listText.matchAll(ARTIFACT_ENTRY_PATTERN)) {
    const rawPath = match[1]?.trim();
    const mime = match[2]?.trim() || "application/octet-stream";
    const bytes = Number(match[3]);
    if (!rawPath) continue;
    artifacts.push(normalizeArtifact(rawPath, mime, Number.isFinite(bytes) ? bytes : undefined, workspacePath));
  }
  return artifacts;
}

export function readGenerateMediaView(
  toolCall: Pick<ToolCall, "output" | "raw" | "status">,
  workspacePath?: string,
): GenerateMediaView | null {
  const raw = isPlainRecord(toolCall.raw) ? toolCall.raw : null;
  for (const candidate of [toolCall.output, raw?.rawOutput, raw?.output, raw?.result]) {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      const failed = /^GenerateMedia (is unavailable|failed): (.*)$/su.exec(trimmed);
      if (failed) {
        return {
          status: failed[1] === "failed" ? "failed" : "unavailable",
          artifacts: [],
          error: failed[2]!,
        };
      }
      const summary = JOB_SUMMARY_PATTERN.exec(trimmed);
      if (summary) {
        const [, jobId, routeId, model, filesText] = summary;
        return {
          status: "success",
          jobId: jobId!,
          routeId: routeId!,
          model: model!,
          artifacts: parseSummaryArtifacts(filesText!, workspacePath),
        };
      }
    }
    const record = parseJsonCandidate(candidate);
    if (!isPlainRecord(record) || typeof record.status !== "string") continue;
    const rawArtifacts = Array.isArray(record.artifacts) ? record.artifacts : [];
    const artifacts: GenerateMediaArtifactView[] = rawArtifacts.flatMap((entry) => {
      if (!isPlainRecord(entry)) return [];
      const path = stringField(entry, "path");
      if (!path) return [];
      const mime = stringField(entry, "mime") ?? stringField(entry, "mediaType") ?? "application/octet-stream";
      const bytes = numberField(entry, "bytes");
      return [normalizeArtifact(path, mime, bytes, workspacePath)];
    });
    return {
      status: record.status,
      ...(stringField(record, "jobId") ? { jobId: stringField(record, "jobId") } : {}),
      ...(stringField(record, "routeId") ? { routeId: stringField(record, "routeId") } : {}),
      ...(stringField(record, "model") ? { model: stringField(record, "model") } : {}),
      ...(stringField(record, "error") ? { error: stringField(record, "error") } : {}),
      artifacts,
    };
  }
  return null;
}

export function readGenerateMediaInput(toolCall: Pick<ToolCall, "input" | "raw">): GenerateMediaInputView {
  const raw = isPlainRecord(toolCall.raw) ? toolCall.raw : null;
  for (const candidate of [toolCall.input, raw?.rawInput, raw?.input]) {
    const record = parseJsonCandidate(candidate);
    if (!isPlainRecord(record)) continue;
    const rawModality = stringField(record, "modality");
    const modality: GenerateMediaModality | undefined =
      rawModality === "image" || rawModality === "audio" || rawModality === "music" || rawModality === "video" || rawModality === "model3d"
        ? rawModality
        : undefined;
    return {
      ...(stringField(record, "prompt") ? { prompt: stringField(record, "prompt") } : {}),
      ...(modality ? { modality } : {}),
      ...(stringField(record, "route_id") ? { routeId: stringField(record, "route_id") } : {}),
      ...(numberField(record, "count") !== undefined ? { count: numberField(record, "count") } : {}),
      ...(numberField(record, "duration_seconds") !== undefined
        ? { durationSeconds: numberField(record, "duration_seconds") }
        : {}),
      ...(stringField(record, "size") ? { size: stringField(record, "size") } : {}),
      ...(stringField(record, "voice") ? { voice: stringField(record, "voice") } : {}),
      ...(stringField(record, "reference_path") ? { referencePath: stringField(record, "reference_path") } : {}),
      ...(stringField(record, "control_type") ? { controlType: stringField(record, "control_type") } : {}),
    };
  }
  return {};
}
