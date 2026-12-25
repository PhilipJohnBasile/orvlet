// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3147: an `orvlet://shortcuts/open-task` link pasted into the composer becomes a task chip; clicking the chip
// opens that task. The chip keeps the link as its Markdown, so the sent message still carries it. Pure helpers
// plus one document-level click listener.
import { openCiteChip } from "@/lib/citeChip.js";
import { parseShortcutUrl } from "@orvlet/shared/shortcuts-spotlight";
import { requestOpenTaskForApproval } from "@/lib/waitingApprovals.js";

const ID_PREFIX = "task-link:";

export interface TaskLinkTarget {
  taskId: string;
  workspace?: string;
}

/** The task a pasted text names, when the whole text is one open-task link. */
export function parseTaskLinkText(text: string): TaskLinkTarget | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("orvlet://") || /\s/u.test(trimmed)) return null;
  const parsed = parseShortcutUrl(trimmed);
  if (!parsed.ok || parsed.action.kind !== "open-task") return null;
  return { taskId: parsed.action.taskId, ...(parsed.action.workspace ? { workspace: parsed.action.workspace } : {}) };
}

export function taskLinkChipId(link: string): string {
  return `${ID_PREFIX}${encodeURIComponent(link.trim())}`;
}

export function taskLinkFromChipId(id: string): string | null {
  if (!id.startsWith(ID_PREFIX)) return null;
  try {
    return decodeURIComponent(id.slice(ID_PREFIX.length));
  } catch {
    return null;
  }
}

export function buildTaskLinkMention(link: string, title: string) {
  const label = (title.trim() || "Task").slice(0, 80);
  const safe = label.replaceAll("\\", "\\\\").replaceAll("[", "\\[").replaceAll("]", "\\]");
  return {
    id: taskLinkChipId(link),
    category: "sessions" as const,
    label,
    value: link.trim(),
    markdown: `[${safe}](${link.trim()})`,
  };
}

let installed = false;
/** Clicking a task chip anywhere opens its task. */
export function installTaskChipClick(doc: Document = document): void {
  if (installed) return;
  installed = true;
  doc.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-mention-id]") : null;
    if (target && openCiteChip(target.dataset.mentionId ?? "")) {
      event.preventDefault();
      return;
    }
    const link = target ? taskLinkFromChipId(target.dataset.mentionId ?? "") : null;
    const task = link ? parseTaskLinkText(link) : null;
    if (!task) return;
    event.preventDefault();
    requestOpenTaskForApproval({ taskId: task.taskId, workspacePath: task.workspace ?? "" });
  });
}
