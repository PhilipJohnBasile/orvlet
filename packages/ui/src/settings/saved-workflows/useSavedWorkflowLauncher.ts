// Directly start the center's "Operation".
// Stop synthesizing dialogue text: create an empty session in the target project → send it the startSavedWorkflow command →
// if accepted, navigate to the new session (the start card is already at the top); if rejected, delete the empty session and return the error to the caller
// (in-window / toast), users remain in the center: "failure before the session exists" (unchanged) 2): createSession
// Do not reject the start without a session; if the start is rejected immediately, deleteSession to clean up the newly created session.
import { useCallback, useRef, useState } from "react";
import {
  SAVED_WORKFLOW_START_REJECTED_FAULT_PREFIX,
  savedWorkflowStartRejectionReasonSchema,
  type CommandAck,
  type SavedWorkflowStartRejectionReason,
} from "@orvlet/shared/orvlet-protocol-v4";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import {
  acquireWorkspaceConnection,
  type WorkspaceConnectionAgentService,
} from "@/v4/workspaceConnectionRegistry.js";
import { logger } from "@/logger.js";

/** Target project coordinates (workflow-owned project, not the active project; unchanged) 7); remoteSessionId determines the connection endpoint. */
export interface SavedWorkflowLaunchTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

/** Start request: name guaranteed by the parse result (unchanged) 6), scope to search, args already collected by the real window. */
interface SavedWorkflowLaunchRequest {
  name: string;
  scope: "project" | "global";
  args: Record<string, unknown>;
}

/** Failure reason = rejected word ∪ missing capability ∪ Shot; maps directly to the i18n key `workflows.hub.launch.error.<reason>`. */
export type SavedWorkflowLaunchErrorReason =
  | SavedWorkflowStartRejectionReason
  | "unsupported"
  | "generic";

export interface SavedWorkflowLaunchError {
  reason: SavedWorkflowLaunchErrorReason;
  /** Raw fault code / ACK status; used only for logs and disruptions, never displayed directly. */
  code: string;
  /** The reason readable by users (compilation diagnostics have already been truncated after merging); otherwise shown inline in a monospace block. */
  message?: string;
}

type SavedWorkflowLaunchResult =
  | { ok: true; sessionId: string; runId: string; toolCallId: string }
  | { ok: false; error: SavedWorkflowLaunchError };

interface UseSavedWorkflowLauncherResult {
  launch: (
    target: SavedWorkflowLaunchTarget,
    request: SavedWorkflowLaunchRequest,
  ) => Promise<SavedWorkflowLaunchResult>;
  /** Starting: shows the key loading state + disables to prevent repeated clicks. */
  pending: boolean;
  /** The last start failure (success) / opened before the start). */
  error: SavedWorkflowLaunchError | null;
  clearError: () => void;
}

// Missing capability (no) dwf when the port v4 handler returns a fault code (interaction-background.ts).
const CAPABILITY_UNSUPPORTED_FAULT = "fault.command.capabilityUnsupported";

/** createSession's workspaceId and conversation are associated consistently: identity takes priority, otherwise the path. */
export function launchWorkspaceId(target: SavedWorkflowLaunchTarget): string {
  return target.workspaceIdentity?.trim() || target.workspacePath;
}

/**
 * Used to get the contract (remoteSessionId Decision endpoint). Direct launch and "promote"
 * (useSavedWorkflowPromote) share the same behavior: both create a session under the target project, but with different first steps.
 */
export function acquireLaunchLease(
  target: SavedWorkflowLaunchTarget,
  agentService: WorkspaceConnectionAgentService,
) {
  return acquireWorkspaceConnection(
    {
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
      ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
    },
    agentService,
  );
}

/** to be rejected ACK Structured Error: Absence of Capacity → unsupported; Rejection of the word → matched reason; The rest → generic. */
function mapLaunchError(ack: CommandAck): SavedWorkflowLaunchError {
  const code = ack.reasonCode ?? ack.status;
  const message = ack.message;
  if (ack.reasonCode === CAPABILITY_UNSUPPORTED_FAULT) {
    return { reason: "unsupported", code, ...(message ? { message } : {}) };
  }
  if (ack.reasonCode?.startsWith(SAVED_WORKFLOW_START_REJECTED_FAULT_PREFIX)) {
    const suffix = ack.reasonCode.slice(SAVED_WORKFLOW_START_REJECTED_FAULT_PREFIX.length);
    const parsed = savedWorkflowStartRejectionReasonSchema.safeParse(suffix);
    if (parsed.success) return { reason: parsed.data, code, ...(message ? { message } : {}) };
  }
  // Unknown fault / Not rejected dictionaries (with new old clients encountered code)All are displayed by general error.
  return { reason: "generic", code, ...(message ? { message } : {}) };
}

