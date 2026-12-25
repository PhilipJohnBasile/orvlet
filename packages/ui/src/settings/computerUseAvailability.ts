import type { RemoteTarget } from "@orvlet/shared";

/**
 * This build ships no Computer Use runtime (see specs/vendor-service-removal.md).
 * These helpers remain only because the plugin settings list still calls them; they are inert
 * and never surface a Computer Use entry. Remove once the plugin settings stop importing them.
 */
interface ComputerUseAvailability {
  kind: string;
  supported: boolean;
}

interface ComputerUseAvailabilityInput {
  isDesktop?: boolean;
  isMacDesktop?: boolean;
  remoteSessionId?: string | null;
  remoteTarget?: RemoteTarget | null;
  workspaceIdentity?: string | null;
}

export function resolveComputerUseAvailability(
  _input: ComputerUseAvailabilityInput = {},
): ComputerUseAvailability {
  return { kind: "unavailable", supported: false };
}

export function matchesComputerUseSearch(_query: string): boolean {
  return false;
}

export function isComputerUseRemote(_availability: ComputerUseAvailability): boolean {
  return false;
}
