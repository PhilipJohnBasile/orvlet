/**
 * Project settings dialog (specs/ui-in-context-settings.md, P4-2): the project menu opens Git and worktrees,
 * Project folders, Environment and Instructions and rules for the project whose menu was used, not for whichever
 * workspace is active. The dialog mounts the existing Settings sections with that project's path and identity, so
 * every control and every stored value stays exactly what it was and remains scoped to the project.
 */
import { memo } from "react";
import type { WorkspacePurpose } from "@orvlet/shared";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
import { EnvironmentsSection } from "@/environments/EnvironmentsSection.js";
import { GitSettingsSection } from "@/settings/GitSettingsSection.js";
import { InstructionsRulesSection } from "@/settings/InstructionsRulesSection.js";
import { ProjectFoldersSection } from "@/settings/ProjectFoldersSection.js";
import { WorkspaceProvidersSection } from "@/v4/project/WorkspaceProvidersSection.js";
import { projectSettingsEntries, type ProjectSettingsEntryId } from "@/v4/project/projectSettingsEntries.js";

export interface ProjectSettingsTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  workspacePurpose?: WorkspacePurpose;
  label?: string;
}

export const ProjectSettingsDialog = memo(function ProjectSettingsDialog({
  target,
  entry,
  onOpenChange,
}: {
  target: ProjectSettingsTarget;
  /** The open tab, or null while the dialog is closed. */
  entry: ProjectSettingsEntryId | null;
  onOpenChange: (open: boolean) => void;
}) {
  const entries = projectSettingsEntries({ remote: false });
  return (
    <Dialog open={entry !== null} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] max-w-3xl overflow-y-auto" data-testid="project-settings-dialog">
        <DialogHeader>
          <DialogTitle>Project settings</DialogTitle>
          <DialogDescription>
            {target.label ? `${target.label}: ` : ""}Git and worktrees, folders, environment and instructions for this project.
          </DialogDescription>
        </DialogHeader>
        <Tabs key={entry ?? "closed"} defaultValue={entry ?? entries[0]!.id}>
          <TabsList>
            {entries.map((item) => (
              <TabsTrigger key={item.id} value={item.id} data-testid={`project-settings-tab-${item.id}`}>
                {item.label}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value="git" data-testid="project-settings-git">
            <GitSettingsSection workspacePath={target.workspacePath} workspaceIdentity={target.workspaceIdentity} />
          </TabsContent>
          <TabsContent value="projectFolders" data-testid="project-settings-projectFolders">
            <ProjectFoldersSection
              workspacePath={target.workspacePath}
              workspaceIdentity={target.workspaceIdentity}
              workspacePurpose={target.workspacePurpose}
              workspaceLabel={target.label}
            />
          </TabsContent>
          <TabsContent value="environments" data-testid="project-settings-environments">
            <EnvironmentsSection workspacePath={target.workspacePath} workspaceIdentity={target.workspaceIdentity} />
          </TabsContent>
          <TabsContent value="instructionsRules" data-testid="project-settings-instructionsRules">
            <InstructionsRulesSection
              workspacePath={target.workspacePath}
              workspaceIdentity={target.workspaceIdentity}
              workspacePurpose={target.workspacePurpose}
              workspaceLabel={target.label}
            />
          </TabsContent>
          <TabsContent value="providers" data-testid="project-settings-providers">
            <WorkspaceProvidersSection
              workspacePath={target.workspacePath}
              workspaceIdentity={target.workspaceIdentity}
            />
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
});
