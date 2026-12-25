// The Pi card's session import (row 3101): Pi does not speak ACP, so its sessions are the files under its own session folder. The same
// reviewed import as the conversation wizard (preview, confirm, import once per session) opens here already set to Pi for this project.
import { lazy, Suspense, useState } from "react";
import { Button } from "@/components/ui/button.js";

const Wizard = lazy(() => import("@/settings/ConversationImportWizard.js").then((module) => ({ default: module.ConversationImportWizardSection })));

export function PiSessionsPanel({ workspacePath, workspaceIdentity }: { workspacePath: string; workspaceIdentity?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="pb-2" data-testid="settings-coding-agent-pi-sessions">
      <Button type="button" variant="outline" size="sm" data-testid="settings-coding-agent-pi-sessions-list" onClick={() => setOpen((value) => !value)}>
        {open ? "Hide Pi sessions" : "List Pi sessions in this project"}
      </Button>
      {open ? (
        <Suspense fallback={null}>
          <Wizard workspacePath={workspacePath} {...(workspaceIdentity ? { workspaceIdentity } : {})} defaultSource="pi" />
        </Suspense>
      ) : null}
    </div>
  );
}
