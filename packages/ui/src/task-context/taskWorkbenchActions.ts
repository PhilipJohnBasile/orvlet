import type { ComposerMentionPrefill } from "@/store/orvletSessionStoreTypes.js";
import { buildPluginMentionMarkdown } from "@/mentions/mentionMarkdown.js";

/** Scoped UI requests handled by the existing mounted task owners, with no queued replay. */
export interface TaskWorkbenchTarget {
  sessionId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
}

export type TaskWorkbenchAction =
  | "attach"
  | "attach-source"
  | "review"
  | "subagents"
  | "outputs"
  | "fork"
  | "prepare-plugin";

/** A conversation source attachment to stage on the composer for the next message. */
export interface TaskWorkbenchSourceAttachment {
  ref: string;
  fileName: string;
  mime: string;
  bytes: number;
  previewRef?: string;
}

const EVENT = "orvlet:task-workbench-action";
const actions = new Set<TaskWorkbenchAction>([
  "attach",
  "attach-source",
  "review",
  "subagents",
  "outputs",
  "fork",
  "prepare-plugin",
]);

export function isTaskWorkbenchSourceAttachment(value: unknown): value is TaskWorkbenchSourceAttachment {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<TaskWorkbenchSourceAttachment>;
  return (
    typeof candidate.ref === "string" && candidate.ref.trim().length > 0 &&
    typeof candidate.fileName === "string" && candidate.fileName.trim().length > 0 &&
    typeof candidate.mime === "string" && candidate.mime.trim().length > 0 &&
    typeof candidate.bytes === "number" && Number.isFinite(candidate.bytes) && candidate.bytes >= 0
  );
}

export function matchesTaskWorkbenchTarget(
  left: TaskWorkbenchTarget,
  right: TaskWorkbenchTarget,
): boolean {
  return (
    left.sessionId === right.sessionId &&
    (left.workspaceIdentity?.trim() || left.workspacePath) ===
      (right.workspaceIdentity?.trim() || right.workspacePath) &&
    (left.remoteSessionId ?? "") === (right.remoteSessionId ?? "")
  );
}

export function requestTaskWorkbenchAction(
  action: TaskWorkbenchAction,
  target: TaskWorkbenchTarget,
  mention?: ComposerMentionPrefill,
  source?: TaskWorkbenchSourceAttachment,
): boolean {
  if (typeof window === "undefined" || !target.sessionId || !target.workspacePath) return false;
  if (action === "attach-source" && !isTaskWorkbenchSourceAttachment(source)) return false;
  const event = new CustomEvent(EVENT, { detail: { action, target, mention, source }, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

export function addTaskWorkbenchActionListener(
  target: TaskWorkbenchTarget,
  handle: (action: TaskWorkbenchAction, mention?: ComposerMentionPrefill, source?: TaskWorkbenchSourceAttachment) => boolean,
): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (event: Event) => {
    if (event.defaultPrevented) return;
    const value = (event as CustomEvent).detail;
    if (
      !value ||
      !actions.has(value.action) ||
      !value.target ||
      typeof value.target.sessionId !== "string" ||
      typeof value.target.workspacePath !== "string" ||
      (value.target.workspaceIdentity != null &&
        typeof value.target.workspaceIdentity !== "string") ||
      (value.target.remoteSessionId != null && typeof value.target.remoteSessionId !== "string") ||
      !matchesTaskWorkbenchTarget(target, value.target)
    )
      return;
    let source: TaskWorkbenchSourceAttachment | undefined;
    if (value.action === "attach-source") {
      if (!isTaskWorkbenchSourceAttachment(value.source)) return;
      source = {
        ref: value.source.ref,
        fileName: value.source.fileName,
        mime: value.source.mime,
        bytes: value.source.bytes,
        ...(typeof value.source.previewRef === "string" && value.source.previewRef
          ? { previewRef: value.source.previewRef }
          : {}),
      };
    }
    let mention: ComposerMentionPrefill | undefined;
    if (value.action === "prepare-plugin") {
      const candidate = value.mention;
      if (
        !candidate ||
        candidate.category !== "plugins" ||
        typeof candidate.value !== "string" ||
        !candidate.value.trim() ||
        typeof candidate.label !== "string" ||
        !candidate.label.trim() ||
        candidate.id !== `plugin:${candidate.value}` ||
        candidate.markdown !== buildPluginMentionMarkdown(candidate.label, candidate.value)
      )
        return;
      mention = {
        id: candidate.id,
        category: "plugins",
        label: candidate.label,
        value: candidate.value,
        markdown: candidate.markdown,
        data: { pluginId: candidate.value },
      };
    }
    if (handle(value.action, mention, source)) event.preventDefault();
  };
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}
