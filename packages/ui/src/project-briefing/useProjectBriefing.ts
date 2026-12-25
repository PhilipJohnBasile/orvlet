// Builds a Catch me up briefing through the Host that owns the workspace (specs/project-briefing.md).
// Keeps only the last result in memory while the dialog is open; nothing is retried on its own.
import { useCallback, useEffect, useRef, useState } from "react";
import type { IProjectBriefingService, ProjectBriefingRequest } from "@orvlet/services";
import type { ProjectBriefingResult } from "@orvlet/shared/project-briefing";
import { logger } from "@/logger.js";

export interface ProjectBriefingScope {
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface ProjectBriefingState {
  result: ProjectBriefingResult | null;
  error: string | null;
  busy: "facts" | "summary" | null;
  build(options: { since?: number; selection?: ProjectBriefingRequest["selection"] }): Promise<void>;
  reset(): void;
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/u, "");
}

export function useProjectBriefing(
  service: IProjectBriefingService | null | undefined,
  scope: ProjectBriefingScope | null,
): ProjectBriefingState {
  const [result, setResult] = useState<ProjectBriefingResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"facts" | "summary" | null>(null);
  const seq = useRef(0);
  useEffect(() => () => { seq.current += 1; }, [service, scope?.workspacePath, scope?.workspaceIdentity]);
  const workspacePath = scope?.workspacePath ?? "";
  const workspaceIdentity = scope?.workspaceIdentity?.trim() || undefined;
  const build = useCallback<ProjectBriefingState["build"]>(
    async (options) => {
      if (!workspacePath) return;
      if (!service) {
        setError("This host cannot build briefings.");
        return;
      }
      const current = ++seq.current;
      setBusy(options.selection ? "summary" : "facts");
      setError(null);
      try {
        const next = await service.build({
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...(options.since !== undefined ? { since: options.since } : {}),
          ...(options.selection ? { selection: options.selection } : {}),
        });
        if (current === seq.current) setResult(next);
      } catch (cause) {
        if (current !== seq.current) return;
        logger.warn("[project-briefing] building the briefing failed");
        setError(errorText(cause));
      } finally {
        if (current === seq.current) setBusy(null);
      }
    },
    [service, workspaceIdentity, workspacePath],
  );
  const reset = useCallback(() => {
    seq.current += 1;
    setResult(null);
    setError(null);
    setBusy(null);
  }, []);
  return { result, error, busy, build, reset };
}

/** The Markdown a copy or export contains: the summary (when there is one) and the facts. */
export function briefingExportMarkdown(result: ProjectBriefingResult): string {
  const summary = result.summary ? `## Summary (${result.summary.model})\n\n${result.summary.text.trim()}\n\n` : "";
  return summary ? result.markdown.replace(/^# Catch me up\n\n/u, `# Catch me up\n\n${summary}`) : result.markdown;
}
