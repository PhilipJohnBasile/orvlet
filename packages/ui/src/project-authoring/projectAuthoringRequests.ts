/**
 * Requests to open the project authoring dialogs: Instructions & knowledge
 * (specs/project-knowledge.md), New task from recipe and Save as recipe (specs/recipes.md). Menus
 * and the command palette ask; the shell's ProjectAuthoringHost owns the dialogs and answers. A
 * window event keeps callers free of any reference to the host component.
 */
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import type { MeetingTranscriptCommand } from "@orvlet/shared/meetings";
import type { PlanSuggestion } from "@orvlet/shared/learning-plans";
import type { CareerSuggestion } from "@orvlet/shared/career-evidence";

export interface ProjectAuthoringTarget {
  workspacePath: string;
  workspaceIdentity?: string;
}

export type ProjectAuthoringRequest =
  | { kind: "meetings"; target: ProjectAuthoringTarget; menu?: MeetingTranscriptCommand & { requestId: number } }
  | { kind: "knowledge"; target: ProjectAuthoringTarget }
  | { kind: "project-briefing"; target: ProjectAuthoringTarget; remoteSessionId?: string }
  | { kind: "recipe-launch"; target: ProjectAuthoringTarget }
  | { kind: "save-recipe"; target: ProjectAuthoringTarget; taskId: string }
  // Import a task bundle or another tool's session file (specs/task-bundles.md).
  | { kind: "import-task"; target: ProjectAuthoringTarget }
  // Check out a pull request into a new worktree task (specs/github.md).
  | { kind: "checkout-pr"; target: ProjectAuthoringTarget; pullRequest?: string }
  // The persisted review guide of a pull request (row 3047).
  | { kind: "review-guide"; target: ProjectAuthoringTarget; number?: number; initialTab?: "guide" | "batch" }
  // Publish a local repository without a remote to a private hosted repository (row 3038).
  | { kind: "publish-repository"; target: ProjectAuthoringTarget }
  // New document from template (specs/document-template-gallery.md); any project, local or remote.
  | { kind: "document-template"; target: ProjectAuthoringTarget }
  | { kind: "multi-repository-migration"; target: ProjectAuthoringTarget; remoteSessionId?: string }
  // Runner tasks of a local project (specs/cloud-runner-sessions.md, "Desktop: Runner tasks").
  | { kind: "runner-tasks"; target: ProjectAuthoringTarget }
  // Read-only evidence graph of a local task (specs/evidence-graph.md).
  | { kind: "task-evidence"; target: ProjectAuthoringTarget; taskId: string }
  // Saved flashcard decks of a local task (specs/guided-study.md, "Flashcard decks").
  | { kind: "flashcard-decks"; target: ProjectAuthoringTarget; taskId: string; deckId?: string }
  // Learning and application plans of a local project, optionally with an answer's suggestion.
  | { kind: "learning-plans"; target: ProjectAuthoringTarget; suggestion?: { title: string; value: PlanSuggestion } }
  // Career workspaces of a local project (specs/career-evidence.md), optionally with an answer's suggestion.
  | { kind: "career-workspace"; target: ProjectAuthoringTarget; suggestion?: { title: string; value: CareerSuggestion } }
  // Lessons of a local project (specs/lesson-sessions.md); roles and budgets and the guardian link of this Mac.
  | { kind: "lessons"; target: ProjectAuthoringTarget }
  | { kind: "role-budget"; target: ProjectAuthoringTarget }
  | { kind: "guardian-link"; target: ProjectAuthoringTarget }
  // The private read-only finance dashboard (specs/personal-finance-workspace.md); the target is
  // where an optional summary's temporary chat opens, not an owner of the finance data.
  | { kind: "finance-dashboard"; target: ProjectAuthoringTarget }
  // Advisory encounter reviews of a local project (specs/encounter-review.md).
  | { kind: "encounter-review"; target: ProjectAuthoringTarget }
  // Continuing-education records of the person on this Mac (specs/continuing-education-records.md).
  | { kind: "continuing-education"; target: ProjectAuthoringTarget };

const PROJECT_AUTHORING_EVENT = "orvlet:project-authoring";

/** Returns false when no host handled the request, so the caller can explain. */
export function requestProjectAuthoring(request: ProjectAuthoringRequest): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(PROJECT_AUTHORING_EVENT, { detail: request, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

export function addProjectAuthoringListener(listener: (request: ProjectAuthoringRequest) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail as ProjectAuthoringRequest | null;
    if (!detail || typeof detail !== "object" || !("kind" in detail) || event.defaultPrevented) return;
    event.preventDefault();
    listener(detail);
  };
  window.addEventListener(PROJECT_AUTHORING_EVENT, handler);
  return () => window.removeEventListener(PROJECT_AUTHORING_EVENT, handler);
}

/** Local projects only; a remote identity never reaches the local Host's files. */
export function isLocalAuthoringTarget(target: { workspaceIdentity?: string; remoteSessionId?: string | null }): boolean {
  const identity = target.workspaceIdentity?.trim();
  return !target.remoteSessionId && !(identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity)));
}

export function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // RPC errors can carry a "Error: " prefix from the Host; the dialog shows the plain sentence.
  return message.replace(/^Error:\s*/u, "");
}

/** React identity for briefing state; another Host must never inherit exportable facts. */
export function projectBriefingDialogKey(target: ProjectAuthoringTarget, remoteSessionId?: string): string {
  return projectAuthoringTargetKey(target, remoteSessionId);
}

/** State key for project dialogs whose contents must never cross an identity or session boundary. */
export function projectAuthoringTargetKey(target: ProjectAuthoringTarget, remoteSessionId?: string): string {
  return JSON.stringify([target.workspaceIdentity?.trim() || target.workspacePath, remoteSessionId ?? ""]);
}
