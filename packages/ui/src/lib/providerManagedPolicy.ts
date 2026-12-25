import {
  MANAGED_REQUIREMENT_BLOCKED_MESSAGE,
  isProviderAllowed,
  type ManagedRequirements,
} from "@orvlet/shared/managed-requirements";

/**
 * The reason a model provider card cannot be used, or undefined when the administrator's
 * allowedProviders list permits it (specs/managed-policy.md). The Host enforces the same list
 * before it resolves credentials, so a card is only telling the user what the start path does.
 */
export function providerManagedBlockedReason(
  requirements: ManagedRequirements | null | undefined,
  providerId: string,
): string | undefined {
  return isProviderAllowed(requirements, providerId) ? undefined : MANAGED_REQUIREMENT_BLOCKED_MESSAGE;
}
