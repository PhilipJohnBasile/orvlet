// ============================================================
// Canvas Tool Handler - open and list the living documents shared with the user
// ============================================================
// Evidence for parity ledger row 2708. The tool never writes: it checks the canvas the agent
// already created with Write and names it, so the transcript card can open the doc tab beside the
// chat (specs/canvases.md).

import { readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import {
  CANVAS_FILE_SUFFIX,
  CANVAS_TOOL_NAME,
  CanvasInputJsonSchema,
  CanvasInputSchema,
  CanvasOutputJsonSchema,
  CanvasOutputSchema,
  type CanvasInput,
  type CanvasOutput,
  type CanvasSummary,
} from "@orvlet/contracts";
import type { ToolEntry, ToolHandler } from "../types.js";

const CANVAS_MAX_LISTED = 50;
const CANVAS_MAX_FILE_BYTES = 8 * 1024 * 1024;

const CANVAS_DESCRIPTION = [
  "Opens or lists the project's canvases: living .orvdoc.json documents you and the user edit together in the side pane beside the chat.",
  'Create a canvas with Write (for example "canvases/plan.orvdoc.json"), then call Canvas with action "open" and its project-relative path.',
  'Use action "list" to find canvases that already exist. The tool is read-only; it never writes, moves or deletes a file.',
].join(" ");

export type CanvasPathResolution =
  | { ok: true; absolutePath: string; relativePath: string }
  | { ok: false; message: string };

/**
 * Resolves a project-relative canvas path. Absolute paths, backslashes, `..`, an empty path, a
 * path outside the project and any extension other than `.orvdoc.json` are refused. Pure.
 */
export function resolveCanvasPath(workspaceRoot: string, inputPath: string): CanvasPathResolution {
  const trimmed = inputPath.trim();
  if (trimmed.length === 0) return { ok: false, message: "A canvas needs a project-relative path." };
  if (trimmed.length > 512) return { ok: false, message: "A canvas path is at most 512 characters." };
  if (trimmed.includes("\0") || trimmed.includes("\\")) {
    return { ok: false, message: "A canvas path is a project-relative path with / separators." };
  }
  if (isAbsolute(trimmed) || /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(trimmed)) {
    return { ok: false, message: "A canvas path must be relative to the project, not absolute." };
  }
  const parts = trimmed.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    return { ok: false, message: "A canvas path cannot contain empty, . or .. segments." };
  }
  if (!trimmed.endsWith(CANVAS_FILE_SUFFIX)) {
    return { ok: false, message: `A canvas is a ${CANVAS_FILE_SUFFIX} living document.` };
  }
  const root = normalize(workspaceRoot);
  if (!isAbsolute(root)) return { ok: false, message: "The project folder is not an absolute path." };
  const absolutePath = resolve(root, ...parts);
  const rel = relative(root, absolutePath);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    return { ok: false, message: "A canvas must stay inside the project folder." };
  }
  return { ok: true, absolutePath, relativePath: rel.split(sep).join("/") };
}

interface CanvasFileFacts {
  title: string;
  tabs: number;
  mtimeMs: number;
}

/** Reads the title, tab count and modification time of a canvas; null when it is not a canvas. */
async function readCanvasFacts(absolutePath: string): Promise<CanvasFileFacts | null> {
  let info;
  try {
    info = await stat(absolutePath);
  } catch {
    return null;
  }
  if (!info.isFile() || info.size > CANVAS_MAX_FILE_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(absolutePath, "utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1 || !Array.isArray(record.tabs)) return null;
  const title =
    typeof record.title === "string" && record.title.trim().length > 0
      ? record.title.trim().slice(0, 200)
      : "Canvas";
  return { title, tabs: record.tabs.length, mtimeMs: info.mtimeMs };
}

async function listCanvasDirectory(
  directory: string,
  relativeDirectory: string,
): Promise<Array<{ path: string; facts: CanvasFileFacts }>> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: Array<{ path: string; facts: CanvasFileFacts }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(CANVAS_FILE_SUFFIX)) continue;
    const absolutePath = join(directory, entry.name);
    const facts = await readCanvasFacts(absolutePath);
    if (!facts) continue;
    found.push({ path: relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name, facts });
  }
  return found;
}

const canvasHandler: ToolHandler = async (input, context) => {
  const parsed = CanvasInputSchema.parse(input) as CanvasInput;
  const workspaceRoot = context.workspaceRoot;
  if (!workspaceRoot) {
    return CanvasOutputSchema.parse({
      status: "refused",
      canvases: [],
      message: "This session has no project folder to read canvases from.",
    } satisfies CanvasOutput);
  }

  if (parsed.action === "open") {
    const resolved = resolveCanvasPath(workspaceRoot, parsed.path ?? "");
    if (!resolved.ok) {
      return CanvasOutputSchema.parse({
        status: "refused",
        canvases: [],
        message: resolved.message,
      } satisfies CanvasOutput);
    }
    const facts = await readCanvasFacts(resolved.absolutePath);
    if (!facts) {
      return CanvasOutputSchema.parse({
        status: "missing",
        canvases: [],
        message: `${resolved.relativePath} is not a readable ${CANVAS_FILE_SUFFIX} canvas in this project.`,
      } satisfies CanvasOutput);
    }
    return CanvasOutputSchema.parse({
      status: "opened",
      canvases: [{ path: resolved.relativePath, title: facts.title, tabs: facts.tabs }],
    } satisfies CanvasOutput);
  }

  const folder = await listCanvasDirectory(join(workspaceRoot, "canvases"), "canvases");
  const rootFiles = await listCanvasDirectory(workspaceRoot, "");
  const all = [...folder, ...rootFiles]
    .sort((left, right) => right.facts.mtimeMs - left.facts.mtimeMs)
    .slice(0, CANVAS_MAX_LISTED);
  const canvases: CanvasSummary[] = all.map((entry) => ({
    path: entry.path,
    title: entry.facts.title,
    tabs: entry.facts.tabs,
  }));
  return CanvasOutputSchema.parse({ status: "listed", canvases } satisfies CanvasOutput);
};

export const canvasToolEntry: ToolEntry = {
  capability: "Open and list the living documents the agent and the user edit together",
  metadata: {
    name: CANVAS_TOOL_NAME,
    description: CANVAS_DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    sideEffectScope: "session",
    riskLevel: "low",
    needsApproval: false,
    providerVisible: true,
  },
  inputSchema: CanvasInputJsonSchema,
  outputSchema: CanvasOutputJsonSchema,
  handler: canvasHandler,
  permission: {
    permission: "read",
    reason: "Canvas names an existing living document so the pane can show it",
    riskLevel: "low",
    sideEffectScope: "session",
    needsApproval: false,
    patternSources: ["none"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: 65536,
    maxModelBytes: 65536,
    strategy: "truncate",
  },
  timeout: {
    kind: "none",
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "Canvas was cancelled",
  },
  trace: {
    required: true,
    propagateToAdapters: false,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
