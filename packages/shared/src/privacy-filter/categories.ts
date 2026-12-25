// Privacy filter categories (specs/privacy-filter.md, "Detection"). Pure data: shared by the
// agent's model adapter, the provider settings and the conversation view.

export const PRIVACY_FILTER_CATEGORIES = [
  "secret",
  "email",
  "phone",
  "card",
  "iban",
  "ssn",
  "ip",
  "uk_nino",
  "uk_nhs",
  "ca_sin",
  "au_tfn",
  "in_aadhaar",
  "in_pan",
  "br_cpf",
  "jp_mynumber",
] as const;

export type PrivacyFilterBuiltinCategory = (typeof PRIVACY_FILTER_CATEGORIES)[number];

/**
 * The detector groups that belong to a country or region (specs/privacy-filter.md, "Regional
 * presets"). A preset always adds the generic groups; these are the formats that only exist there.
 */
export const PRIVACY_FILTER_REGIONAL_CATEGORIES = [
  "uk_nino",
  "uk_nhs",
  "ca_sin",
  "au_tfn",
  "in_aadhaar",
  "in_pan",
  "br_cpf",
  "jp_mynumber",
] as const;
export type PrivacyFilterRegionalCategory = (typeof PRIVACY_FILTER_REGIONAL_CATEGORIES)[number];

/**
 * Categories of the optional local neural lane (specs/privacy-filter.md, "Neural detection"): text the
 * deterministic detectors cannot recognise by shape. Detected by a local token classifier only when
 * the user turned the lane on.
 */
export const PRIVACY_FILTER_NEURAL_CATEGORIES = ["person", "location", "organization", "id_number"] as const;
export type PrivacyFilterNeuralCategory = (typeof PRIVACY_FILTER_NEURAL_CATEGORIES)[number];
/** The neural categories on when the user did not choose: names, places and organizations. */
export const PRIVACY_FILTER_DEFAULT_NEURAL_CATEGORIES: readonly PrivacyFilterNeuralCategory[] = ["person", "location", "organization"];

/** `term` is the category of the user's own terms; it is on whenever terms are configured. */
export type PrivacyFilterCategory = PrivacyFilterBuiltinCategory | PrivacyFilterNeuralCategory | "term";

export const PRIVACY_FILTER_PLACEHOLDER_PREFIX: Readonly<Record<PrivacyFilterCategory, string>> = {
  secret: "SECRET",
  email: "EMAIL",
  phone: "PHONE",
  card: "CARD",
  iban: "IBAN",
  ssn: "SSN",
  ip: "IP",
  uk_nino: "UK_NINO",
  uk_nhs: "UK_NHS",
  ca_sin: "CA_SIN",
  au_tfn: "AU_TFN",
  in_aadhaar: "IN_AADHAAR",
  in_pan: "IN_PAN",
  br_cpf: "BR_CPF",
  jp_mynumber: "JP_MYNUMBER",
  person: "PERSON",
  location: "LOCATION",
  organization: "ORG",
  id_number: "IDNUM",
  term: "TERM",
};

export const PRIVACY_FILTER_CATEGORY_LABEL: Readonly<Record<PrivacyFilterCategory, string>> = {
  secret: "Secrets and keys",
  email: "Email addresses",
  phone: "Phone numbers",
  card: "Credit card numbers",
  iban: "Bank account numbers (IBAN)",
  ssn: "US social security numbers",
  ip: "IP addresses",
  uk_nino: "UK National Insurance numbers",
  uk_nhs: "UK NHS numbers",
  ca_sin: "Canadian Social Insurance Numbers",
  au_tfn: "Australian Tax File Numbers",
  in_aadhaar: "Indian Aadhaar numbers",
  in_pan: "Indian PAN numbers",
  br_cpf: "Brazilian CPF numbers",
  jp_mynumber: "Japanese My Number identifiers",
  person: "Names of people",
  location: "Places and addresses",
  organization: "Organizations",
  id_number: "Other ID numbers (passport, driver's license, tax and bank numbers)",
  term: "Your terms",
};

export const PRIVACY_FILTER_MAX_TERMS = 200;
export const PRIVACY_FILTER_TERM_MIN_LENGTH = 2;
export const PRIVACY_FILTER_TERM_MAX_LENGTH = 200;

/** `[EMAIL_12]`: a prefix of 2–12 capital letters, an underscore and 1–6 digits. */
export const PRIVACY_FILTER_PLACEHOLDER_PATTERN = /\[([A-Z]{2,12})_(\d{1,6})\]/g;
/** The longest a placeholder can be; streaming buffers never hold more than this. */
export const PRIVACY_FILTER_PLACEHOLDER_MAX_LENGTH = 1 + 12 + 1 + 6 + 1;

const CATEGORY_BY_PREFIX = new Map<string, PrivacyFilterCategory>(
  (Object.entries(PRIVACY_FILTER_PLACEHOLDER_PREFIX) as [PrivacyFilterCategory, string][]).map(
    ([category, prefix]) => [prefix, category],
  ),
);

/** The category a placeholder belongs to, or undefined for a string that is not one of ours. */
export function privacyFilterPlaceholderCategory(
  placeholder: string,
): PrivacyFilterCategory | undefined {
  const match = /^\[([A-Z]{2,12})_\d{1,6}\]$/.exec(placeholder);
  return match ? CATEGORY_BY_PREFIX.get(match[1]!) : undefined;
}

/** Counts placeholders per category, in the fixed category order. */
export function countPrivacyFilterPlaceholders(
  placeholders: readonly string[],
): { category: PrivacyFilterCategory; count: number }[] {
  const counts = new Map<PrivacyFilterCategory, number>();
  for (const placeholder of new Set(placeholders)) {
    const category = privacyFilterPlaceholderCategory(placeholder);
    if (category) counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  return ([...PRIVACY_FILTER_CATEGORIES, ...PRIVACY_FILTER_NEURAL_CATEGORIES, "term"] as PrivacyFilterCategory[])
    .filter((category) => counts.has(category))
    .map((category) => ({ category, count: counts.get(category)! }));
}

/** Normalizes user terms: trimmed, length-bounded, de-duplicated without case, at most 200. */
export function normalizePrivacyFilterTerms(terms: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of terms ?? []) {
    const term = raw.trim();
    if (
      term.length < PRIVACY_FILTER_TERM_MIN_LENGTH ||
      term.length > PRIVACY_FILTER_TERM_MAX_LENGTH
    ) {
      continue;
    }
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(term);
    if (result.length >= PRIVACY_FILTER_MAX_TERMS) break;
  }
  return result;
}
