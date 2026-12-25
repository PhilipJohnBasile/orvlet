// Settings → Memory → Review memories (specs/memory-review-corrections.md). The review and every
// revision go through the Host memory service to the CLI's management agent, the owner of the
// memory store; this hook only holds the latest answer for the selected project and ignores
// answers for a project the user has left.
import { useCallback, useEffect, useRef, useState } from "react";
import type { IMemoryService } from "@orvlet/services";
import type { OrvletMemoryReviewResult, OrvletMemoryRevision } from "@orvlet/shared";
import { logger } from "@/logger.js";

export type MemoryReviewService = Pick<IMemoryService, "reviewProjectMemory" | "reviseProjectMemory">;

export interface ProjectMemoryReviewState {
  status: "idle" | "loading" | "ready" | "error";
  review?: OrvletMemoryReviewResult;
  /** An English message from the CLI or the Host. */
  error?: string;
  /** What the last revision did, in the CLI's English words. */
  notice?: string;
  /** The CLI does not know the review methods (an older agent). */
  unsupported: boolean;
  busy: boolean;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMethodNotFound(error: unknown): boolean {
  return /Method not found/u.test(errorText(error));
}

export function useProjectMemoryReview(service: MemoryReviewService | undefined, workspaceId: string | undefined) {
  const [state, setState] = useState<ProjectMemoryReviewState>({ status: "idle", unsupported: false, busy: false });
  const requestRef = useRef(0);

  const reload = useCallback(async () => {
    const requestId = ++requestRef.current;
    if (!service || !workspaceId) {
      setState({ status: "idle", unsupported: false, busy: false });
      return;
    }
    setState((previous) => ({ ...previous, status: previous.review ? previous.status : "loading", error: undefined }));
    try {
      const review = await service.reviewProjectMemory({ workspaceId });
      if (requestRef.current !== requestId) return;
      setState((previous) => ({ ...previous, status: "ready", review, unsupported: false }));
    } catch (error) {
      if (requestRef.current !== requestId) return;
      setState((previous) => ({
        ...previous,
        status: "error",
        review: undefined,
        error: errorText(error),
        unsupported: isMethodNotFound(error),
      }));
    }
  }, [service, workspaceId]);

  useEffect(() => {
    setState({ status: "idle", unsupported: false, busy: false });
    void reload();
  }, [reload]);

  const revise = useCallback(
    async (revision: OrvletMemoryRevision): Promise<boolean> => {
      if (!service || !workspaceId) return false;
      setState((previous) => ({ ...previous, busy: true, notice: undefined, error: undefined }));
      try {
        const result = await service.reviseProjectMemory({ workspaceId, revision });
        setState((previous) => ({ ...previous, busy: false, notice: result.message }));
        await reload();
        return true;
      } catch (error) {
        // Counts and kinds only: memory names and text stay out of the logs.
        logger.warn("[memory] a memory revision was refused", { action: revision.action });
        setState((previous) => ({ ...previous, busy: false, error: errorText(error) }));
        return false;
      }
    },
    [reload, service, workspaceId],
  );

  return { ...state, reload, revise };
}
