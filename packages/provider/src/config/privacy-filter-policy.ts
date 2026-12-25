// The single decision whether a provider's requests are filtered (specs/privacy-filter.md, "Which
// requests"), used by the agent's model adapter and the provider settings.
import {
  PRIVACY_FILTER_CATEGORIES,
  PRIVACY_FILTER_DEFAULT_NEURAL_CATEGORIES,
  PRIVACY_FILTER_NEURAL_CATEGORIES,
  normalizePrivacyFilterTerms,
  privacyFilterRegionCategories,
  type PrivacyFilterBuiltinCategory,
  type PrivacyFilterNeuralCategory,
} from "@orvlet/shared/privacy-filter";
import type { ProviderPrivacyFilterConfig } from "./provider-data-schema.js";
import { isLocalNetworkProviderBaseUrl } from "./provider-response-timeout.js";

export interface PrivacyFilterPolicy {
  /** Requests to this provider are filtered. */
  active: boolean;
  /** The endpoint counts as a cloud endpoint (not local, or marked as forwarding). */
  remoteEndpoint: boolean;
  categories: readonly PrivacyFilterBuiltinCategory[];
  terms: readonly string[];
  /** The optional local neural lane (specs/privacy-filter.md, "Neural detection"), when turned on. */
  neural?: PrivacyFilterNeuralPolicy;
}

export interface PrivacyFilterNeuralPolicy {
  checkpoint: string;
  engineProviderId?: string;
  categories: readonly PrivacyFilterNeuralCategory[];
  minScore: number;
  /**
   * Refuse the request when the lane cannot run (specs/privacy-filter.md, "Failure: don't send").
   * True unless the config says `false`, so an existing lane without the field fails closed.
   */
  requireDetection: boolean;
}

/** The default span score threshold of the neural lane. */
export const PRIVACY_FILTER_NEURAL_DEFAULT_MIN_SCORE = 0.6;

export function resolvePrivacyFilterPolicy(api: {
  readonly baseUrl?: string | null;
  readonly privacyFilter?: ProviderPrivacyFilterConfig | null;
} | null | undefined): PrivacyFilterPolicy {
  const config = api?.privacyFilter ?? undefined;
  const remoteEndpoint =
    config?.endpointLocality === "remote" || !isLocalNetworkProviderBaseUrl(api?.baseUrl);
  const categories = config?.categories
    ? PRIVACY_FILTER_CATEGORIES.filter((category) => config.categories!.includes(category))
    : config?.regions && config.regions.length > 0
      ? privacyFilterRegionCategories(config.regions)
      : PRIVACY_FILTER_CATEGORIES;
  const terms = normalizePrivacyFilterTerms(config?.terms ?? undefined);
  const neuralConfig = config?.neural?.enabled === true ? config.neural : undefined;
  const neuralCategories = neuralConfig
    ? neuralConfig.categories
      ? PRIVACY_FILTER_NEURAL_CATEGORIES.filter((category) => neuralConfig.categories!.includes(category))
      : PRIVACY_FILTER_DEFAULT_NEURAL_CATEGORIES
    : [];
  const neural: PrivacyFilterNeuralPolicy | undefined =
    neuralConfig && neuralCategories.length > 0
      ? {
          checkpoint: neuralConfig.checkpoint,
          ...(neuralConfig.engineProviderId ? { engineProviderId: neuralConfig.engineProviderId } : {}),
          categories: neuralCategories,
          minScore: neuralConfig.minScore ?? PRIVACY_FILTER_NEURAL_DEFAULT_MIN_SCORE,
          requireDetection: neuralConfig.requireDetection !== false,
        }
      : undefined;
  return {
    active:
      config?.enabled === true && remoteEndpoint && (categories.length > 0 || terms.length > 0 || neural !== undefined),
    remoteEndpoint,
    categories,
    terms,
    ...(neural ? { neural } : {}),
  };
}
export type { ProviderPrivacyFilterConfig } from "./provider-data-schema.js";
