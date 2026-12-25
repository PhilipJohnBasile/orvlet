import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ArtifactReviewPolicy,
  OrvletPermissionRulesTestResult,
  OrvletProjectPermissionRules,
} from "@orvlet/shared";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

export interface ProjectPermissionRulesTarget {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
}

export interface ProjectPermissionRulesState {
  rules: OrvletProjectPermissionRules | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  /** Stores `rules`; returns an error message, or null when saved. */
  save: (rules: OrvletProjectPermissionRules) => Promise<string | null>;
  test: (command: string) => Promise<OrvletPermissionRulesTestResult>;
  /**
   * Suggested rules and reviewer notes from local history (specs/tool-approvals.md); a string is the
   * error to show. Nothing is saved.
   */
  propose: () => Promise<import("@orvlet/shared").OrvletPermissionRulesProposeResult | string>;
  /** The project's artifact review policy (specs/review-feedback.md); null until loaded. */
  artifactReview: ArtifactReviewPolicy | null;
  /** Stores the policy with the current rules; returns an error message, or null when saved. */
  saveArtifactReview: (policy: ArtifactReviewPolicy) => Promise<string | null>;
}

/**
 * Reads and writes a project's permission rules on the host that runs the workspace
 * (specs/tool-approvals.md, "Rule reasons and the rule tester"), through the workspace-scoped agent
 * service. Every update names the digest it was based on, so a change made elsewhere is not lost.
 */
export function useProjectPermissionRules(
  target: ProjectPermissionRulesTarget,
): ProjectPermissionRulesState {
  const workspacePath = target.workspacePath?.trim() || undefined;
  const workspaceIdentity = target.workspaceIdentity?.trim() || undefined;
  const resolution = useWorkspaceServicesResolution(
    workspacePath ?? null,
    undefined,
    workspaceIdentity ?? null,
  );
  const agentService = resolution.services.orvletAgentService;
  const remoteSessionId = resolution.remoteSessionId ?? undefined;
  const rpcReady = resolution.rpcReady;
  const [rules, setRules] = useState<OrvletProjectPermissionRules | null>(null);
  const [artifactReview, setArtifactReview] = useState<ArtifactReviewPolicy | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const digestRef = useRef<string | null>(null);
  const versionRef = useRef(0);

  const workspaceTarget = useCallback(
    () => ({
      workspacePath: workspacePath!,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      ...(remoteSessionId ? { remoteSessionId } : {}),
    }),
    [remoteSessionId, workspaceIdentity, workspacePath],
  );

  const refresh = useCallback(async () => {
    if (!workspacePath || !rpcReady) {
      setLoading(false);
      return;
    }
    const version = versionRef.current + 1;
    versionRef.current = version;
    try {
      const result = await agentService.getProjectPermissionRules(workspaceTarget());
      if (versionRef.current !== version) return;
      digestRef.current = result.digest;
      setRules(result.rules);
      setArtifactReview(result.artifactReview ?? { mode: "never" });
      setError(null);
    } catch (cause) {
      if (versionRef.current !== version) return;
      logger.warn("[permission-rules] reading rules failed", {
        error: cause instanceof Error ? cause.message : String(cause),
      });
      setError("Could not read this project's permission rules.");
    } finally {
      if (versionRef.current === version) setLoading(false);
    }
  }, [agentService, rpcReady, workspacePath, workspaceTarget]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const save = useCallback(
    async (next: OrvletProjectPermissionRules): Promise<string | null> => {
      if (!workspacePath || !digestRef.current) return "The rules are not loaded yet.";
      try {
        const result = await agentService.updateProjectPermissionRules({
          ...workspaceTarget(),
          rules: next,
          expectedDigest: digestRef.current,
        });
        if (!result.ok) return result.message;
        digestRef.current = result.digest;
        setRules(result.rules);
        return null;
      } catch (cause) {
        logger.warn("[permission-rules] saving rules failed", {
          error: cause instanceof Error ? cause.message : String(cause),
        });
        return "Could not save the permission rules.";
      }
    },
    [agentService, workspacePath, workspaceTarget],
  );

  const saveArtifactReview = useCallback(
    async (policy: ArtifactReviewPolicy): Promise<string | null> => {
      if (!workspacePath || !digestRef.current || !rules) return "The settings are not loaded yet.";
      try {
        const result = await agentService.updateProjectPermissionRules({
          ...workspaceTarget(),
          rules,
          expectedDigest: digestRef.current,
          artifactReview: policy,
        });
        if (!result.ok) return result.message;
        digestRef.current = result.digest;
        setRules(result.rules);
        setArtifactReview(result.artifactReview ?? policy);
        return null;
      } catch (cause) {
        logger.warn("[permission-rules] saving the artifact review policy failed", {
          error: cause instanceof Error ? cause.message : String(cause),
        });
        return "Could not save the artifact review setting.";
      }
    },
    [agentService, rules, workspacePath, workspaceTarget],
  );

  const propose = useCallback(async () => {
    if (!workspacePath) return "Open a project first.";
    if (typeof agentService.proposeProjectPermissionRules !== "function") {
      return "This host cannot suggest rules.";
    }
    try {
      return await agentService.proposeProjectPermissionRules(workspaceTarget());
    } catch (cause) {
      logger.warn("[permission-rules] suggesting rules failed", {
        error: cause instanceof Error ? cause.message : String(cause),
      });
      return "Could not read this project's history.";
    }
  }, [agentService, workspacePath, workspaceTarget]);

  const test = useCallback(
    (command: string) =>
      agentService.testProjectPermissionRules({ ...workspaceTarget(), command }),
    [agentService, workspaceTarget],
  );

  return { rules, loading, error, refresh, save, test, propose, artifactReview, saveArtifactReview };
}
