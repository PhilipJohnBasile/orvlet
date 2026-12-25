// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure tool-name and pinning matchers for generated image and generated media tool calls
// (specs/orvlet-engine-images.md, specs/media-creation-jobs.md). Shared by v4 timeline flow
// ordering, reading-mode filters, and tool-card renderers without cross-layer imports.

const GENERATE_IMAGE_NAMESPACED_PATTERN =
  /(?:^|__|[.:/])generate[_-]?image$|^mcp_[a-z0-9-]+_generate[_-]?image$/iu;
const GENERATE_MEDIA_NAMESPACED_PATTERN =
  /(?:^|__|[.:/])generate[_-]?media$|^mcp_[a-z0-9-]+_generate[_-]?media$/iu;

export function isGenerateImageToolName(name: string | null | undefined): boolean {
  if (typeof name !== "string") return false;
  const trimmed = name.trim();
  if (!trimmed) return false;
  return (
    trimmed.toLowerCase().replace(/[^a-z]/gu, "") === "generateimage" ||
    GENERATE_IMAGE_NAMESPACED_PATTERN.test(trimmed)
  );
}

export function isGenerateMediaToolName(name: string | null | undefined): boolean {
  if (typeof name !== "string") return false;
  const trimmed = name.trim();
  if (!trimmed) return false;
  return (
    trimmed.toLowerCase().replace(/[^a-z]/gu, "") === "generatemedia" ||
    GENERATE_MEDIA_NAMESPACED_PATTERN.test(trimmed)
  );
}

function readRowOutputText(output: unknown): string {
  if (typeof output === "string") return output.trim();
  if (typeof output === "object" && output !== null && "text" in output) {
    const text = (output as { text?: unknown }).text;
    if (typeof text === "string") return text.trim();
  }
  return "";
}

function outputLooksFailedOrUnavailable(output: unknown): boolean {
  const text = readRowOutputText(output);
  if (!text) return false;
  if (/^Generate(?:Image|Media) (?:failed|is unavailable):/iu.test(text)) return true;
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as { status?: unknown };
      if (typeof parsed.status === "string" && parsed.status !== "success") return true;
    } catch {
      // Ignore non-JSON text.
    }
  }
  return false;
}

/**
 * True for completed `GenerateImage` or `GenerateMedia` tool rows that succeeded and produced
 * user-facing media; pinned outside collapsed work history and kept visible in "Hide tool calls".
 */
export function isPinnedGeneratedMediaToolRow(row: {
  kind?: string;
  toolName?: string;
  status?: string;
  output?: { text?: string } | string | null;
}): boolean {
  if (row.kind !== "toolCall") return false;
  if (row.status !== "success") return false;
  if (!isGenerateImageToolName(row.toolName) && !isGenerateMediaToolName(row.toolName)) return false;
  return !outputLooksFailedOrUnavailable(row.output);
}
