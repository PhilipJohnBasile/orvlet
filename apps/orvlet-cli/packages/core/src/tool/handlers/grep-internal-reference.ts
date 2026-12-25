// Grep over an internal reference (specs/internal-references.md): the reference is read exactly as
// Read reads it (same scope, Host routing and secret rules), then its lines are searched in memory.
import { resolve } from "node:path";
import type { GrepInput, GrepOutput } from "@orvlet/contracts";
import {
  readInternalReference,
  readInternalReferenceOf,
  type InternalReferenceSources,
} from "./read-internal-reference.js";
import type { ToolExecutionContext } from "../types.js";
import { wrapUntrustedText } from "../executor/untrusted-web-content.js";

const DEFAULT_HEAD_LIMIT = 250;

function compile(input: GrepInput): RegExp {
  const flags = `${input["-i"] ? "i" : ""}${input.multiline ? "s" : ""}u`;
  try {
    return new RegExp(input.pattern, flags);
  } catch {
    // ripgrep syntax that JavaScript does not accept is searched literally.
    return new RegExp(input.pattern.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), flags);
  }
}

/** Grep output for a reference path, or undefined when the path is not a handler reference. */
export async function grepInternalReference(
  input: GrepInput,
  context: ToolExecutionContext,
  sources: InternalReferenceSources,
): Promise<GrepOutput | undefined> {
  if (!input.path) return undefined;
  const reference = readInternalReferenceOf(input.path);
  if (!reference) return undefined;
  const startedAt = Date.now();
  const read = await readInternalReference(reference, input.path, context, sources);
  const lines = read.content.split("\n");
  const pattern = compile(input);
  const matched = lines.flatMap((line, index) => (pattern.test(line) ? [index] : []));
  const mode = input.output_mode ?? "files_with_matches";
  const base = {
    mode,
    durationMs: Date.now() - startedAt,
    numFiles: matched.length > 0 ? 1 : 0,
    filenames: mode === "files_with_matches" && matched.length > 0 ? [input.path] : [],
    truncated: false,
    numMatches: matched.length,
  } satisfies GrepOutput;
  if (mode === "count") return { ...base, content: matched.length > 0 ? `${input.path}:${matched.length}` : "" };
  if (mode !== "content") return base;
  const before = input["-B"] ?? input.context ?? input["-C"] ?? 0;
  const after = input["-A"] ?? input.context ?? input["-C"] ?? 0;
  const shown = new Set<number>();
  for (const index of matched) {
    for (let line = Math.max(0, index - before); line <= Math.min(lines.length - 1, index + after); line += 1) {
      shown.add(line);
    }
  }
  const numbered = input["-n"] ?? true;
  const all = [...shown].sort((left, right) => left - right).map((index) =>
    numbered ? `${input.path}:${index + 1}:${lines[index]}` : `${input.path}:${lines[index]}`,
  );
  const offset = input.offset ?? 0;
  const limit = input.head_limit ?? DEFAULT_HEAD_LIMIT;
  const page = all.slice(offset, offset + limit);
  const content = page.join("\n");
  return {
    ...base,
    content: reference.kind === "github" && content ? wrapUntrustedText("Grep", content) : content,
    numLines: page.length,
    truncated: offset + limit < all.length,
    ...(input.head_limit !== undefined ? { appliedLimit: limit } : {}),
    ...(input.offset !== undefined ? { appliedOffset: offset } : {}),
  };
}

/** `file://` inside the workspace becomes its path, as for Read. */
export function resolveGrepFileReference(path: string | undefined): string | undefined {
  if (!path?.toLowerCase().startsWith("file://")) return path;
  try {
    return resolve(decodeURIComponent(new URL(path).pathname));
  } catch {
    return path;
  }
}
