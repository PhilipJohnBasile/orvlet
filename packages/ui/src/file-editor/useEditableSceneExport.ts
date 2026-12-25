import { useLayoutEffect, useMemo, useState } from "react";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { toast } from "@/components/ui/toast.js";
import type { ArtifactSidePaneTab } from "@/artifacts/artifactSidePaneTab.js";
import {
  parseEditableScene,
  sceneJson,
  preparedSceneExportSchema,
} from "@orvlet/shared/editable-scene";

export function useEditableSceneExport(
  tab: ArtifactSidePaneTab,
  path: string,
  artifactId: string | undefined,
  versionHash: string | null,
  visible: boolean,
) {
  const platform = usePlatform();
  const resolution = useWorkspaceServicesResolution(
    tab.workspacePath,
    tab.remoteSessionId,
    tab.workspaceIdentity,
  );
  const service = resolution.services.artifactService;
  const scope = useMemo(
    () => ({ active: false, busy: false }),
    [
      service,
      resolution.services,
      platform.saveFileGuarded,
      tab.taskId,
      tab.workspacePath,
      tab.workspaceIdentity?.trim() || tab.workspacePath,
      tab.remoteSessionId,
      resolution.remoteSessionId,
      path,
      artifactId,
      versionHash,
      visible,
    ],
  );
  useLayoutEffect(() => {
    scope.active = visible;
    return () => {
      scope.active = false;
    };
  }, [scope, visible]);
  const [busyScope, setBusyScope] = useState<typeof scope | null>(null);
  const available = Boolean(
    service?.prepareSceneExport &&
    platform.saveFileGuarded &&
    artifactId &&
    versionHash &&
    path.endsWith(".scene.svg"),
  );
  const save = async () => {
    if (
      !available ||
      !scope.active ||
      scope.busy ||
      !service?.prepareSceneExport ||
      !platform.saveFileGuarded ||
      !artifactId ||
      !versionHash
    )
      return;
    scope.busy = true;
    setBusyScope(scope);
    const params = {
      taskId: tab.taskId,
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity?.trim() ? { workspaceIdentity: tab.workspaceIdentity.trim() } : {}),
      ...(resolution.remoteSessionId ? { remoteSessionId: resolution.remoteSessionId } : {}),
      artifactId,
      versionHash,
    };
    try {
      const prepared = preparedSceneExportSchema.parse(await service.prepareSceneExport(params));
      const data = sceneJson(parseEditableScene(prepared.data));
      if (
        !scope.active ||
        prepared.path !== path ||
        prepared.versionHash !== versionHash ||
        prepared.artifactId !== artifactId ||
        prepared.taskId !== params.taskId ||
        prepared.workspacePath !== params.workspacePath ||
        (prepared.workspaceIdentity?.trim() || prepared.workspacePath) !==
          (params.workspaceIdentity || params.workspacePath) ||
        prepared.remoteSessionId !== params.remoteSessionId
      )
        throw new Error("The scene owner or version changed.");
      const result = await platform.saveFileGuarded(
        {
          data: new TextEncoder().encode(data).buffer,
          suggestedName: path
            .split(/[\\/]/)
            .pop()!
            .replace(/\.scene\.svg$/, ".excalidraw"),
        },
        async () => {
          if (!scope.active) return false;
          try {
            const current = preparedSceneExportSchema.parse(
              await service.prepareSceneExport!(params),
            );
            return (
              scope.active &&
              current.path === prepared.path &&
              current.data === prepared.data &&
              current.versionHash === versionHash &&
              current.artifactId === artifactId &&
              current.taskId === params.taskId &&
              current.workspacePath === params.workspacePath &&
              (current.workspaceIdentity?.trim() || current.workspacePath) ===
                (params.workspaceIdentity || params.workspacePath) &&
              current.remoteSessionId === params.remoteSessionId
            );
          } catch {
            return false;
          }
        },
      );
      if (!scope.active) return;
      if (result.success) toast("Editable scene saved.");
      else if (!result.canceled)
        toast(
          result.error === "stale_scene"
            ? "The scene changed. Choose the current version again."
            : "Editable scene export failed.",
          { variant: "warning" },
        );
    } catch (error) {
      if (scope.active)
        toast(error instanceof Error ? error.message : "Editable scene export failed.", {
          variant: "warning",
        });
    } finally {
      scope.busy = false;
      setBusyScope((current) => (current === scope ? null : current));
    }
  };
  return { available, busy: busyScope === scope, save };
}
