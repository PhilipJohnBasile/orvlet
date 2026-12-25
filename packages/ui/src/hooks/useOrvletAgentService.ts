import type { IOrvletAgentService } from "@orvlet/services";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";

export function useOrvletAgentService(
  workspacePath?: string,
  preferredRemoteSessionId?: string | null,
  workspaceIdentity?: string | null,
): IOrvletAgentService {
  // Always invoke useWorkspaceServices unconditionally to preserve React hook ordering.
  const services = useWorkspaceServices(
    workspacePath,
    preferredRemoteSessionId,
    workspaceIdentity,
  );
  return services.orvletAgentService;
}
