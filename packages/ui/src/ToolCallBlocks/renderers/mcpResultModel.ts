// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure readers behind the MCP tool result card (specs/mcp-result-card.md, row 2080): the call's argument
// list, the ordered text and structured content of a result, the size rules of the JSON tree and the
// "needs sign-in" check of a failure. The renderer draws; nothing here touches the DOM.

export const MCP_TREE_FULL_EXPAND_NODE_LIMIT = 40;
export const MCP_TREE_CHILD_PAGE = 100;
const ERROR_PREFIX = "MCP tool returned an error:\n";
const STRUCTURED_MARKER = "Structured content:\n";
const ARGS_SUMMARY_CHARS = 100;

export interface McpArgumentEntry {
  key: string;
  /** Strings as written, everything else as indented JSON. */
  value: string;
}

/** The call's arguments as a key/value list; a non-object input is one entry named "input". */
export function mcpArgumentEntries(input: unknown): McpArgumentEntry[] {
  if (input === undefined || input === null) return [];
  if (typeof input !== "object" || Array.isArray(input)) return [{ key: "input", value: formatValue(input) }];
  return Object.entries(input as Record<string, unknown>).map(([key, value]) => ({ key, value: formatValue(value) }));
}

function formatValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

/** One line `key=JSON` summary of the arguments, cut at 100 characters. */
export function mcpArgsSummary(input: unknown): string {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return "";
  const pairs = Object.entries(input as Record<string, unknown>)
    .map(([key, value]) => `${key}=${JSON.stringify(value) ?? String(value)}`)
    .join(" ");
  return pairs.length > ARGS_SUMMARY_CHARS ? `${pairs.slice(0, ARGS_SUMMARY_CHARS - 1)}…` : pairs;
}

export interface McpResultView {
  /** The text blocks in order (blank-line free), without the error prefix and the structured part. */
  text: string;
  /** Parsed `structuredContent`, when the result carried informative structured content. */
  structured?: unknown;
  /** The runtime marked the call as an error result. */
  isError: boolean;
}

/**
 * Splits the text the runtime shows for an MCP result: an optional "MCP tool returned an error:" prefix,
 * the content text, and a final "Structured content:" block holding JSON. A tail that is not valid JSON
 * stays part of the text, so nothing the server wrote is dropped.
 */
export function readMcpResultText(output: unknown): McpResultView | null {
  if (typeof output !== "string") return null;
  let rest = output;
  const isError = rest.startsWith(ERROR_PREFIX);
  if (isError) rest = rest.slice(ERROR_PREFIX.length);
  const at = rest.lastIndexOf(STRUCTURED_MARKER);
  if (at === 0 || (at > 0 && rest[at - 1] === "\n")) {
    const tail = rest.slice(at + STRUCTURED_MARKER.length).trim();
    try {
      const structured: unknown = JSON.parse(tail);
      return { text: rest.slice(0, at).replace(/\n+$/u, ""), structured, isError };
    } catch {
      // Not JSON: keep it as text.
    }
  }
  return { text: rest, isError };
}

export type JsonKind = "object" | "array" | "string" | "number" | "boolean" | "null";

export function jsonKind(value: unknown): JsonKind {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  switch (typeof value) {
    case "object":
      return "object";
    case "string":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    default:
      return "null";
  }
}

export function jsonChildren(value: unknown): Array<[string, unknown]> {
  if (Array.isArray(value)) return value.map((item, index): [string, unknown] => [String(index), item]);
  if (value !== null && typeof value === "object") return Object.entries(value as Record<string, unknown>);
  return [];
}

/** Count of nodes (containers and leaves) in a JSON value, stopping above `limit`. */
export function countJsonNodes(value: unknown, limit = MCP_TREE_FULL_EXPAND_NODE_LIMIT + 1): number {
  let count = 0;
  const visit = (node: unknown) => {
    if (count > limit) return;
    count += 1;
    for (const [, child] of jsonChildren(node)) visit(child);
  };
  visit(value);
  return count;
}

/** JSON-pointer style id of a node: "" for the root, "/a/0" below it. */
export function jsonPointer(parent: string, key: string): string {
  return `${parent}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`;
}

/**
 * The container ids open when the tree is first revealed: a tree of at most 40 nodes opens fully, a larger
 * one only its top level.
 */
