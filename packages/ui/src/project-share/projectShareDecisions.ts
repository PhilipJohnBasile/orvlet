// The sharing window's own check of a member request (specs/project-share-members-row1478.md, "Scope
// boundary"): Main already checked the scope and role; the window checks again against the state Main
// last sent before it touches a task or a file through its Local Host. Pure.
import {
  normalizeProjectSharePath,
  type ProjectShareFileKind,
  type ProjectShareRequest,
  type ProjectShareRole,
  type ProjectShareState,
} from "@orvlet/shared";

export type ProjectShareAccess =
  | { ok: true; role: ProjectShareRole; taskId?: string; file?: { path: string; kind: ProjectShareFileKind }; personId?: string }
  | { ok: false; outcome: "stale" | "refused"; message: string };

export const PROJECT_SHARE_NOT_SHARED = "Not shared.";

export function decideProjectShareAccess(request: ProjectShareRequest, state: ProjectShareState | null): ProjectShareAccess {
  const session = state?.session ?? null;
  if (!session || !session.ownedHere || session.sessionId !== request.sessionId) {
    return { ok: false, outcome: "stale", message: "This project share ended." };
  }
  const member = session.members.find((candidate) => candidate.id === request.memberId);
  if (!member) return { ok: false, outcome: "refused", message: "You are no longer a member of this project share." };
  // The policy person comes from the binding the window last saw, never from the request alone.
  const personId = member.personId;
  if (isProjectSharePolicyRequest(request)) {
    if (!personId || personId !== request.personId) {
      return { ok: false, outcome: "refused", message: "The host has not linked you to a person in this Mac's roles." };
    }
    return { ok: true, role: member.role, personId };
  }
  if (request.kind === "message" || request.kind === "branch") {
    const task = session.tasks.find((candidate) => candidate.id === request.taskId);
    if (!task || (task.ownerId !== undefined && task.ownerId !== member.id)) {
      return { ok: false, outcome: "refused", message: PROJECT_SHARE_NOT_SHARED };
    }
    if (member.role === "read") return { ok: false, outcome: "refused", message: "Your role (read) does not let you do that." };
    if (request.kind === "message" && (request.personId ?? undefined) !== personId) {
      return { ok: false, outcome: "stale", message: "Your link to a person changed. Send it again." };
    }
    return { ok: true, role: member.role, taskId: task.id, ...(personId ? { personId } : {}) };
  }
  const path = normalizeProjectSharePath(request.path);
  const file = path === null ? undefined : session.files.find((candidate) => candidate.path === path);
  if (!file) return { ok: false, outcome: "refused", message: PROJECT_SHARE_NOT_SHARED };
  if (request.kind === "writeFile" && member.role !== "edit") {
    return { ok: false, outcome: "refused", message: `Your role (${member.role}) does not let you edit files.` };
  }
  return { ok: true, role: member.role, file: { path: file.path, kind: file.kind } };
}

export function isProjectSharePolicyRequest(request: ProjectShareRequest): request is Extract<
  ProjectShareRequest,
  { kind: "policyView" | "policyRequest" | "policyDecide" | "policyWithdraw" }
> {
  return request.kind === "policyView" || request.kind === "policyRequest" ||
    request.kind === "policyDecide" || request.kind === "policyWithdraw";
}

/** The absolute path of a shared file inside the project root; the Host still enforces containment. */
export function projectShareAbsolutePath(root: string, relativePath: string): string | null {
  const normalized = normalizeProjectSharePath(relativePath);
  if (normalized === null) return null;
  return `${root.replace(/\/+$/u, "")}/${normalized}`;
}

/** The scope a dialog builds: AGENTS.md and pinned knowledge become files of their own kind. */
export function buildProjectShareFiles(input: {
  files: readonly string[];
  includeInstructions: boolean;
  pinnedPaths: readonly string[];
}): Array<{ path: string; kind: ProjectShareFileKind }> {
  const out = new Map<string, ProjectShareFileKind>();
  if (input.includeInstructions) {
    out.set("AGENTS.md", "instructions");
    for (const pinned of input.pinnedPaths) {
      const path = normalizeProjectSharePath(pinned);
      if (path && !out.has(path)) out.set(path, "knowledge");
    }
  }
  for (const raw of input.files) {
    const path = normalizeProjectSharePath(raw);
    if (path && !out.has(path)) out.set(path, "file");
  }
  return [...out].map(([path, kind]) => ({ path, kind }));
}
