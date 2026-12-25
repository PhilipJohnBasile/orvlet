// Panels, views and viewers of the enabled plugins of a workspace (specs/plugin-surfaces.md), read
// through the Local Host's plugin service. Shared by every tool row of the window, re-read at most
// every 30 s and at once after a plugin change in this window ("Lifecycle"). A remote task offers
// none: its plugins belong to the other computer's Host.
import { useEffect, useState, useSyncExternalStore } from "react";
import type { PluginSurfaceEntry } from "@orvlet/shared/plugin-surfaces";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import type { ArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import { logger } from "@/logger.js";
import { addPluginSurfacesChangedListener, getPluginSurfacesChangeVersion } from "./pluginSurfaceLifecycle.js";

/** The workspace whose plugin surfaces a task may use, or null (none offered, remote task). */
export function pluginSurfaceWorkspace(
  opener: ArtifactOpener | null,
): { workspacePath: string; workspaceIdentity?: string } | null {
  if (!opener?.available || opener.remote || !opener.workspacePath) return null;
  return {
    workspacePath: opener.workspacePath,
    ...(opener.workspaceIdentity ? { workspaceIdentity: opener.workspaceIdentity } : {}),
  };
}

const TTL_MS = 30_000;
/** A listing read at `version` of this window's plugin changes is reused only while nothing changed. */
const cache = new Map<string, { at: number; version: number; value: Promise<PluginSurfaceEntry[]> }>();

/**
 * The change counter of this window's plugins; every hook re-reads when it moves. It is kept outside
 * React, so a hook mounted after a change (the task view returning from the plugin store) reads the
 * Host again instead of a listing cached before the change.
 */
function usePluginSurfacesChangeCount(): number {
  return useSyncExternalStore(addPluginSurfacesChangedListener, getPluginSurfacesChangeVersion, getPluginSurfacesChangeVersion);
}

export function usePluginSurfaces(workspace: { workspacePath?: string; workspaceIdentity?: string } | null): PluginSurfaceEntry[] {
  const service = useOptionalBaseWorkspaceServices()?.pluginManagementService ?? null;
  const [surfaces, setSurfaces] = useState<PluginSurfaceEntry[]>([]);
  const workspacePath = workspace?.workspacePath;
  const workspaceIdentity = workspace?.workspaceIdentity;
  const changeCount = usePluginSurfacesChangeCount();
  useEffect(() => {
    const list = service?.listPluginSurfaces?.bind(service);
    if (!list || !workspacePath) {
      setSurfaces([]);
      return;
    }
    const key = workspaceIdentity?.trim() || workspacePath;
    let entry = cache.get(key);
    if (!entry || entry.version !== changeCount || Date.now() - entry.at > TTL_MS) {
      entry = {
        at: Date.now(),
        version: changeCount,
        value: list({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) })
          .then((result) => result.surfaces)
          .catch((error: unknown) => {
            logger.warn("[plugin-surfaces] listing failed", error);
            cache.delete(key);
            return [];
          }),
      };
      cache.set(key, entry);
    }
    let active = true;
    void entry.value.then((value) => {
      if (active) setSurfaces(value);
    });
    return () => {
      active = false;
    };
  }, [changeCount, service, workspaceIdentity, workspacePath]);
  return surfaces;
}
