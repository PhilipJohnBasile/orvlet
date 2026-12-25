import { FolderOpen } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button.js";
import { Empty } from "@/components/ui/empty.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { useSettingsOpenWorkspace } from "@/settings/SettingsOpenWorkspaceContext.js";

/**
 * The one "open a project" notice for project-scoped Settings sections (Code map, Instructions &
 * rules, Project folders, Evaluations, Compare models, Workspace file search, Command sandbox), so
 * every section without a project shows the same card with the one action that resolves it.
 */
export function SettingsNoProjectNotice({
  children,
  testId,
  title,
  showOpenAction = true,
}: {
  children: ReactNode;
  testId?: string;
  title?: ReactNode;
  showOpenAction?: boolean;
}) {
  const openWorkspace = useSettingsOpenWorkspace();
  return (
    <SettingsGroupCard>
      <div className="px-4 py-3" data-testid={testId}>
        <Empty
          className="items-start px-0 py-2 text-left"
          icon={<FolderOpen aria-hidden="true" />}
          title={title ?? (showOpenAction ? "Open a project first" : "Not available on this host")}
          description={children}
          action={
            showOpenAction && openWorkspace ? (
              <Button type="button" size="sm" onClick={openWorkspace}>
                Open project…
              </Button>
            ) : null
          }
        />
      </div>
    </SettingsGroupCard>
  );
}
