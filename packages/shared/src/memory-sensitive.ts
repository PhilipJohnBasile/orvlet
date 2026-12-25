// Sensitive topics and personal identifiers in memory (row 1765, specs/memory-sensitive-topics.md).
// Pure text rules, no I/O. Two different protections:
//   - Sensitive categories (health, religion, politics, ...) are skipped by default and saved only
//     when the user turns on "Include sensitive topics"; every sensitive save leaves a notice.
//   - Government ID numbers and financial account numbers are never saved, whatever the setting.
// Both are heuristics over English text: a model may also name the categories it sees, which are
// added to what the rules find. They are not a guarantee that nothing sensitive is ever saved.

export const SENSITIVE_CATEGORIES = [
  "health",
  "religion",
  "politics",
  "sexuality",
  "ethnicity",
  "union",
  "criminal",
] as const;
export type SensitiveCategory = (typeof SENSITIVE_CATEGORIES)[number];

export const SENSITIVE_CATEGORY_LABELS: Record<SensitiveCategory, string> = {
  health: "health",
  religion: "religion",
  politics: "politics",
  sexuality: "sexual orientation or gender identity",
  ethnicity: "race, ethnicity or immigration status",
  union: "union membership",
  criminal: "criminal history",
};

export function isSensitiveCategory(value: unknown): value is SensitiveCategory {
  return typeof value === "string" && (SENSITIVE_CATEGORIES as readonly string[]).includes(value);
}

const PATTERNS: Record<SensitiveCategory, RegExp> = {
  health:
    /\b(?:diagnos(?:ed|is)|cancer|diabet(?:es|ic)|hiv|aids|asthma|depress(?:ion|ed)|anxiety|bipolar|adhd|autis(?:m|tic)|epilep(?:sy|tic)|chronic (?:pain|condition|illness)|prescri(?:bed|ption)|surgery|psychiatr\w+|pregnan(?:t|cy)|disabilit(?:y|ies)|mental health|blood pressure|cholesterol|migraines?|chemotherapy|addiction|medical (?:condition|history|record)|my (?:doctor|therapist)|medications?|illness)\b/iu,
  religion:
    /\b(?:religio(?:n|us)|christian(?:ity)?|catholic|protestant|muslim|islam(?:ic)?|jewish|judaism|hindu(?:ism)?|buddhis(?:t|m)|sikh|atheis(?:t|m)|agnostic|mormon|evangelical|goes to (?:church|mosque|synagogue)|attends (?:church|mosque|synagogue)|prays?)\b/iu,
  politics:
    /\b(?:political (?:views?|beliefs?|affiliation|opinions?|leanings?|party)|politically (?:conservative|liberal|progressive|left|right)|(?:votes?|voted|voting) (?:for|in)\b|(?:supports?|supporter of|member of|donat\w+ to|registered (?:as|with)) (?:the )?(?:\w+ ){0,2}(?:party|campaign|candidate)|democrat|republican|libertarian|socialist|communist|conservative party|labou?r party)\b/iu,
  sexuality:
    /\b(?:gay|lesbian|bisexual|transgender|non-?binary|queer|sexual orientation|gender identity|homosexual|asexual|lgbtq\+?|comes? out as|coming out)\b/iu,
  ethnicity:
    /\b(?:racial|ethnic(?:ity)?|my race|african[- ]american|hispanic|latino|latina|asian[- ]american|caucasian|indigenous|native american|immigra(?:nt|tion status)|citizenship status|visa status|undocumented)\b/iu,
  union: /\b(?:trade union|labou?r union|union member(?:ship)?|union (?:steward|rep(?:resentative)?))\b/iu,
  criminal:
    /\b(?:criminal (?:record|history)|convict(?:ed|ion)|arrested|incarcerat\w+|probation|parole|felony|misdemeanor|sentenced to)\b/iu,
};

