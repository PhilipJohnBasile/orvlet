// Full-page "New visual workflow" in Automations → Workflows (specs/visual-workflow-editor.md). The
// workflow is created in the chosen project's `.orvlet/workflows/`; after the first save the page
// switches to that workflow's detail view.
import { useMemo, useState } from "react";
import { resolveWorkspaceKey } from "@orvlet/shared";
import { Label } from "@/components/ui/label.js";
import { Spinner } from "@/components/ui/spinner.js";
import { cn } from "@/components/lib/utils.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { AutomationWorkspaceOption } from "@/settings/automationWorkspaceOptions.js";
import { SettingsBreadcrumbReporter } from "@/settings/SettingsHeaderBreadcrumb.js";
import { SETTINGS_FRAME_CONTENT_CLASSNAME } from "@/settings/SettingsPageParts.js";
import { useSavedWorkflowProjectTargets } from "@/settings/saved-workflows/useSavedWorkflowProjectTargets.js";
import { VisualWorkflowEditor } from "@/settings/saved-workflows/visual-editor/LazyVisualWorkflowEditor.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

interface NewVisualWorkflowViewProps {
  projects: readonly AutomationWorkspaceOption[];
  initialProjectKey: string | null;
  onBack: () => void;
  onCreated: (workspaceKey: string, name: string) => void;
}

function optionKey(option: AutomationWorkspaceOption): string {
  return resolveWorkspaceKey({
    workspacePath: option.workspacePath,
    ...(option.workspaceIdentity ? { workspaceIdentity: option.workspaceIdentity } : {}),
  });
}

export function NewVisualWorkflowView({ projects, initialProjectKey, onBack, onCreated }: NewVisualWorkflowViewProps) {
  const { intl } = useOrvletIntl();
  const [projectKey, setProjectKey] = useState(
    initialProjectKey ?? (projects[0] ? optionKey(projects[0]) : ""),
  );
  const project = useMemo(
    () => projects.find((candidate) => optionKey(candidate) === projectKey) ?? projects[0],
    [projectKey, projects],
  );
  return (
    <div className={cn(SETTINGS_FRAME_CONTENT_CLASSNAME, "flex flex-col gap-6")}>
      <SettingsBreadcrumbReporter
        items={[{ label: intl.formatMessage({ id: "visualWorkflow.new.title" }) }]}
        onSectionSelect={onBack}
      />
      <div className="flex flex-col gap-1">
        <h1 className="text-ui-lg font-medium">{intl.formatMessage({ id: "visualWorkflow.new.title" })}</h1>
        <p className="text-ui-sm text-foreground-subtle">{intl.formatMessage({ id: "visualWorkflow.new.hint" })}</p>
      </div>
      {project === undefined ? (
        <p className="text-ui-base text-foreground-subtle">{intl.formatMessage({ id: "workflows.hub.noWorkspace" })}</p>
      ) : (
        <>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="visual-workflow-project">{intl.formatMessage({ id: "visualWorkflow.new.project" })}</Label>
            <Select value={optionKey(project)} onValueChange={(nextValue) => setProjectKey(nextValue)}>
<SelectTrigger size="default" className="h-7 max-w-md" id="visual-workflow-project">
<SelectValue />
</SelectTrigger>
<SelectContent>
              {projects.map((candidate) => (
                <SelectItem value={optionKey(candidate)} key={optionKey(candidate)}>
                  {candidate.workspacePath}
                </SelectItem>
              ))}
            </SelectContent>
</Select>
          </div>
          <NewVisualWorkflowEditor
            key={optionKey(project)}
            project={project}
            onBack={onBack}
            onCreated={(name) => onCreated(optionKey(project), name)}
          />
        </>
      )}
    </div>
  );
}

function NewVisualWorkflowEditor({
  project,
  onBack,
  onCreated,
}: {
  project: AutomationWorkspaceOption;
  onBack: () => void;
  onCreated: (name: string) => void;
}) {
  const { services, rpcReady } = useWorkspaceServicesResolution(
    project.workspacePath,
    project.remoteSessionId ?? null,
    project.workspaceIdentity,
    project.remoteTarget,
  );
  const { target } = useSavedWorkflowProjectTargets(project, project.remoteSessionId ?? null);
  if (!rpcReady) {
    return (
      <div className="flex h-40 items-center justify-center">
        <Spinner className="size-5" />
      </div>
    );
  }
  return (
    <VisualWorkflowEditor
      agentService={services.orvletAgentService}
      target={target}
      onSaved={({ name }) => onCreated(name)}
      onCancel={onBack}
    />
  );
}
