// Where a task's model requests went (specs/model-cost-and-budgets.md, "/session", "Model
// requests"). Pure: each serving provider's endpoint is read from this Mac's provider settings and
// described with the locality rules of the privacy filter and Work offline. Nothing is probed.
import { isLocalNetworkHost, isLoopbackProviderBaseUrl } from "@orvlet/provider";
import { ORVLET_ENGINE_PLACEHOLDER_BASE_URL, ORVLET_ENGINE_TEMPLATE_ID, isLoopbackHost } from "@orvlet/shared";
import { isPlainServedModelId } from "@orvlet/shared/served-model-id";

export type ServingEndpointKind =
  /** A loopback (or unspecified) address. */
  | "this-mac"
  /** The Orvlet Engine provider on this Mac. */
  | "engine"
  /** A private, link-local, CGNAT/Tailscale or `*.local` address. */
  | "local-network"
  /** Any other address. */
  | "cloud"
  /** A local address the user marked as forwarding to a cloud service. */
  | "cloud-through-local"
  /** The provider is configured but its base URL is missing or not http(s). */
  | "unknown"
  /** The provider is not in this Mac's provider settings. */
  | "not-configured"
  /** A remote workspace: the remote host made the request with its own providers. */
  | "remote-host"
  /** This Mac's provider settings are still loading. */
  | "pending";

export interface ServingModelEndpoint {
  providerId: string;
  /** The configured model ID the requests were made with. */
  modelId: string;
  /**
   * The models the server reported it served ("Served model"); empty when none was reported. A value
   * that is not a plain model file or name (a path or home folder from an older or remote host,
   * hidden characters) is null and shown as an unknown model, never verbatim.
   */
  servedModelIds: (string | null)[];
  requestCount: number;
  /** The provider's name when this Mac knows it, otherwise its ID. */
  providerLabel: string;
  kind: ServingEndpointKind;
  /** `host:port` (or `host` for a default port) where the kind names one, otherwise null. */
  address: string | null;
}

/** The provider facts the description needs; a provider settings form provider satisfies it. */
export interface EndpointProviderFacts {
  providerId: string;
  providerName?: string | null;
  templateId?: string | null;
  config: {
    api?: {
      baseUrl?: string | null;
      privacyFilter?: { endpointLocality?: "remote" | null } | null;
    } | null;
  };
}

/** The provider settings of this Mac, or why they are not available. */
export type EndpointProviderSource = readonly EndpointProviderFacts[] | "loading" | "unavailable";

function hostAddress(url: URL): string {
  return url.port ? `${url.hostname}:${url.port}` : url.hostname;
}

/** Where requests to one provider go, from its configuration on this Mac. */
export function describeProviderEndpoint(provider: EndpointProviderFacts): {
  kind: ServingEndpointKind;
  address: string | null;
} {
  const baseUrl = provider.config.api?.baseUrl?.trim() || null;
  if (provider.templateId === ORVLET_ENGINE_TEMPLATE_ID || baseUrl === ORVLET_ENGINE_PLACEHOLDER_BASE_URL) {
    return { kind: "engine", address: null };
  }
  let url: URL;
  try {
    url = new URL(baseUrl ?? "");
  } catch {
    return { kind: "unknown", address: null };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { kind: "unknown", address: null };
  const address = hostAddress(url);
  // Work offline's loopback rule (it includes the unspecified address) and the provider rule (it
  // includes IPv4-mapped loopback) both name this Mac.
  const thisMac = isLoopbackHost(url.hostname) || isLoopbackProviderBaseUrl(baseUrl);
  const local = thisMac || isLocalNetworkHost(url.hostname);
  // The privacy filter's rule: a local address marked as forwarding counts as the cloud.
  if (provider.config.api?.privacyFilter?.endpointLocality === "remote") {
    return local ? { kind: "cloud-through-local", address } : { kind: "cloud", address: url.hostname };
  }
  if (thisMac) return { kind: "this-mac", address };
  if (local) return { kind: "local-network", address };
  return { kind: "cloud", address: url.hostname };
}

/**
 * One entry per serving model of the task's usage, in the usage order. A remote workspace's
 * requests were made by the remote host, so nothing is said about their locality.
 */
export function describeServingModelEndpoints(input: {
  models: readonly { providerId: string; modelId: string; requestCount: number; servedModelIds?: readonly string[] }[];
  providers: EndpointProviderSource;
  remote: boolean;
}): ServingModelEndpoint[] {
  return input.models.map((model) => {
    const base = {
      providerId: model.providerId,
      modelId: model.modelId,
      servedModelIds: (model.servedModelIds ?? []).map((id) => (isPlainServedModelId(id) ? id : null)),
      requestCount: model.requestCount,
    };
    if (input.remote) return { ...base, providerLabel: model.providerId, kind: "remote-host", address: null };
    if (input.providers === "loading") return { ...base, providerLabel: model.providerId, kind: "pending", address: null };
    if (input.providers === "unavailable") return { ...base, providerLabel: model.providerId, kind: "unknown", address: null };
    const provider = input.providers.find((entry) => entry.providerId === model.providerId);
    if (!provider) return { ...base, providerLabel: model.providerId, kind: "not-configured", address: null };
    return { ...base, providerLabel: provider.providerName?.trim() || model.providerId, ...describeProviderEndpoint(provider) };
  });
}

/**
 * The model(s) the server reported it served, when they differ from the configured model ID
 * (specs/model-cost-and-budgets.md, "/session", "Served model"); null shows the configured ID alone.
 */
export function servedModelText(
  endpoint: Pick<ServingModelEndpoint, "modelId" | "servedModelIds">,
  unknownModel: string,
): string | null {
  const served = endpoint.servedModelIds;
  if (served.length === 0) return null;
  if (served.length === 1 && served[0] === endpoint.modelId) return null;
  return [...new Set(served.map((id) => id ?? unknownModel))].join(", ");
}

export interface ServedModelMismatch {
  configuredModelId: string;
  /** The differing served model(s) as `servedModelText` renders them. */
  servedText: string;
}

/**
 * Every configured model of a task's usage whose server-reported served model differs
 * (specs/model-cost-and-budgets.md, "Served-model warning"). Reported values are reduced with the
 * same plain-value rule as `/session`, so a path-like value is named `unknownModel`, never shown.
 */
export function findServedModelMismatches(
  models: readonly { modelId: string; servedModelIds?: readonly string[] }[],
  unknownModel: string,
): ServedModelMismatch[] {
  const mismatches: ServedModelMismatch[] = [];
  for (const model of models) {
    const servedText = servedModelText(
      {
        modelId: model.modelId,
        servedModelIds: (model.servedModelIds ?? []).map((id) =>
          isPlainServedModelId(id) ? id : null,
        ),
      },
      unknownModel,
    );
    if (servedText !== null) {
      mismatches.push({ configuredModelId: model.modelId, servedText });
    }
  }
  return mismatches;
}
