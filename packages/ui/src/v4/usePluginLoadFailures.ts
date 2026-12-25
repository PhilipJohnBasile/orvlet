// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { useEffect, useMemo, useState } from "react";
import { useServices } from "@/hooks/useServices.js";
import { addPluginSurfacesChangedListener } from "@/plugin-surfaces/pluginSurfaceLifecycle.js";
import { pluginLoadFailures, type PluginLoadFailure } from "./pluginLoadFailures.js";

/** Plugin load failures of the session's workspace, read from the existing Host plugin metadata (no new network). */
export function usePluginLoadFailures(
  workspacePath: string,
  workspaceIdentity?: string,
  remoteSessionId?: string | null,
): PluginLoadFailure[] {
  const { pluginManagementService } = useServices();
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{ scope: object; failures: PluginLoadFailure[] } | null>(null);
  const scope = useMemo(
    () => ({}),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new scope per input change
    [workspacePath, workspaceIdentity, remoteSessionId, pluginManagementService, revision],
  );
  useEffect(() => addPluginSurfacesChangedListener(() => setRevision((value) => value + 1)), []);
  useEffect(() => {
    if (!workspacePath || !pluginManagementService?.listPlugins) return;
    let cancelled = false;
    void Promise.resolve()
      .then(() =>
        pluginManagementService.listPlugins({
          workspacePath,
          ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}),
          ...(remoteSessionId ? { remoteSessionId } : {}),
        }),
      )
      .then((reply) => {
        if (!cancelled) setState({ scope, failures: pluginLoadFailures(reply.diagnostics) });
      })
      .catch(() => {
        if (!cancelled) setState({ scope, failures: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [scope, pluginManagementService, workspacePath, workspaceIdentity, remoteSessionId]);
  return state?.scope === scope ? state.failures : [];
}
