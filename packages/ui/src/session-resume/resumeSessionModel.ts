import {
  getOrvletUserVisibleMessages,
  modelVisibleMessages,
  type OrvletMessageWithParts,
} from "@orvlet/shared";
import { getPathLeaf } from "@/lib/path.js";

// specs/composer-resume-session.md: pure presentation of the existing task list and messages.

export const RESUME_PREVIEW_MAX_CHARS = 600;

export interface ResumeListItem {
  taskId: string;
  title: string;
  workspacePath: string;
  workspaceIdentity?: string;
  gitBranch?: string;
  updatedAt: number;
  parentTaskId?: string;
  archived?: boolean;
  searchSnippet?: string;
  /** specs/composer-resume-session.md: absent on rows written before the origin field. */
  origin?: "app" | "cli";
}

export type ResumeOriginFilter = "all" | "cli";

export interface ResumeCandidate {
  taskId: string;
  title: string;
  folder: string;
  branch?: string;
  updatedAt: number;
  snippet?: string;
  origin: "app" | "cli" | "unknown";
}

export interface ResumePreview {
  lastUser?: string;
  lastAssistant?: string;
}

/** An old record without the field is conservative: it is not claimed to have started in the CLI. */
export function resumeOriginOf(origin: "app" | "cli" | undefined): ResumeCandidate["origin"] {
  return origin === "cli" ? "cli" : origin === "app" ? "app" : "unknown";
}

/**
 * The task-index search text for a query. The dialog lists one project, so a query that names the
 * project folder is a folder filter: every session of the folder matches (the task-index query
 * otherwise searches title, conversation text and branch).
 */
export function resumeSearchQuery(query: string, folder: string): string {
  const needle = query.trim().toLocaleLowerCase();
  return needle && needle === folder.trim().toLocaleLowerCase() ? "" : query;
}

export function buildResumeCandidates(
  items: readonly ResumeListItem[],
  options: { currentTaskId?: string | null; origin?: ResumeOriginFilter },
): ResumeCandidate[] {
  const origin = options.origin ?? "all";
  return items
    .filter(
      (item) =>
        item.taskId !== options.currentTaskId && !item.parentTaskId && item.archived !== true,
    )
    .filter((item) => origin === "all" || item.origin === "cli")
    .sort((left, right) => right.updatedAt - left.updatedAt || left.taskId.localeCompare(right.taskId))
    .map((item) => ({
      taskId: item.taskId,
      title: item.title.trim(),
      folder: getPathLeaf(item.workspacePath) || item.workspacePath,
      ...(item.gitBranch?.trim() ? { branch: item.gitBranch.trim() } : {}),
      updatedAt: item.updatedAt,
      ...(item.searchSnippet?.trim() ? { snippet: item.searchSnippet.trim() } : {}),
      origin: resumeOriginOf(item.origin),
    }));
}

function clip(text: string): string | undefined {
  const flat = text.replace(/\s+/gu, " ").trim();
  if (!flat) return undefined;
  return flat.length > RESUME_PREVIEW_MAX_CHARS
    ? `${flat.slice(0, RESUME_PREVIEW_MAX_CHARS - 1)}…`
    : flat;
}

function textOf(message: OrvletMessageWithParts, which: "all" | "last"): string {
  const texts = message.parts.flatMap((part) => (part.type === "text" ? [part.text] : []));
  return (which === "last" ? texts.slice(-1) : texts).join("\n");
}

export function buildResumePreview(messages: readonly OrvletMessageWithParts[]): ResumePreview {
  const visible = getOrvletUserVisibleMessages(modelVisibleMessages(messages));
  const preview: ResumePreview = {};
  for (let index = visible.length - 1; index >= 0; index -= 1) {
    const message = visible[index]!;
    if (message.info.role === "assistant" && preview.lastAssistant === undefined) {
      const text = clip(textOf(message, "last"));
      if (text) preview.lastAssistant = text;
    } else if (message.info.role === "user") {
      const text = clip(textOf(message, "all"));
      if (text) {
        preview.lastUser = text;
        break;
      }
    }
  }
  return preview;
}

/** `/resume` is local only when nothing else owns the name (the CLI catalog wins, like `/cost`). */
export function isResumeSlashCommandAvailable(cliCommandNames: ReadonlySet<string>): boolean {
  return !cliCommandNames.has("resume");
}
