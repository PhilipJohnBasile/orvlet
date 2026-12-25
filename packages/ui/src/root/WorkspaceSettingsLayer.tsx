import { useEffect } from "react";
import { createPortal } from "react-dom";
import { useSettingsHost } from "@/app-shell/settingsHost.js";
import { LazySettingsPage as SettingsPage } from "@/LazySettingsPage.js";
import { ServiceProvider } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import type { WorkspaceSettingsLayerProps } from "@/root/types.js";

export function WorkspaceSettingsLayer({
  workspaceScopedServices,
  isDesktop,
  isMacDesktop,
  captionWorkspacePath,
  onBack,
  onCreateTask,
  onOpenWorkspace,
  allowOpenWorkspace,
}: WorkspaceSettingsLayerProps) {
  useEffect(() => {
    logger.info("[Root] settings layer mounted");
    return () => {
      logger.info("[Root] settings layer unmounted");
    };
  }, []);

  // With a workspace shell mounted, Settings renders inside its content column beside the app sidebar.
  const host = useSettingsHost();
  const embedded = host !== null;
  const page = (
    <div className={embedded ? "h-full w-full min-w-0 overflow-clip" : "absolute inset-0 z-10 min-w-0 overflow-clip"}>
      {workspaceScopedServices ? (
        <ServiceProvider services={workspaceScopedServices}>
          <SettingsPage
            embedded={embedded}
            isDesktop={isDesktop}
            isMacDesktop={isMacDesktop}
            captionWorkspacePath={captionWorkspacePath}
            onBack={onBack}
            onCreateTask={onCreateTask}
            onOpenWorkspace={onOpenWorkspace}
            allowOpenWorkspace={allowOpenWorkspace}
          />
        </ServiceProvider>
      ) : (
        <SettingsPage
          embedded={embedded}
          isDesktop={isDesktop}
          isMacDesktop={isMacDesktop}
          captionWorkspacePath={captionWorkspacePath}
          onBack={onBack}
          onCreateTask={onCreateTask}
          onOpenWorkspace={onOpenWorkspace}
          allowOpenWorkspace={allowOpenWorkspace}
        />
      )}
    </div>
  );
  return host ? createPortal(page, host) : page;
}
