import { useCallback, useLayoutEffect, useMemo } from "react";
import type { ArtifactSummary } from "@orvlet/services";
import { type DesignDevicePreset } from "@orvlet/shared/design-canvas";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { toast } from "@/components/ui/toast.js";
import type { ArtifactSidePaneTab } from "@/artifacts/artifactSidePaneTab.js";
import { DESIGN_IMPLEMENTATION_CHOOSE_EVENT } from "@/v4/composer/useDesignImplementationSelection.js";

/** Preparation stays on the workspace's owning Host; late replies retain their original scope. */
export function useDesignImplementation(tab: ArtifactSidePaneTab) {
  const { services, remoteSessionId, rpcReady } = useWorkspaceServicesResolution(
    tab.workspacePath,
    tab.remoteSessionId,
    tab.workspaceIdentity,
  );
  const scope = useMemo(
    () => ({ active: false }),
    [services, tab.taskId, tab.workspacePath, tab.workspaceIdentity, remoteSessionId],
  );
  useLayoutEffect(() => {
    scope.active = true;
    return () => {
      scope.active = false;
    };
  }, [scope]);
  return useCallback(
    async (
      artifactId: string,
      versionHash: string,
      device: DesignDevicePreset["id"],
      decision: ArtifactSummary,
    ) => {
      try {
        if (!rpcReady || !services.artifactService?.prepareDesignImplementation) {
          throw new Error(
            "This workspace's host cannot prepare a design implementation request yet.",
          );
        }
        const selection = await services.artifactService.prepareDesignImplementation({
          taskId: tab.taskId,
          workspacePath: tab.workspacePath,
          ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
          ...(remoteSessionId ? { remoteSessionId } : {}),
          artifactId,
          versionHash,
          device,
          decisionArtifactId: decision.artifactId,
          decisionVersionHash: decision.latestVersionHash,
        });
        if (!scope.active) return;
        const event = new CustomEvent(DESIGN_IMPLEMENTATION_CHOOSE_EVENT, {
          detail: selection,
          cancelable: true,
        });
        window.dispatchEvent(event);
        if (!event.defaultPrevented)
          throw new Error("Open this task's composer before choosing a design.");
        toast("Design added to the composer. Describe the implementation and press Send.");
      } catch (error) {
        if (scope.active)
          toast(error instanceof Error ? error.message : "Could not choose the design.", {
            variant: "warning",
          });
      }
    },
    [
      remoteSessionId,
      rpcReady,
      scope,
      services,
      tab.taskId,
      tab.workspaceIdentity,
      tab.workspacePath,
    ],
  );
}
