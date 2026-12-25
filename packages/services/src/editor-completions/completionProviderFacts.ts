// The provider facts the editor completion service needs (specs/inline-tab-completion.md,
// "FIM path"), read from the Host's provider registry. No credential value is read when describing.
import { isLoopbackProviderBaseUrl, resolvePrivacyFilterPolicy, type Provider } from "@orvlet/provider";
import { isProviderCredentialReference, parseProviderCredentialPayload } from "@orvlet/provider-node";
import { ORVLET_ENGINE_PLACEHOLDER_BASE_URL, ORVLET_ENGINE_TEMPLATE_ID } from "@orvlet/shared/orvlet-engine";
import type { CompletionProviderFacts } from "./completionFimFormat.js";

export function describeCompletionProvider(providers: readonly Provider[], providerId: string): CompletionProviderFacts | null {
  const provider = providers.find((entry) => entry.providerId === providerId);
  if (!provider) return null;
  const api = provider.config.api;
  const access = provider.config.access as {
    apiKey?: string | null;
    credentialRef?: string | null;
    hasApiKey?: boolean;
    credentialSource?: unknown;
  };
  const baseUrl = api.baseUrl ?? null;
  const hasCustomHeaders =
    Object.keys(api.headers ?? {}).length > 0 || (api.headerNames?.length ?? 0) > 0;
  const hasApiKey =
    Boolean(access.apiKey?.trim()) || Boolean(access.credentialRef) || access.hasApiKey === true;
  const keyless = !hasApiKey && !access.credentialSource && !hasCustomHeaders;
  const bearerAuthFim =
    !keyless &&
    hasApiKey &&
    !access.credentialSource &&
    !hasCustomHeaders &&
    isLoopbackProviderBaseUrl(baseUrl);
  return {
    providerId,
    name: provider.providerName ?? providerId,
    apiType: api.type,
    baseUrl,
    // The same locality decision as the privacy filter: a local address the user marked as
    // forwarding to a cloud service ("endpointLocality": "remote") is remote.
    local: !resolvePrivacyFilterPolicy(api).remoteEndpoint,
    keyless,
    privacyFilter: api.privacyFilter?.enabled === true,
    engine: provider.templateId === ORVLET_ENGINE_TEMPLATE_ID || baseUrl === ORVLET_ENGINE_PLACEHOLDER_BASE_URL,
    templateId: provider.templateId ?? null,
    bearerAuthFim,
  };
}

/**
 * Resolves the bearer API key for an authenticated loopback FIM provider (such as `wisp-fim` or
 * `wisp-gateway` configured with `WISP_SERVE_TOKEN`) for the single request. Returns `null` for
 * non-loopback endpoints, providers with custom headers or external credential sources, or missing keys.
 */
export async function resolveCompletionProviderBearerToken(
  providers: readonly Provider[],
  providerId: string,
  loadCredential?: (credentialRef: string) => Promise<string | null>,
): Promise<string | null> {
  const provider = providers.find((entry) => entry.providerId === providerId);
  if (!provider) return null;
  const api = provider.config.api;
  if (!isLoopbackProviderBaseUrl(api.baseUrl ?? null)) return null;
  if (Object.keys(api.headers ?? {}).length > 0 || (api.headerNames?.length ?? 0) > 0) return null;
  const access = provider.config.access as {
    apiKey?: string | null;
    credentialRef?: string | null;
    credentialSource?: unknown;
  };
  if (access.credentialSource) return null;
  if (typeof access.apiKey === "string" && access.apiKey.trim()) {
    return access.apiKey.trim();
  }
  if (!access.credentialRef || !isProviderCredentialReference(access.credentialRef) || !loadCredential) {
    return null;
  }
  const raw = await loadCredential(access.credentialRef);
  if (raw === null) return null;
  const payload = parseProviderCredentialPayload(raw, providerId);
  if (payload.headers && Object.keys(payload.headers).length > 0) return null;
  return payload.apiKey?.trim() || null;
}