export function initialOpenPointers(value: unknown): Set<string> {
  const open = new Set<string>();
  if (jsonChildren(value).length === 0) return open;
  open.add("");
  if (countJsonNodes(value) > MCP_TREE_FULL_EXPAND_NODE_LIMIT) return open;
  const visit = (node: unknown, pointer: string) => {
    for (const [key, child] of jsonChildren(node)) {
      if (jsonChildren(child).length > 0) {
        const childPointer = jsonPointer(pointer, key);
        open.add(childPointer);
        visit(child, childPointer);
      }
    }
  };
  visit(value, "");
  return open;
}

/** Children shown for a branch: the first 100 until "Show all" is pressed. */
export function visibleJsonChildren(
  value: unknown,
  showAll: boolean,
): { shown: Array<[string, unknown]>; hidden: number } {
  const all = jsonChildren(value);
  if (showAll || all.length <= MCP_TREE_CHILD_PAGE) return { shown: all, hidden: 0 };
  return { shown: all.slice(0, MCP_TREE_CHILD_PAGE), hidden: all.length - MCP_TREE_CHILD_PAGE };
}

const SIGN_IN_PATTERNS: readonly RegExp[] = [
  /\b(?:requires?|needs?|needed|required)\s+(?:a\s+)?(?:sign[- ]?in|log[- ]?in|authori[sz]ation|authentication)\b/iu,
  /\bnot (?:signed in|authenticated|logged in|authori[sz]ed)\b/iu,
  /\bunauthori[sz]ed\b/iu,
  /\b(?:sign[- ]?in|log[- ]?in) (?:to|with|again|first)\b/iu,
  /\boauth\b[^.\n]*\b(?:expired|required|failed|authori[sz]ation)\b/iu,
  /\bHTTP 401\b|\b401\b[^\n]*(?:auth|unauthori)/iu,
];

/** True when a failed call's text says the server needs the user to sign in. */
export function mcpFailureNeedsSignIn(text: string | undefined): boolean {
  return Boolean(text) && SIGN_IN_PATTERNS.some((pattern) => pattern.test(text!));
}

export interface McpResultImageItem {
  dataUrl: string;
  mediaType: string;
  alt: string;
}

const MAX_MCP_RESULT_IMAGES = 8;
const SAFE_MCP_RASTER_MIME_TYPES: Readonly<Record<string, string>> = {
  "image/png": "image/png",
  "image/jpeg": "image/jpeg",
  "image/jpg": "image/jpeg",
  "image/gif": "image/gif",
  "image/webp": "image/webp",
  "image/avif": "image/avif",
};
const BASE64_DATA_PATTERN = /^[A-Za-z0-9+/=\s]+$/u;

function collectMcpImagesFromValue(value: unknown, out: McpResultImageItem[], depth = 0): void {
  if (depth > 4 || out.length >= MAX_MCP_RESULT_IMAGES || value === null || value === undefined) return;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (out.length >= MAX_MCP_RESULT_IMAGES) break;
      collectMcpImagesFromValue(item, out, depth + 1);
    }
    return;
  }
  if (typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  if (record.type === "image") {
    const rawMime = typeof record.mimeType === "string"
      ? record.mimeType
      : typeof record.mediaType === "string"
        ? record.mediaType
        : "";
    const safeMime = SAFE_MCP_RASTER_MIME_TYPES[rawMime.trim().toLowerCase()];
    const rawData = typeof record.data === "string" ? record.data.trim() : "";
    if (safeMime && rawData.length > 0 && BASE64_DATA_PATTERN.test(rawData)) {
      const compact = rawData.replace(/\s+/gu, "");
      const alt =
        typeof record.alt === "string" && record.alt.trim()
          ? record.alt.trim().slice(0, 120)
          : `MCP image ${out.length + 1}`;
      out.push({
        dataUrl: `data:${safeMime};base64,${compact}`,
        mediaType: safeMime,
        alt,
      });
    }
    return;
  }
  if (record.content !== undefined) collectMcpImagesFromValue(record.content, out, depth + 1);
  if (record.rawOutput !== undefined) collectMcpImagesFromValue(record.rawOutput, out, depth + 1);
  if (record.result !== undefined) collectMcpImagesFromValue(record.result, out, depth + 1);
}

/**
 * Extracts up to 8 safe raster image blocks (`image/png`, `image/jpeg`, `image/gif`, `image/webp`,
 * `image/avif`) from an MCP tool result for inline rendering (specs/mcp-image-results.md).
 * SVG and HTML payloads are explicitly refused.
 */
export function readMcpResultImages(output: unknown, raw: unknown): McpResultImageItem[] {
  const images: McpResultImageItem[] = [];
  collectMcpImagesFromValue(raw, images);
  if (images.length === 0) {
    collectMcpImagesFromValue(output, images);
  }
  return images;
}
