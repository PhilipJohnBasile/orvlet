// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Project standalone tracker bindings panel inside IssuesPage (specs/unified-issues-hub.md):
// reads `supportedTrackers()` and `listProjectBindings()`, and binds/clears standalone tracker
// scopes (e.g. Linear team key) per project via `setProjectBinding()`.
import { useCallback, useEffect, useState } from "react";
import {
  issueProjectWorkspaceKey,
  type IssueProjectDescriptor,
  type IssueTrackerKind,
  type StandaloneTrackerProjectBinding,
} from "@orvlet/shared/unified-issues";
import type { IIssueService } from "@orvlet/services";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { issueTrackerLabel } from "./issuePresentation.js";

export function IssueProjectBindingsPanel({
  issueService,
  projects,
  onChanged,
}: {
  issueService: IIssueService;
  projects: readonly IssueProjectDescriptor[];
  onChanged: () => void;
}) {
  const [trackers, setTrackers] = useState<IssueTrackerKind[]>([]);
  const [bindings, setBindings] = useState<StandaloneTrackerProjectBinding[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [busyProjectId, setBusyProjectId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [supported, current] = await Promise.all([
        issueService.supportedTrackers(),
        issueService.listProjectBindings(),
      ]);
      setTrackers(supported);
      setBindings(current);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Could not load tracker bindings.");
    } finally {
      setLoading(false);
    }
  }, [issueService]);

  useEffect(() => {
    void load();
  }, [load]);

  const byProject = new Map(bindings.map((entry) => [entry.workspaceKey ?? entry.projectId, entry]));

  const saveBinding = async (project: IssueProjectDescriptor, value: string | null) => {
    const [scope, ...additionalScopes] = (value ?? "").split(",").map((part) => part.trim()).filter(Boolean);
    setBusyProjectId(issueProjectWorkspaceKey(project));
    setError(null);
    try {
      await issueService.setProjectBinding({
        ...project,
        binding: scope ? { tracker: "linear", scope, additionalScopes } : null,
      });
      await load();
      onChanged();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "Could not update tracker binding.");
    } finally {
      setBusyProjectId(null);
    }
  };

  return (
    <section
      className="space-y-3 border-b border-border bg-surface px-4 py-3"
      aria-label="Project tracker bindings"
      data-testid="issues-project-bindings-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h2 className="text-ui-base font-medium text-foreground">Project tracker bindings</h2>
          <p className="text-ui-sm text-foreground-subtle">
            Git host trackers are detected from repository remotes. Enter comma-separated Linear team keys. Use account/team for a named account.
          </p>
        </div>
        {trackers.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1" data-testid="issues-supported-trackers">
            {trackers.map((kind) => (
              <Badge key={kind} variant="outline">
                {issueTrackerLabel(kind)}
              </Badge>
            ))}
          </div>
        ) : null}
      </div>

      {error ? (
        <p role="alert" className="text-ui-sm text-destructive" data-testid="issues-bindings-error">
          {error}
        </p>
      ) : null}

      {loading ? (
        <p className="text-ui-sm text-foreground-subtle">Loading tracker bindings…</p>
      ) : projects.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle">Open a project to configure tracker bindings.</p>
      ) : (
        <ul className="space-y-2" data-testid="issues-project-bindings-list">
          {projects.map((project) => {
            const workspaceKey = issueProjectWorkspaceKey(project);
            const current = byProject.get(workspaceKey) ??
              (project.workspaceIdentity ? undefined : byProject.get(project.projectId));
            const savedScopes = current ? [current.scope, ...(current.additionalScopes ?? [])].join(", ") : "";
            const draft = drafts[workspaceKey] ?? savedScopes;
            const busy = busyProjectId === workspaceKey;
            return (
              <li
                key={project.projectId}
                className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-ui-sm"
                data-testid={`issues-project-binding-${project.projectId}`}
              >
                <div className="min-w-0 flex-1">
                  <span className="font-medium text-foreground">{project.projectTitle}</span>
                  {current ? (
                    <span className="ml-2 font-mono text-ui-xs text-foreground-subtle">
                      Linear · {savedScopes}
                    </span>
                  ) : (
                    <span className="ml-2 text-ui-xs text-foreground-subtlest">
                      No standalone binding
                    </span>
                  )}
                </div>
                <Input
                  aria-label={`Linear team scopes for ${project.projectTitle}`}
                  placeholder="ENG, work/OPS"
                  className="h-7 w-48 font-mono text-ui-xs"
                  value={draft}
                  disabled={busy}
                  data-testid={`issues-binding-input-${project.projectId}`}
                  onChange={(event) =>
                    setDrafts((prev) => ({ ...prev, [workspaceKey]: event.target.value }))
                  }
                />
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={busy || !draft.trim()}
                  data-testid={`issues-binding-save-${project.projectId}`}
                  onClick={() => void saveBinding(project, draft)}
                >
                  Bind
                </Button>
                {current ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    data-testid={`issues-binding-clear-${project.projectId}`}
                    onClick={() => {
                      setDrafts((prev) => ({ ...prev, [workspaceKey]: "" }));
                      void saveBinding(project, null);
                    }}
                  >
                    Clear
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
