// ============================================================
// PreviewMockup tool entry (specs/mockup-preview.md)
// ============================================================
// Checks that the named HTML mockups exist inside the git-ignored scratch folder and tells the chat to
// show them. It writes nothing: the agent creates the files (and the folder's `.gitignore`) with Write.

import { posix } from "node:path";
import {
  MOCKUP_MAX_BYTES,
  MOCKUP_SCRATCH_DIR,
  PREVIEW_MOCKUP_TOOL_NAME,
  PreviewMockupInputJsonSchema,
  PreviewMockupInputSchema,
  PreviewMockupOutputJsonSchema,
  PreviewMockupOutputSchema,
  isFileSystemPortError,
  type ModelMessageContent,
  type PreviewMockupOutput,
} from "@orvlet/contracts";
import type { ToolEntry, ToolHandler } from "../types.js";
import { resolveInsideWorkspace } from "./spec-graph-support.js";

const TIMEOUT_MS = 30_000;

/** A checked scratch-relative path (forward slashes), or the reason it is refused. Pure. */
export function checkMockupPath(raw: string): { rel: string } | { error: string } {
  const text = raw.trim().replace(/\\/g, "/");
  if (!text || text.includes("\0")) return { error: "The mockup path is empty." };
  if (text.startsWith("/") || /^[A-Za-z]:/u.test(text)) return { error: `Use a path relative to the workspace, not "${raw}".` };
  const rel = posix.normalize(text);
  if (rel === ".." || rel.startsWith("../")) return { error: `The mockup path must stay inside ${MOCKUP_SCRATCH_DIR}/: ${raw}` };
  if (!rel.startsWith(`${MOCKUP_SCRATCH_DIR}/`)) return { error: `Mockups must be files under ${MOCKUP_SCRATCH_DIR}/ (a git-ignored scratch folder), not "${raw}".` };
  if (rel.split("/").includes(".git")) return { error: "A mockup cannot be inside .git." };
  if (!/\.html?$/iu.test(rel)) return { error: `A mockup is a self-contained .html file: ${raw}` };
  if (rel.slice(MOCKUP_SCRATCH_DIR.length + 1).startsWith(".")) return { error: `A mockup file name cannot start with a dot: ${raw}` };
  return { rel };
}

export const previewMockupHandler: ToolHandler = async (input, context) => {
  const parsed = PreviewMockupInputSchema.parse(input);
  const fail = (error: string): PreviewMockupOutput => ({ status: "failed", error });
  const port = context.fileSystemPort;
  if (!port) return fail("FileSystemPort is not configured for PreviewMockup.");
  const options = { signal: context.abortSignal };

  const gitignore = await resolveInsideWorkspace(context, `${MOCKUP_SCRATCH_DIR}/.gitignore`);
  if ("error" in gitignore) return fail(gitignore.error);
  let ignoreText: string | null = null;
  try {
    ignoreText = (await port.readTextFile({ path: gitignore.abs, maxBytes: 4_096 }, options)).content;
  } catch (error) {
    if (!(isFileSystemPortError(error) && error.code === "not_found")) throw error;
  }
  if (ignoreText === null || !ignoreText.split(/\r?\n/u).some((line) => line.trim() === "*")) {
    return fail(
      `Create ${MOCKUP_SCRATCH_DIR}/.gitignore containing a single line "*" first (Write), so mockups never become project changes, then call PreviewMockup again.`,
    );
  }

  const bytesOf = async (rel: string): Promise<{ bytes: number } | { error: string }> => {
    const resolved = await resolveInsideWorkspace(context, rel);
    if ("error" in resolved) return resolved;
    try {
      const info = await port.stat({ path: resolved.abs }, options);
      if (info.kind === "missing") return { error: `No such file: ${rel}. Write it first, then call PreviewMockup again.` };
      if (info.kind !== "file") return { error: `${rel} is not a regular file.` };
      if (info.sizeBytes > MOCKUP_MAX_BYTES) return { error: `${rel} is larger than ${MOCKUP_MAX_BYTES / 1024} KiB; keep a mockup small and self-contained.` };
      return { bytes: info.sizeBytes };
    } catch (error) {
      if (isFileSystemPortError(error) && error.code === "not_found") return { error: `No such file: ${rel}. Write it first, then call PreviewMockup again.` };
      throw error;
    }
  };

  const after = checkMockupPath(parsed.after);
  if ("error" in after) return fail(after.error);
  const afterBytes = await bytesOf(after.rel);
  if ("error" in afterBytes) return fail(afterBytes.error);
  let before: { rel: string; bytes: number } | undefined;
  if (parsed.before !== undefined) {
    const checked = checkMockupPath(parsed.before);
    if ("error" in checked) return fail(checked.error);
    const measured = await bytesOf(checked.rel);
    if ("error" in measured) return fail(measured.error);
    before = { rel: checked.rel, bytes: measured.bytes };
  }
  return {
    status: "success",
    ...(parsed.title ? { title: parsed.title } : {}),
    ...(before ? { before: before.rel, beforeBytes: before.bytes } : {}),
    after: after.rel,
    afterBytes: afterBytes.bytes,
  } satisfies PreviewMockupOutput;
};

export function formatPreviewMockupModelContent(raw: unknown): ModelMessageContent {
  const parsed = PreviewMockupOutputSchema.safeParse(raw);
  if (!parsed.success) return "PreviewMockup returned an invalid result.";
  const output = parsed.data;
  if (output.status === "failed") return `PreviewMockup failed: ${output.error ?? "unknown error"}`;
  const shown = output.before ? `${output.before} (before) and ${output.after} (after)` : `${output.after}`;
  return `Showing ${shown} in the chat. The card always shows each file's current content, so edit the files in place to update it; the user can comment on lines of the source.`;
}

export const previewMockupToolEntry: ToolEntry = {
  capability: "Show before/after HTML mockups of a UI change in the chat",
  metadata: {
    name: PREVIEW_MOCKUP_TOOL_NAME,
    description:
      `Shows self-contained HTML mockups of a proposed UI change in the chat, before and after side by side, in a sandbox. ` +
      `Write each mockup as one .html file (inline CSS, no remote resources, no scripts needed) under ${MOCKUP_SCRATCH_DIR}/, first creating ${MOCKUP_SCRATCH_DIR}/.gitignore with the single line "*" so mockups never become project changes, then call this tool with the "after" path and, when a current design exists, the "before" path. ` +
      `The card always shows each file's current content, so to revise a proposal edit the file in place (keep an earlier proposal as a copy and pass it as "before"). The user can comment on lines of the source; comments reach you as messages.`,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: TIMEOUT_MS,
    maxOutputBytes: 8_000,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: previewMockupHandler,
  inputSchema: PreviewMockupInputJsonSchema,
  outputSchema: PreviewMockupOutputJsonSchema,
  runtimeInputSchema: PreviewMockupInputSchema,
  runtimeOutputSchema: PreviewMockupOutputSchema,
  formatModelContent: formatPreviewMockupModelContent,
  permission: {
    permission: "read",
    reason: "PreviewMockup only checks and displays HTML files in the git-ignored mockup folder",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: { maxInlineBytes: 8_000, maxModelBytes: 8_000, strategy: "truncate", preview: { maxBytes: 8_000, direction: "head" } },
  timeout: { kind: "timed", defaultMs: TIMEOUT_MS, maxMs: TIMEOUT_MS, allowCallOverride: false },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "PreviewMockup was cancelled before it answered" },
  trace: { required: true, propagateToAdapters: false, recordInput: "summary", recordOutput: "summary" },
};
