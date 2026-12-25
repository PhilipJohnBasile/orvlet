import { useEffect, useState } from "react";
import { isManagedFeatureAllowed, MANAGED_REQUIREMENT_BLOCKED_MESSAGE, type ManagedRequirements } from "@orvlet/shared/managed-requirements";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";

type ManagedFeature = Parameters<typeof isManagedFeatureAllowed>[1];

/** Read-only presentation of this computer's policy; the Local Host remains the authority. */
export function useLocalManagedPolicy(feature: ManagedFeature) {
  const service = useOptionalBaseWorkspaceServices()?.systemService ?? null;
  const [read, setRead] = useState<{
    service: typeof service;
    status: "loading" | "ready" | "unavailable";
    requirements?: ManagedRequirements | null;
  } | null>(null);

  useEffect(() => {
    let disposed = false;
    let version = 0;
    const refresh = async () => {
      const current = ++version;
      setRead({ service, status: "loading" });
      if (!service?.getCommandSandboxSettings) {
        setRead({ service, status: "unavailable" });
        return;
      }
      try {
        const view = await service.getCommandSandboxSettings({});
        if (disposed || current !== version) return;
        setRead({ service, status: view.managedRequirements === undefined ? "unavailable" : "ready", requirements: view.managedRequirements });
      } catch {
        if (!disposed && current === version) setRead({ service, status: "unavailable" });
      }
    };
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      disposed = true;
      window.removeEventListener("focus", onFocus);
    };
  }, [service]);

  const status = read?.service === service ? read.status : "loading";
  const known = status === "ready";
  const blockedByAdministrator = known && !isManagedFeatureAllowed(read?.requirements, feature);
  return {
    allowed: known && !blockedByAdministrator,
    blockedByAdministrator,
    statusMessage: blockedByAdministrator
      ? MANAGED_REQUIREMENT_BLOCKED_MESSAGE
      : status === "unavailable"
        ? "Could not read this computer's administrator policy."
        : !known ? "Checking this computer's administrator policy…" : null,
  };
}
