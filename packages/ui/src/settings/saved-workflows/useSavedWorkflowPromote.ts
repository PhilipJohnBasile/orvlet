// The start of "promote to global".
//
// Project archive → global archive is not a document move: project workflows mostly reference this repo's paths / commands / conventions, so it is a copy.
// In other projects, the global definition necessarily fails to run. This step is the model's **summary**: the GUI creates a new session for the project; the first user
// The message is a summary message (`createSession.firstInput`, sent automatically): the model reads the files, derives the parameters, and calls SaveWorkflow.
// Save another copy with (`scope: "global"`); the source file is not moved, and the confirmation window is gone.
//
// Why not move it? / `onCreateViaChat` for "Created via chat": it pre-fills the composer without sending.
// Here the user's intent is to move, so they should not have to click send. Why not go directly to the starter: that would send it.
// startSavedWorkflow command (run workflow): what gets sent here is a normal user input, the firstInput of create.
// Whether accepted or rejected, there is no "session built, message not sent" intermediate state, so no recycle logic is needed.
import { useCallback, useRef, useState } from "react";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import type { WorkspaceConnectionAgentService } from "@/v4/workspaceConnectionRegistry.js";
import { logger } from "@/logger.js";
import { buildSavedWorkflowPromotePrompt } from "@/settings/saved-workflows/savedWorkflowLaunchPrompt.js";
import {
  acquireLaunchLease,
  launchWorkspaceId,
  type SavedWorkflowLaunchTarget,
} from "@/settings/saved-workflows/useSavedWorkflowLauncher.js";

/** Upgraded project archive: name and route to the indicator (the model reads the file itself); locale chooses the English case. */
interface SavedWorkflowPromoteRequest {
  name: string;
  path: string;
  locale: string;
}

type SavedWorkflowPromoteResult =
  | { ok: true; sessionId: string }
  | {
      ok: false;
      /** The original fault code / ACK status; the log and toast use the underlying document. */
      code: string;
      /** The service provider can read the reasons (some priorities are shown). */
      message?: string;
    };

interface UseSavedWorkflowPromoteResult {
  promote: (
    target: SavedWorkflowLaunchTarget,
    request: SavedWorkflowPromoteRequest,
  ) => Promise<SavedWorkflowPromoteResult>;
  /** When triggered from the card / details menu it is disabled, to prevent repeated clicks. */
  pending: boolean;
}

/**
 * The `agentService` is the project's resolved agent service (the project group
 * already has it); on accept, `onNavigate` returns to the new session (shared
 * with direct start via `onNavigateToLaunchedRun`). Without an operating model
 * or models, it does not reuse the composer proposal configuration — the same
 * as direct start.
 */
export function useSavedWorkflowPromote(params: {
  agentService: WorkspaceConnectionAgentService;
  onNavigate?: (target: SavedWorkflowLaunchTarget, sessionId: string) => void;
}): UseSavedWorkflowPromoteResult {
  const { agentService, onNavigate } = params;
  const [pending, setPending] = useState(false);
  // Synchronized factual source (in the same frame) to protect against re-entry (`setPending` uninterrupted; state alone cannot stop the twist).
  const pendingRef = useRef(false);

  const promote = useCallback(
    async (
      target: SavedWorkflowLaunchTarget,
      request: SavedWorkflowPromoteRequest,
    ): Promise<SavedWorkflowPromoteResult> => {
      if (pendingRef.current) {
        return { ok: false, code: "promote_in_flight" };
      }
      pendingRef.current = true;
      setPending(true);
      const lease = acquireLaunchLease(target, agentService);
      try {
        const ack = await lease.transport.sendCommand(
          createCommandEnvelope({
            type: "createSession",
            payload: {
              workspaceId: launchWorkspaceId(target),
              firstInput: { text: buildSavedWorkflowPromotePrompt(request) },
            },
            sessionId: null,
          }),
        );
        if (ack.status !== "accepted" || ack.result?.type !== "createSession") {
          logger.warn("[saved-workflow-promote] createSession(firstInput) Rejected", {
            workspacePath: target.workspacePath,
            name: request.name,
            status: ack.status,
            reasonCode: ack.reasonCode ?? null,
          });
          return {
            ok: false,
            code: ack.reasonCode ?? ack.status,
            ...(ack.message ? { message: ack.message } : {}),
          };
        }
        onNavigate?.(target, ack.result.sessionId);
        return { ok: true, sessionId: ack.result.sessionId };
      } catch (thrown) {
        return {
          ok: false,
          code: "exception",
          message: thrown instanceof Error ? thrown.message : String(thrown),
        };
      } finally {
        lease.release();
        pendingRef.current = false;
        setPending(false);
      }
    },
    [agentService, onNavigate],
  );

  return { promote, pending };
}