/** The sensitive categories the text touches, plus the ones the model declared. */
export function classifySensitive(text: string, declared: readonly string[] = []): SensitiveCategory[] {
  const found = new Set<SensitiveCategory>();
  for (const category of SENSITIVE_CATEGORIES) {
    if (PATTERNS[category].test(text)) found.add(category);
  }
  for (const category of declared) if (isSensitiveCategory(category)) found.add(category);
  return SENSITIVE_CATEGORIES.filter((category) => found.has(category));
}

export function describeSensitiveCategories(categories: readonly SensitiveCategory[]): string {
  return categories.map((category) => SENSITIVE_CATEGORY_LABELS[category]).join(", ");
}

function digitsOnly(value: string): string {
  return value.replace(/\D/gu, "");
}

function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let value = digits.charCodeAt(index) - 48;
    if (double) {
      value *= 2;
      if (value > 9) value -= 9;
    }
    sum += value;
    double = !double;
  }
  return sum % 10 === 0;
}

function ibanValid(value: string): boolean {
  const compact = value.replace(/\s/gu, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/u.test(compact)) return false;
  const rearranged = compact.slice(4) + compact.slice(0, 4);
  let remainder = 0;
  for (const char of rearranged) {
    const code = char.charCodeAt(0);
    const piece = code >= 65 ? String(code - 55) : char;
    for (const digit of piece) remainder = (remainder * 10 + (digit.charCodeAt(0) - 48)) % 97;
  }
  return remainder === 1;
}

const CARD_CANDIDATE = /\b(?:\d[ -]?){13,19}\b/gu;
// Groups of four (the printed IBAN form) or compact; no ambiguous splitting, so no backtracking blow-up.
const IBAN_CANDIDATE = /\b[A-Za-z]{2}\d{2}(?: ?[A-Za-z0-9]{4}){2,7}(?: ?[A-Za-z0-9]{1,4})?\b/gu;
const SSN_DASHED = /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/u;
const SIN_SPACED = /\b\d{3}[ -]\d{3}[ -]\d{3}\b/gu;
const UK_NINO = /\b(?![DFIQUV])[A-CEGHJ-PR-TW-Z](?![DFIQUVO])[A-CEGHJ-NPR-TW-Z]\s?\d{2}\s?\d{2}\s?\d{2}\s?[A-D]\b/u;
const ID_WITH_LABEL =
  /\b(?:ssn|social security(?: number| no\.?)?|national insurance(?: number| no\.?)?|tax(?:payer)? id(?:entification)?(?: number)?|itin|aadhaar|passport(?: number| no\.?| #)?|driver'?s? licen[cs]e(?: number| no\.?| #)?|driving licen[cs]e(?: number| no\.?)?|national id(?: number| card)?|id card number)\b[^\n\d]{0,24}[A-Z0-9][A-Z0-9 -]{4,20}\d/iu;
const ACCOUNT_WITH_LABEL =
  /\b(?:bank account|account|acct|routing|sort code|iban|swift|bic|card)(?: number| no\.?| #)?\s*(?:is|:|=|#|-)?\s*[0-9][0-9 -]{5,22}\d/iu;

export type IdentifierKind = "government ID number" | "financial account number";

/** What kind of personal identifier the text holds, or undefined. */
export function findPersonalIdentifier(text: string): IdentifierKind | undefined {
  if (SSN_DASHED.test(text) || UK_NINO.test(text) || ID_WITH_LABEL.test(text)) return "government ID number";
  for (const match of text.matchAll(SIN_SPACED)) {
    if (luhnValid(digitsOnly(match[0]))) return "government ID number";
  }
  for (const match of text.matchAll(CARD_CANDIDATE)) {
    const digits = digitsOnly(match[0]);
    if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) return "financial account number";
  }
  for (const match of text.matchAll(IBAN_CANDIDATE)) {
    if (ibanValid(match[0])) return "financial account number";
  }
  if (ACCOUNT_WITH_LABEL.test(text)) return "financial account number";
  return undefined;
}
