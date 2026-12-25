// Attempt sets in the Agent Manager (specs/agent-manager.md, specs/attempts.md): each open set of
// the local Host as a group with its attempts' model and status, and Compare.
import { GitCompareArrowsIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { requestEvidence } from "@/attempts/evidenceRequests.js";
import { attemptModelLabel, attemptSetSummary, attemptStatusLabel } from "@/attempts/attemptsModel.js";
import { useAttemptSets } from "@/attempts/useAttemptSets.js";

export function AgentManagerAttempts({ projectLabelByKey }: { projectLabelByKey: ReadonlyMap<string, string> }) {
  const service = useOptionalBaseWorkspaceServices()?.attemptService ?? null;
  const sets = useAttemptSets(service);
  if (sets.length === 0) return null;
  return (
    <section aria-label="Attempts" data-testid="agent-manager-attempts" className="flex flex-col gap-1">
      <h2 className="px-2 py-1 text-ui-sm font-medium text-foreground-subtle">Attempts</h2>
      <ul className="flex flex-col gap-2">
        {sets.map((set) => {
          const project = projectLabelByKey.get(set.projectKey) ?? set.workspacePath;
          return (
            <li key={set.setId} className="flex flex-col gap-1 rounded-xl px-2 py-1.5" data-testid="agent-manager-attempt-set">
              <div className="flex min-w-0 items-center gap-2">
                <GitCompareArrowsIcon aria-hidden className="size-4 shrink-0 text-foreground-subtle" />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-ui-base font-medium text-foreground">{set.title}</span>
                  <span className="truncate text-ui-sm text-foreground-subtle">
                    {project} · {attemptSetSummary(set)}
                  </span>
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-label={`Compare attempts of ${set.title}`}
                  onClick={() =>
                    requestEvidence({
                      kind: "compare-attempts",
                      setId: set.setId,
                      target: { workspacePath: set.workspacePath, ...(set.workspaceIdentity ? { workspaceIdentity: set.workspaceIdentity } : {}) },
                    })
                  }
                >
                  Compare
                </Button>
              </div>
              <ul className="ml-6 flex flex-col gap-0.5">
                {set.attempts.map((attempt) => (
                  <li key={attempt.attemptId} className="flex min-w-0 gap-2 text-ui-sm">
                    <span className="shrink-0 text-foreground">Attempt {attempt.index}</span>
                    <span className="min-w-0 flex-1 truncate text-foreground-subtle">{attemptModelLabel(attempt)}</span>
                    <span className="shrink-0 text-foreground">{attemptStatusLabel(attempt)}</span>
                  </li>
                ))}
              </ul>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
