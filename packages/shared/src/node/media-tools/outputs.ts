// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Shared rules for what a media tool wrote (specs/media-tool-routes.md, "Outputs").
import {
  MEDIA_TOOL_MAX_OUTPUT_BYTES,
  mediaToolOutputMime,
  type MediaToolModality,
} from "../../media-tool-routes.js";

export interface MediaToolOutputEntry {
  name: string;
  bytes: number;
}

export interface MediaToolOutputFile {
  fileName: string;
  mime: string;
  bytes: Uint8Array;
}

export interface MediaToolRunResult {
  outputs: MediaToolOutputFile[];
  /** The tool's report.json, when it wrote a JSON object (at most 64 KiB). */
  report?: Record<string, unknown>;
}

export class MediaToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MediaToolError";
  }
}

/** The tool was stopped because the caller cancelled. */
export class MediaToolCancelledError extends Error {
  constructor(message = "Cancelled.") {
    super(message);
    this.name = "MediaToolCancelledError";
  }
}

/** Checks the listed outputs: 1..maxCount files, safe names, the modality's media type, bounded size. */
export function checkToolOutputs(
  entries: readonly MediaToolOutputEntry[],
  modality: MediaToolModality,
  maxCount: number,
): { name: string; bytes: number; mime: string }[] {
  if (entries.length === 0) throw new MediaToolError("The tool finished but wrote no output.");
  if (entries.length > maxCount) throw new MediaToolError(`The tool wrote ${entries.length} outputs; the route allows at most ${maxCount}.`);
  return [...entries]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => {
      const kind = mediaToolOutputMime(entry.name, modality);
      if ("problem" in kind) throw new MediaToolError(kind.problem);
      if (entry.bytes <= 0) throw new MediaToolError(`The tool wrote an empty ${entry.name}.`);
      if (entry.bytes > MEDIA_TOOL_MAX_OUTPUT_BYTES) throw new MediaToolError(`${entry.name} is larger than ${MEDIA_TOOL_MAX_OUTPUT_BYTES / (1024 * 1024)} MB.`);
      return { ...entry, mime: kind.mime };
    });
}

export function parseToolReport(text: string | undefined): Record<string, unknown> | undefined {
  if (!text?.trim()) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Input file names inside the job folder: `NN-<safe name>`. */
export function inputFileName(index: number, name: string): string {
  const safe = name.replace(/[^A-Za-z0-9._-]/gu, "_").replace(/^[.-]+/u, "").slice(0, 80) || "input";
  return `${String(index + 1).padStart(2, "0")}-${safe}`;
}
