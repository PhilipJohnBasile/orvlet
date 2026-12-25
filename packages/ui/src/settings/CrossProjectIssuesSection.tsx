// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Settings → Git → Issues across projects
 * (specs/unified-issues-hub.md & specs/saved-filter-views.md, ledger rows #3251 & #3260).
 */
import { useMemo } from "react";
import type { IssueProjectDescriptor } from "@orvlet/shared/unified-issues";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { IssuesPage } from "@/issues/IssuesPage.js";
import { purgeLocalStorageResidueSoon } from "@/lib/localStorageResidue.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { useSettingsProjects } from "@/settings/SettingsScopeBar.js";

export function CrossProjectIssuesSection() {
  const projects = useSettingsProjects();
  const { issueService } = useServices();
  const platform = usePlatform();

  const descriptors = useMemo<IssueProjectDescriptor[]>(
    () =>
      projects.map((project) => ({
        projectId: project.key,
        projectTitle: project.label,
        workspacePath: project.workspacePath,
        ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
      })),
    [projects],
  );

  return (
    <SettingsSubsection
      title="Issues across projects"
      description="Multi-tracker issues across open projects (GitHub, GitLab, Forgejo/Gitea, Azure DevOps, and Linear) with saved named filter views."
    >
      <div className="p-4" data-testid="cross-project-issues-section">
        {issueService ? (
          <IssuesPage
            issueService={issueService}
            projects={descriptors}
            onSelectPullRequest={(pr) => {
              if (pr.url) void platform.openExternal(pr.url);
            }}
            onDeleteSavedView={() => purgeLocalStorageResidueSoon(platform)}
          />
        ) : (
          <p className="text-ui-base text-foreground-subtle" data-testid="cross-project-issues-unavailable">
            Unified issues are not available on this host.
          </p>
        )}
      </div>
    </SettingsSubsection>
  );
}
