// The privacy filter options for the hand-over to an external agent (specs/external-agents.md, "What
// the hand-over contains"): the union of the categories and terms of every configured provider that
// has the filter turned on, treating the external agent as a cloud endpoint. Undefined when none has.
import {
  PRIVACY_FILTER_CATEGORIES,
  normalizePrivacyFilterTerms,
  type PrivacyFilterBuiltinCategory,
  type PrivacyFilterDetectorOptions,
} from "@orvlet/shared/privacy-filter";

interface ProviderView {
  readonly providers: ReadonlyArray<{ readonly config: { readonly api?: unknown } }>;
}

interface PrivacyFilterConfig {
  enabled?: boolean;
  categories?: readonly string[];
  terms?: readonly string[];
}

export function externalAgentHandoffPrivacy(view: ProviderView | undefined): PrivacyFilterDetectorOptions | undefined {
  if (!view) return undefined;
  const categories = new Set<PrivacyFilterBuiltinCategory>();
  const terms: string[] = [];
  let enabled = false;
  for (const provider of view.providers) {
    const filter = (provider.config.api as { privacyFilter?: PrivacyFilterConfig | null } | undefined)?.privacyFilter;
    if (filter?.enabled !== true) continue;
    enabled = true;
    for (const category of PRIVACY_FILTER_CATEGORIES) {
      if (!filter.categories || filter.categories.includes(category)) categories.add(category);
    }
    terms.push(...(filter.terms ?? []));
  }
  if (!enabled) return undefined;
  return { categories: [...categories], terms: normalizePrivacyFilterTerms(terms) };
}
