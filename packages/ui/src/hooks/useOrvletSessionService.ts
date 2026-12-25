import type { IOrvletSessionService } from "@orvlet/services";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";

export function useOrvletSessionService(
  workspacePath?: string,
  preferredRemoteSessionId?: string | null,
  workspaceIdentity?: string | null,
): IOrvletSessionService {
  // Always invoke useWorkspaceServices unconditionally to preserve React hook ordering
  // when workspacePath transitions between undefined and a resolved path.
  const services = useWorkspaceServices(
    workspacePath,
    preferredRemoteSessionId,
    workspaceIdentity,
  );
  return services.orvletSessionService;
}
