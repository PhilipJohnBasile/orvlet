/**
 * Start task on a suggested-task chip (specs/suggested-tasks.md) and the /fresh and /handoff
 * commands (specs/session-continuation-commands.md). The conversation asks the shell, which owns
 * new-task navigation, to open a new task in the given workspace with the prompt, sent through the
 * Quick Entry path. Returns true when a shell listener took the request.
 */
import { modelSelectionSchema, type ModelSelection } from "@orvlet/shared";

export interface SuggestedTaskStartRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  /** Routes a remote workspace task to its owning Host; the path alone is never sufficient. */
  remoteSessionId?: string;
  prompt: string;
  /** false: only prefill the composer; an empty prompt opens a draft (default true: send it). */
  submit?: boolean;
  /** Start it as a temporary chat (specs/temporary-chat.md): never a task, never in history. */
  temporary?: boolean;
  /** The new task's model (retry from a checkpoint, specs/trajectory-time-travel-row3408.md). */
  modelSelection?: ModelSelection;
  /** The new task's main agent profile (same retry); Default when absent. */
  agentProfile?: { profileId: string; profileName: string };
}

const SUGGESTED_TASK_START_EVENT = "orvlet:start-suggested-task";

export function requestStartSuggestedTask(request: SuggestedTaskStartRequest): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(SUGGESTED_TASK_START_EVENT, { detail: request, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

export function addSuggestedTaskStartListener(
  listener: (request: SuggestedTaskStartRequest) => void | boolean,
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    if (event.defaultPrevented) return;
    const detail = (event as CustomEvent<unknown>)
      .detail as Partial<SuggestedTaskStartRequest> | null;
    if (!detail || typeof detail.workspacePath !== "string" || !detail.workspacePath.trim()) return;
    if (detail.workspaceIdentity !== undefined && typeof detail.workspaceIdentity !== "string")
      return;
    if (detail.remoteSessionId !== undefined
      && (typeof detail.remoteSessionId !== "string" || !detail.remoteSessionId.trim())) return;
    if (detail.submit !== undefined && typeof detail.submit !== "boolean") return;
    if (detail.temporary !== undefined && typeof detail.temporary !== "boolean") return;
    if (typeof detail.prompt !== "string" || (!detail.prompt.trim() && detail.submit !== false))
      return;
    const model = detail.modelSelection === undefined ? undefined : modelSelectionSchema.safeParse(detail.modelSelection);
    if (model && !model.success) return;
    const profile = detail.agentProfile;
    if (profile !== undefined
      && (typeof profile?.profileId !== "string" || !profile.profileId.trim() || typeof profile.profileName !== "string")) return;
    const accepted = listener({
      workspacePath: detail.workspacePath,
      ...(detail.workspaceIdentity?.trim()
        ? { workspaceIdentity: detail.workspaceIdentity.trim() }
        : {}),
      ...(detail.remoteSessionId?.trim()
        ? { remoteSessionId: detail.remoteSessionId.trim() }
        : {}),
      prompt: detail.prompt,
      ...(detail.submit === false ? { submit: false } : {}),
      ...(detail.temporary === true ? { temporary: true } : {}),
      ...(model?.success ? { modelSelection: model.data } : {}),
      ...(profile ? { agentProfile: { profileId: profile.profileId, profileName: profile.profileName } } : {}),
    });
    if (accepted !== false) event.preventDefault();
  };
  window.addEventListener(SUGGESTED_TASK_START_EVENT, handler);
  return () => window.removeEventListener(SUGGESTED_TASK_START_EVENT, handler);
}
