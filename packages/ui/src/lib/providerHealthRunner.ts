// Runs provider health checks through the existing model-listing request (no new endpoint, no retries).
import { isLocalOnlyUrl } from "@orvlet/shared";
import { classifyDiscovery, shouldCheckProvider, type ProviderHealthEntry, type ProviderHealthOrigin, type ProviderHealthTarget } from "@/lib/providerHealth.js";

interface ProviderViewLike {
  providerId: string;
  providerName?: string | null;
  templateId?: string | null;
  enabled: boolean;
  effectiveConfig?: { api?: { baseUrl?: string | null } | null } | null;
}

const ON_DEVICE_TEMPLATES = new Set(["apple-foundation-models"]);

export function healthTargets(providers: readonly ProviderViewLike[]): ProviderHealthTarget[] {
  return providers.map((provider) => {
    const baseUrl = provider.effectiveConfig?.api?.baseUrl ?? "";
    const local = (!!provider.templateId && ON_DEVICE_TEMPLATES.has(provider.templateId)) || (baseUrl.length > 0 && /^https?:/u.test(baseUrl) && isLocalOnlyUrl(baseUrl));
    return { providerId: provider.providerId, name: provider.providerName?.trim() || provider.providerId, local, enabled: provider.enabled };
  });
}

export interface HealthDiscoveryService {
  discoverModels(providerId: string): Promise<{ ok: true; models: readonly { kind?: string }[] } | { ok: false; error: { code: string; message: string } }>;
}

/** Checks one provider; a thrown error is recorded as a failed check, never retried. */
export async function checkProviderHealth(service: HealthDiscoveryService, target: ProviderHealthTarget, origin: ProviderHealthOrigin, now: () => number = Date.now): Promise<ProviderHealthEntry> {
  const base = { providerId: target.providerId, name: target.name, local: target.local, origin };
  try {
    const answer = await service.discoverModels(target.providerId);
    return { ...base, ...classifyDiscovery(answer, target.local), checkedAt: now() };
  } catch (error) {
    return { ...base, state: "failed", reason: error instanceof Error ? error.message : String(error), fix: "open-settings", checkedAt: now() };
  }
}

/** Checks every provider the origin allows, one at a time (each is one visible connection-log entry). */
export async function checkProviders(input: {
  service: HealthDiscoveryService;
  targets: readonly ProviderHealthTarget[];
  origin: ProviderHealthOrigin;
  cloudChecks: boolean;
  record: (entry: ProviderHealthEntry) => void;
  now?: () => number;
}): Promise<number> {
  let checked = 0;
  for (const target of input.targets) {
    if (!shouldCheckProvider(target, input.origin, input.cloudChecks)) continue;
    input.record(await checkProviderHealth(input.service, target, input.origin, input.now));
    checked += 1;
  }
  return checked;
}
