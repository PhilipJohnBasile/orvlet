import { getArtifactKindForPath } from "@orvlet/shared/artifacts";
import { redactSecretText } from "@orvlet/shared/secret-text-redaction";
import type { TaskOutput, TaskOutputKind } from "./taskOutputs.js";

/**
 * Pure derivation of a task's outputs from its transcript (specs/present-deliverables.md,
 * "What counts as an output"). Only completed tool calls count; the newest entry wins per path/URL.
 */

export const TASK_OUTPUTS_MAX = 500;

interface ToolStateLike {
  status: string;
  input?: unknown;
  output?: unknown;
  completedAt?: number;
}

interface PartLike {
  type: string;
  callId?: string;
  tool?: string;
  state?: ToolStateLike;
}

export interface MessageLike {
  parts: readonly PartLike[];
}

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const PRESENT_KINDS = new Set(["file", "artifact", "link", "diff", "report"]);
const PRESENT_ACTIONS = new Set(["created", "modified", "deleted"]);

function record(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      return record(JSON.parse(trimmed));
    } catch {
      return null;
    }
  }
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown, max = 2_000): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
}

function isAbsolute(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
}

/** Workspace-relative when the path is inside the workspace (by prefix; containment is re-checked on copy). */
export function relativeToWorkspace(path: string, workspacePath: string): string {
  const trimmed = path.trim();
  if (!isAbsolute(trimmed) || !workspacePath) return trimmed.replace(/^\.\//, "");
  const root = workspacePath.replace(/[\\/]+$/, "");
  if (trimmed === root) return ".";
  if (trimmed.startsWith(`${root}/`) || trimmed.startsWith(`${root}\\`)) {
    return trimmed.slice(root.length + 1);
  }
  return trimmed;
}

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

/** Only http(s) links are kept, and only when secret redaction leaves them unchanged. */
export function sanitizeOutputUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  if (parsed.username || parsed.password) return undefined;
  return redactSecretText(parsed.href) === parsed.href ? parsed.href : undefined;
}

function applyPatchPaths(input: unknown): string[] {
  const patch = text(record(input)?.patch_text ?? record(input)?.patch, 1_000_000);
  if (!patch) return [];
  const paths: string[] = [];
  for (const match of patch.matchAll(/^\*\*\* (?:Add|Update) File: (.+)$/gm)) {
    if (match[1]) paths.push(match[1].trim());
  }
  return paths;
}

/** Lexical containment in the task's scratch folder (specs/task-scratch.md); pure, no I/O. */
function inScratch(path: string | undefined, scratchDir: string | undefined): boolean {
  if (!path || !scratchDir || !isAbsolute(path)) return false;
  const root = scratchDir.replace(/[\\/]+$/, "");
  return path.startsWith(`${root}/`) || path.startsWith(`${root}\\`);
}

export function deriveTaskOutputs(
  messages: readonly MessageLike[],
  workspacePath: string,
  options: { scratchDir?: string } = {},
): TaskOutput[] {
  const byId = new Map<string, TaskOutput>();
  const add = (output: TaskOutput) => {
    // Scratch files are never outputs or artifacts; they are listed in the Scratch section.
    if (output.path && inScratch(output.path, options.scratchDir)) return;
    byId.delete(output.id);
    byId.set(output.id, output);
  };
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== "tool" || !part.state || part.state.status !== "completed") continue;
      const tool = part.tool ?? "";
      const toolCallId = part.callId ?? "";
      const createdAt = typeof part.state.completedAt === "number" ? part.state.completedAt : 0;
      const input = record(part.state.input);
      if (tool === "present") {
        const source = record(part.state.output) ?? input;
        const deliverables = Array.isArray(source?.deliverables) ? source.deliverables : [];
        for (const raw of deliverables.slice(0, TASK_OUTPUTS_MAX)) {
          const item = record(raw);
          const title = text(item?.title, 300);
          if (!item || !title) continue;
          const kind = (PRESENT_KINDS.has(item.kind as string) ? item.kind : "file") as TaskOutputKind;
          const path = text(item.path, 4_096);
          const rawUrl = text(item.url, 4_096);
          const url = sanitizeOutputUrl(rawUrl);
          if (rawUrl && !url && !path) continue;
          const relative = path ? relativeToWorkspace(path, workspacePath) : undefined;
          const action = PRESENT_ACTIONS.has(item.action as string)
            ? (item.action as TaskOutput["action"])
            : undefined;
          const description = text(item.description);
          add({
            id: relative ? `path:${relative}` : url ? `url:${url}` : `title:${title}`,
            kind,
            title,
            ...(relative ? { path: relative } : {}),
            ...(url ? { url } : {}),
            ...(description ? { description } : {}),
            ...(action ? { action } : {}),
            source: "present",
            toolCallId,
            createdAt,
          });
        }
        continue;
      }
      const writePaths = WRITE_TOOLS.has(tool)
        ? [text(input?.file_path ?? input?.notebook_path, 4_096)].filter((p): p is string => Boolean(p))
        : tool === "ApplyPatch" || tool === "apply_patch"
          ? applyPatchPaths(input)
          : [];
      for (const path of writePaths) {
        if (getArtifactKindForPath(path) === null) continue;
        const relative = relativeToWorkspace(path, workspacePath);
        add({
          id: `path:${relative}`,
          kind: "artifact",
          title: baseName(relative),
          path: relative,
          source: "write",
          toolCallId,
          createdAt,
        });
      }
      if (tool === "GenerateImage" || tool === "CreateDocument" || tool === "EditDocumentElements") {
        const output = record(part.state.output);
        const path =
          text(output?.filePath, 4_096) ?? text(input?.path ?? input?.file_path, 4_096);
        if (!path) continue;
        const relative = relativeToWorkspace(path, workspacePath);
        add({
          id: `path:${relative}`,
          kind: tool === "GenerateImage" ? "image" : "document",
          title: baseName(relative),
          path: relative,
          source: tool === "GenerateImage" ? "image" : "document",
          toolCallId,
          createdAt,
        });
      }
    }
  }
  const outputs = [...byId.values()];
  return outputs.slice(Math.max(0, outputs.length - TASK_OUTPUTS_MAX));
}
