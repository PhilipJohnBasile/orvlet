// ============================================================
// Live security guidance after edits (specs/live-security-guidance.md, row 1776): checks the lines an
// Edit/Write added against the local security_scan rules and adds a warning to the tool result. It
// never blocks, reverts or fails the edit.
// ============================================================

import { isAbsolute, relative, resolve } from "node:path";
import type { FormatterPort, ModelMessageContent } from "@orvlet/contracts";
import { isSecretFilePath } from "../../permission/secret-files.js";
import { toolTrace } from "../multi-file-change.js";
import type { RawSecurityFinding } from "../security-scan/baseline.js";
import { scanText } from "../security-scan/rules.js";
import { ScopedGuidance } from "../security-scan/scoped-guidance.js";
import type { ToolEntry, ToolExecutionContext } from "../types.js";

export const SECURITY_GUIDANCE_MAX_FINDINGS = 10;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 50;

/** 1-based numbers of the lines in `after` that are not in `before` (multiset difference). */
export function addedLineNumbers(before: string | null, after: string): Set<number> {
  const added = new Set<number>();
  const afterLines = after.split(/\r?\n/u);
  if (before === null) {
    afterLines.forEach((_line, index) => added.add(index + 1));
    return added;
  }
  const remaining = new Map<string, number>();
  for (const line of before.split(/\r?\n/u)) remaining.set(line, (remaining.get(line) ?? 0) + 1);
  afterLines.forEach((line, index) => {
    const count = remaining.get(line) ?? 0;
    if (count > 0) remaining.set(line, count - 1);
    else added.add(index + 1);
  });
  return added;
}

/**
 * Wraps a file-writing tool. The output object, display and approvals are unchanged; only the
 * model-visible text gains the warning. With the setting off this adds one cached settings read.
 */
export function withSecurityGuidanceAfterEdit(entry: ToolEntry, port: FormatterPort): ToolEntry {
  const warnings = new WeakMap<object, string>();
  const formatBase = (output: unknown): ModelMessageContent =>
    entry.formatModelContent ? entry.formatModelContent(output) : JSON.stringify(output);
  return {
    ...entry,
    handler: async (input, context) => {
      const output = await entry.handler(input, context);
      if (!isRecord(output) || output.result === false) return output;
      try {
        const warning = await guidanceFor(port, context, output);
        if (warning) warnings.set(output, warning);
      } catch {
        // The check must never fail an edit that was already saved.
      }
      return output;
    },
    formatModelContent: (output) => {
      const base = formatBase(output);
      const warning = isRecord(output) ? warnings.get(output) : undefined;
      if (!warning) return base;
      return typeof base === "string" ? `${base}\n\n${warning}` : [...base, { type: "text", text: warning }];
    },
  };
}

interface ChangedFile {
  path: string;
  /** The content before the edit; null for a new file. */
  before: string | null;
  /** The content after the edit when the tool reported it; otherwise it is read from the file. */
  after?: string;
}

/** The files a file-writing tool's output says it changed: Edit/Write/HashlineEdit or ApplyPatch/ast_edit. */
function changedFiles(output: Record<string, unknown>): ChangedFile[] {
  if (typeof output.filePath === "string") {
    return [{ path: output.filePath, before: typeof output.originalFile === "string" ? output.originalFile : null }];
  }
  if (!Array.isArray(output.checkpointFiles)) return [];
  const files: ChangedFile[] = [];
  for (const entry of output.checkpointFiles) {
    if (!isRecord(entry) || typeof entry.filePath !== "string" || typeof entry.content !== "string") continue;
    files.push({ path: entry.filePath, before: typeof entry.originalFile === "string" ? entry.originalFile : null, after: entry.content });
  }
  return files;
}

async function guidanceFor(port: FormatterPort, context: ToolExecutionContext, output: Record<string, unknown>): Promise<string | undefined> {
  const fileSystem = context.fileSystemPort;
  const changed = changedFiles(output);
  if (!fileSystem || changed.length === 0 || typeof port.securityGuidanceEnabled !== "function") return undefined;
  const workspace = {
    workspaceRoot: context.workspaceRoot,
    ...(context.workspaceIdentity ? { workspaceIdentity: context.workspaceIdentity } : {}),
  };
  if (!(await port.securityGuidanceEnabled(workspace))) return undefined;
  const guidance = new ScopedGuidance(async (file) => {
    try {
      return (await fileSystem.readTextFile({ path: resolve(context.workspaceRoot, file), maxBytes: 64 * 1024, trace: toolTrace(context) }, { signal: context.abortSignal })).content;
    } catch {
      return undefined;
    }
  });
  const findings: RawSecurityFinding[] = [];
  for (const file of changed.slice(0, MAX_FILES)) {
    const absolute = isAbsolute(file.path) ? file.path : resolve(context.workingDirectory, file.path);
    const rel = relative(resolve(context.workspaceRoot), absolute);
    if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel) || isSecretFilePath(absolute)) continue;
    let content = file.after;
    if (content === undefined) {
      const read = await fileSystem.readTextFile({ path: absolute, maxBytes: MAX_FILE_BYTES, trace: toolTrace(context) }, { signal: context.abortSignal });
      if (read.truncated || read.sizeBytes > MAX_FILE_BYTES) continue;
      content = read.content;
    }
    if (content.length > MAX_FILE_BYTES || content.slice(0, 8192).includes("\0")) continue;
    const added = addedLineNumbers(file.before, content);
    if (added.size === 0) continue;
    const shown = rel.split(/[\\/]/u).join("/");
    if (await guidance.ignoresFile(shown)) continue;
    findings.push(...(await guidance.steer(shown, scanText(shown, content, added))));
  }
  if (findings.length === 0) return undefined;
  const listed = findings.slice(0, SECURITY_GUIDANCE_MAX_FINDINGS);
  return [
    `Security guidance: ${findings.length} possible issue${findings.length === 1 ? "" : "s"} in the lines you just added (heuristic leads, not proof; the edit was kept).`,
    ...listed.map((finding) => `${finding.file}:${finding.line} [${finding.severity}] ${finding.rule} - ${finding.message}`),
    ...(findings.length > listed.length ? [`${findings.length - listed.length} more not shown.`] : []),
  ].join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
