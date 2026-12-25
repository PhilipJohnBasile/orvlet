import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
import { AutoModeRulesSection } from "@/settings/AutoModeRulesSection.js";
import { PermissionRulesSection } from "@/settings/PermissionRulesSection.js";

/**
 * Settings → Command sandbox → Permission rules | Auto mode (specs/tool-approvals.md; specs/approval-reviewer.md,
 * "Auto mode rules"; row 1819).
 */
export function PermissionsTabs({
  project,
  workspaceIdentity,
}: {
  project?: { name: string; path: string };
  workspaceIdentity?: string;
}) {
  return (
      <Tabs defaultValue="rules" data-testid="settings-permissions-tabs">
        <TabsList>
          <TabsTrigger value="rules" data-testid="settings-permissions-tab-rules">Permission rules</TabsTrigger>
          <TabsTrigger value="auto" data-testid="settings-permissions-tab-auto">Auto mode</TabsTrigger>
        </TabsList>
        <TabsContent value="rules">
          {project ? (
            <PermissionRulesSection
              projectName={project.name}
              workspacePath={project.path}
              {...(workspaceIdentity ? { workspaceIdentity } : {})}
            />
          ) : (
            <p className="py-3 text-ui-base text-foreground-subtle">Open a project to edit its permission rules.</p>
          )}
        </TabsContent>
        <TabsContent value="auto">
          <AutoModeRulesSection />
        </TabsContent>
      </Tabs>
  );
}
