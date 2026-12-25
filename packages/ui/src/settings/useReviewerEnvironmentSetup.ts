// Row 1701 (specs/approval-reviewer.md, "One-minute environment setup"): Start scans the open
// project read-only on the Host and drafts environment notes; nothing is saved here.
import { useState } from "react";
import { toast } from "@/components/ui/toast.js";
import type { ApprovalReviewerSettingsState } from "@/hooks/useApprovalReviewerSettings.js";
import { useProjectPermissionRules } from "@/hooks/useProjectPermissionRules.js";
import { logger } from "@/logger.js";
import { isLocalAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";

export function useReviewerEnvironmentSetup(input: {
  reviewer: Pick<ApprovalReviewerSettingsState, "scanEnvironment">;
  workspacePath?: string;
  workspaceIdentity?: string;
  onDrafted: (notes: string) => void;
}): { scanning: boolean; run: () => Promise<void> } {
  const { reviewer, workspacePath, workspaceIdentity, onDrafted } = input;
  const [scanning, setScanning] = useState(false);
  // The open project's saved Allow rules join the scanned facts.
  const permissionRules = useProjectPermissionRules({ workspacePath: workspacePath ?? null, workspaceIdentity: workspaceIdentity ?? null });

  const run = async () => {
    const path = workspacePath?.trim();
    if (!path) {
      toast("Open a project first; the setup scans the open project.", { variant: "warning" });
      return;
    }
    if (!isLocalAuthoringTarget({ ...(workspaceIdentity ? { workspaceIdentity } : {}) })) {
      toast("Environment setup scans projects on this Mac only.", { variant: "warning" });
      return;
    }
    const allowedCommands = (permissionRules.rules?.allow ?? []).map((rule) =>
      rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName,
    );
    setScanning(true);
    try {
      const drafted = await reviewer.scanEnvironment({
        workspacePath: path,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(allowedCommands.length > 0 ? { allowedCommands } : {}),
      });
      onDrafted(drafted);
      toast("Drafted environment notes from this project. Review them, then save.");
    } catch (error) {
      logger.warn("[approval-reviewer] environment scan failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      toast(error instanceof Error ? error.message : "Could not scan this project.", { variant: "warning" });
    } finally {
      setScanning(false);
    }
  };

  return { scanning, run };
}
