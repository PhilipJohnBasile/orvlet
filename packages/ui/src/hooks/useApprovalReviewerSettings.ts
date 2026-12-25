import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ApprovalReviewerSettingsUpdate,
  ApprovalReviewerSettingsView,
} from "@orvlet/shared/approval-reviewer";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

export interface ApprovalReviewerSettingsState {
  view: ApprovalReviewerSettingsView | null;
  /** The host does not offer approval reviewer settings (for example an older host). */
  unavailable: boolean;
  error: string | null;
  save: (update: ApprovalReviewerSettingsUpdate) => Promise<void>;
  /** Row 1701: read-only project scan that drafts environment notes; throws with a reason. */
  scanEnvironment: (params: { workspacePath: string; workspaceIdentity?: string; allowedCommands?: string[] }) => Promise<string>;
}

/**
 * Reads and writes the approval reviewer settings of the agent on this Mac
 * (specs/approval-reviewer.md) through the system service.
 */
export function useApprovalReviewerSettings(): ApprovalReviewerSettingsState {
  const { systemService } = useBaseWorkspaceServices();
  const [view, setView] = useState<ApprovalReviewerSettingsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const unavailable = typeof systemService.getApprovalReviewerSettings !== "function";
  const versionRef = useRef(0);

  const refresh = useCallback(async () => {
    if (typeof systemService.getApprovalReviewerSettings !== "function") return;
    const version = versionRef.current + 1;
    versionRef.current = version;
    try {
      const next = await systemService.getApprovalReviewerSettings();
      if (versionRef.current !== version) return;
      setView(next);
      setError(null);
    } catch (cause) {
      if (versionRef.current !== version) return;
      logger.warn("[approval-reviewer] reading settings failed", {
        error: cause instanceof Error ? cause.message : String(cause),
      });
      setError("Could not read the approval reviewer settings.");
    }
  }, [systemService]);

  useEffect(() => {
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  const save = useCallback(
    async (update: ApprovalReviewerSettingsUpdate) => {
      if (typeof systemService.setApprovalReviewerSettings !== "function") {
        throw new Error("This host cannot change the approval reviewer settings.");
      }
      versionRef.current += 1;
      const next = await systemService.setApprovalReviewerSettings(update);
      setView(next);
      setError(null);
    },
    [systemService],
  );

  const scanEnvironment = useCallback(
    async (params: { workspacePath: string; workspaceIdentity?: string; allowedCommands?: string[] }) => {
      if (typeof systemService.scanApprovalReviewerEnvironment !== "function") {
        throw new Error("This host cannot scan the project for environment notes.");
      }
      const result = await systemService.scanApprovalReviewerEnvironment(params);
      return result.draftedNotes;
    },
    [systemService],
  );

  return { view, unavailable, error, save, scanEnvironment };
}