/**
 * The central starter hook. The carrier `agentService` Analysis by calling group (project group) = Analysis of the target project service;
 * The overall group = The aircraft base service, The goal = "Operate in the “Selected Local Project”).`onNavigate` in accepted
 * Cut to the new session`handleSelectTaskInChat` Mirror, containing `showChatMainView`).
 */
export function useSavedWorkflowLauncher(params: {
  agentService: WorkspaceConnectionAgentService;
  onNavigate?: (target: SavedWorkflowLaunchTarget, sessionId: string) => void;
}): UseSavedWorkflowLauncherResult {
  const { agentService, onNavigate } = params;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<SavedWorkflowLaunchError | null>(null);
  // pending The synchronic fact source: prevent the same cycle from repeating ( setPending Uninterrupted, alone state cannot be stopped).
  const pendingRef = useRef(false);

  const clearError = useCallback(() => setError(null), []);

  const launch = useCallback(
    async (
      target: SavedWorkflowLaunchTarget,
      request: SavedWorkflowLaunchRequest,
    ): Promise<SavedWorkflowLaunchResult> => {
      if (pendingRef.current) {
        return { ok: false, error: { reason: "generic", code: "launch_in_flight" } };
      }
      pendingRef.current = true;
      setPending(true);
      setError(null);

      const workspaceId = launchWorkspaceId(target);
      const lease = acquireLaunchLease(target, agentService);

      const deleteCreatedSession = (sessionId: string) => {
        void lease.transport
          .sendCommand(createCommandEnvelope({ type: "deleteSession", payload: {}, sessionId }))
          .then((ack) => {
            if (ack.status !== "accepted" && ack.status !== "noop") {
              logger.warn("[saved-workflow-launch] Retrieving session denied", {
                sessionId,
                status: ack.status,
                reasonCode: ack.reasonCode ?? null,
              });
            }
          })
          .catch(() => {
            // Failed to recover: memory session with CLI It disappears, and it will not appear in the rewrite (no line).
          });
      };

      let createdSessionId: string | null = null;
      try {
        // ① Empty session: None firstInput, none config, using runtime Lack of model / Models (not reused) composer The draft arrangement).
        const createAck = await lease.transport.sendCommand(
          createCommandEnvelope({
            type: "createSession",
            payload: { workspaceId },
            sessionId: null,
          }),
        );
        if (createAck.status !== "accepted" || createAck.result?.type !== "createSession") {
          // Session is not built: no start, No meeting, general mistakes.
          logger.warn("[saved-workflow-launch] createSession Rejected", {
            workspaceId,
            status: createAck.status,
            reasonCode: createAck.reasonCode ?? null,
          });
          const err: SavedWorkflowLaunchError = {
            reason: "generic",
            code: createAck.reasonCode ?? createAck.status,
            ...(createAck.message ? { message: createAck.message } : {}),
          };
          setError(err);
          return { ok: false, error: err };
        }
        createdSessionId = createAck.result.sessionId;

        // ② startSavedWorkflow: name / scope Directed to search + No truth; no truth args The key.
        const startAck = await lease.transport.sendCommand(
          createCommandEnvelope({
            type: "startSavedWorkflow",
            payload: {
              name: request.name,
              scope: request.scope,
              ...(Object.keys(request.args).length > 0 ? { args: request.args } : {}),
            },
            sessionId: createdSessionId,
          }),
        );
        if (startAck.status === "accepted" && startAck.result?.type === "startSavedWorkflow") {
          // accepted: The start card is already on the top of the new session, cut the passage to make it live (without a navigation carrier, it starts quietly, not cut the page).
          onNavigate?.(target, createdSessionId);
          return {
            ok: true,
            sessionId: createdSessionId,
            runId: startAck.result.runId,
            toolCallId: startAck.result.toolCallId,
          };
        }
        // Start is rejected / Failure: Recovering the newly built free session (unchanged) 2), Return the reason to the window / toast.
        deleteCreatedSession(createdSessionId);
        const err = mapLaunchError(startAck);
        setError(err);
        return { ok: false, error: err };
      } catch (thrown) {
        if (createdSessionId) deleteCreatedSession(createdSessionId);
        const err: SavedWorkflowLaunchError = {
          reason: "generic",
          code: "exception",
          message: thrown instanceof Error ? thrown.message : String(thrown),
        };
        setError(err);
        return { ok: false, error: err };
      } finally {
        lease.release();
        pendingRef.current = false;
        setPending(false);
      }
    },
    [agentService, onNavigate],
  );

  return { launch, pending, error, clearError };
}
