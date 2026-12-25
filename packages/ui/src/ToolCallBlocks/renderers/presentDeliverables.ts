// Parses the `present` tool's input/output into the deliverables card view
// (specs/present-deliverables.md). Pure: no I/O, no Markdown.
import { getArtifactKindForPath } from "@orvlet/shared/artifacts";

export const PRESENT_TOOL_NAME = "present";

export type PresentDeliverableKind = "file" | "artifact" | "link" | "diff" | "report";
export type PresentDeliverableAction = "created" | "modified" | "deleted";

export interface PresentDeliverableView {
  title: string;
  kind: PresentDeliverableKind;
  path?: string;
  url?: string;
  action?: PresentDeliverableAction;
  description?: string;
}

export interface PresentView {
  summary: string;
  deliverables: PresentDeliverableView[];
}

const KINDS = new Set<PresentDeliverableKind>(["file", "artifact", "link", "diff", "report"]);
const ACTIONS = new Set<PresentDeliverableAction>(["created", "modified", "deleted"]);
const MAX_DELIVERABLES = 200;

export function isPresentToolCall(toolCall: { toolName?: string }): boolean {
  return toolCall.toolName === PRESENT_TOOL_NAME;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      return asRecord(JSON.parse(trimmed));
    } catch {
      return null;
    }
  }
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readDeliverable(value: unknown): PresentDeliverableView | null {
  const record = asRecord(value);
  if (!record) return null;
  const title = text(record.title);
  if (!title) return null;
  const kind = KINDS.has(record.kind as PresentDeliverableKind)
    ? (record.kind as PresentDeliverableKind)
    : "file";
  const action = ACTIONS.has(record.action as PresentDeliverableAction)
    ? (record.action as PresentDeliverableAction)
    : undefined;
  const path = text(record.path);
  const url = text(record.url);
  const description = text(record.description);
  return {
    title,
    kind,
    ...(path ? { path } : {}),
    ...(url ? { url } : {}),
    ...(action ? { action } : {}),
    ...(description ? { description } : {}),
  };
}

function readView(value: unknown): PresentView | null {
  const record = asRecord(value);
  if (!record || !Array.isArray(record.deliverables)) return null;
  const deliverables = record.deliverables
    .slice(0, MAX_DELIVERABLES)
    .map(readDeliverable)
    .filter((item): item is PresentDeliverableView => item !== null);
  return { summary: text(record.summary) ?? "", deliverables };
}

/** The handler's output wins (it normalized paths); the input is the fallback while running. */
export function parsePresentView(input: unknown, output: unknown): PresentView | null {
  return readView(output) ?? readView(input);
}

/** Only http(s) links can be opened; everything else is shown as text. */
export function openableLinkUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

export function linkHost(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
}

/** A path the model names that is not inside the project (absolute elsewhere, or climbing with `..`). */
export function isOutsideWorkspace(workspacePath: string, path: string): boolean {
  const segments = path.split(/[\\/]+/);
  if (segments.includes("..")) return true;
  if (!isAbsolutePath(path)) return false;
  if (!workspacePath) return true;
  const root = workspacePath.replace(/[\\/]+$/, "");
  return !(path === root || path.startsWith(`${root}/`) || path.startsWith(`${root}\\`));
}

export function resolveDeliverablePath(workspacePath: string, path: string): string {
  if (isAbsolutePath(path) || !workspacePath) return path;
  return `${workspacePath.replace(/[\\/]+$/, "")}/${path.replace(/^\.\//, "")}`;
}

export type DeliverableOpenTarget =
  | { type: "artifact"; path: string; title: string; outsideWorkspace: boolean }
  | { type: "file"; path: string; title: string; outsideWorkspace: boolean }
  | { type: "link"; url: string }
  | null;

/** How a row opens: artifact kinds as artifacts, other files in the preview, http(s) links in the browser. */
export function deliverableOpenTarget(
  item: PresentDeliverableView,
  workspacePath: string,
): DeliverableOpenTarget {
  if (item.action === "deleted") return null;
  if (item.path) {
    const absolute = resolveDeliverablePath(workspacePath, item.path);
    const title = absolute.split(/[\\/]/).pop() ?? absolute;
    const outsideWorkspace = isOutsideWorkspace(workspacePath, item.path);
    return getArtifactKindForPath(absolute) !== null
      ? { type: "artifact", path: absolute, title, outsideWorkspace }
      : { type: "file", path: absolute, title, outsideWorkspace };
  }
  const url = openableLinkUrl(item.url);
  return url ? { type: "link", url } : null;
}
