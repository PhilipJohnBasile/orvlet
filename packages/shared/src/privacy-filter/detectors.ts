// Deterministic detectors of the privacy filter (specs/privacy-filter.md, "Detection"). Tuned for
// precision on code-heavy text: a false positive changes the code the model sees.
import {
  PRIVACY_FILTER_CATEGORIES,
  PRIVACY_FILTER_PLACEHOLDER_PATTERN,
  normalizePrivacyFilterTerms,
  type PrivacyFilterBuiltinCategory,
  type PrivacyFilterCategory,
} from "./categories.js";
import { findSecretSpans } from "./secret-patterns.js";
import { findRegionalIdentifiers } from "./regional-detectors.js";

export interface PrivacyFilterDetection {
  start: number;
  end: number;
  category: PrivacyFilterCategory;
  value: string;
}

export interface PrivacyFilterDetectorOptions {
  /** Built-in categories to detect; absent means all. */
  categories?: readonly PrivacyFilterBuiltinCategory[];
  terms?: readonly string[];
  /**
   * Spans of the neural lane for this exact text (specs/privacy-filter.md, "Neural detection").
   * Deterministic detections win where they overlap.
   */
  neural?: readonly PrivacyFilterDetection[];
}

// ── email ──
const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)*\.([A-Za-z]{2,24})(?![A-Za-z0-9-])/g;
// Top-level domains that are far more often file extensions (`icon@2x.png`, `module@v1.js`).
const FILE_EXTENSION_TLDS = new Set([
  "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "rb", "go", "rs", "java", "kt", "swift", "c", "h",
  "cpp", "png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "css", "scss", "less", "html", "htm",
  "json", "yaml", "yml", "toml", "txt", "lock", "zsh", "map", "wasm", "pdf", "zip", "gz", "tar",
  "mp3", "mp4", "mov", "wav", "csv", "xml", "log", "sql", "db", "sqlite", "vue", "svelte",
]);

function findEmails(text: string, out: PrivacyFilterDetection[]): void {
  for (const match of text.matchAll(EMAIL)) {
    const value = match[0];
    const tld = match[1]!.toLowerCase();
    if (FILE_EXTENSION_TLDS.has(tld)) continue;
    const end = match.index! + value.length;
    // `git@github.com:org/repo.git` is an SSH remote, not an address.
    if (text[end] === ":" && /[\w~/]/.test(text[end + 1] ?? "")) continue;
    out.push({ start: match.index!, end, category: "email", value });
  }
}

// ── phone ──
const NANP = /(?<![\w.+-])(?:\+?1[ .-]?)?(?:\(([2-9]\d{2})\)[ ]?|([2-9]\d{2})([.-]))([2-9]\d{2})([.-])(\d{4})(?![\w-]|\.\d)/g;
const INTERNATIONAL = /(?<![\w+])\+\d{1,3}(?:[ .-]?\(?\d{1,4}\)?){2,6}(?![\w-]|\.\d)/g;

function findPhones(text: string, out: PrivacyFilterDetection[]): void {
  for (const match of text.matchAll(NANP)) {
    // One separator style per number: 555-123-4567 or 555.123.4567, not 555-123.4567.
    const firstSeparator = match[3] ?? (match[1] ? match[5] : undefined);
    if (firstSeparator !== undefined && match[5] !== firstSeparator) continue;
    out.push({ start: match.index!, end: match.index! + match[0].length, category: "phone", value: match[0] });
  }
  for (const match of text.matchAll(INTERNATIONAL)) {
    const digits = match[0].replace(/\D/g, "");
    if (digits.length < 8 || digits.length > 15) continue;
    out.push({ start: match.index!, end: match.index! + match[0].length, category: "phone", value: match[0] });
  }
}

// ── credit cards ──
const CARD_CANDIDATE = /(?<![\w.-])\d(?:[ -]?\d){12,18}(?![\w]|[.-]\d)/g;

function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = digits.charCodeAt(index) - 48;
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

function knownIssuer(digits: string): boolean {
  const two = Number(digits.slice(0, 2));
  const three = Number(digits.slice(0, 3));
  const four = Number(digits.slice(0, 4));
  const six = Number(digits.slice(0, 6));
  const length = digits.length;
  if (digits[0] === "4") return length === 13 || length === 16 || length === 19; // Visa
  if ((two >= 51 && two <= 55) || (four >= 2221 && four <= 2720)) return length === 16; // Mastercard
  if (two === 34 || two === 37) return length === 15; // American Express
  if (four === 6011 || two === 65 || (three >= 644 && three <= 649) || (six >= 622126 && six <= 622925)) {
    return length >= 16 && length <= 19; // Discover
  }
  if (four >= 3528 && four <= 3589) return length >= 16 && length <= 19; // JCB
  if (two === 36 || two === 38 || (three >= 300 && three <= 305)) return length >= 14 && length <= 19; // Diners Club
  if (two === 62) return length >= 16 && length <= 19; // UnionPay
  return false;
}

function findCards(text: string, out: PrivacyFilterDetection[]): void {
  for (const match of text.matchAll(CARD_CANDIDATE)) {
    const raw = match[0];
    const separators = raw.replace(/\d/g, "");
    // One separator kind, used between groups (not after every digit).
    if (separators.length > 0) {
      if (new Set(separators).size !== 1) continue;
      const groups = raw.split(separators[0]!);
      if (groups.length < 3 || groups.some((group) => group.length < 3 || group.length > 6)) continue;
    }
    const digits = raw.replace(/\D/g, "");
    if (!knownIssuer(digits) || !luhnValid(digits)) continue;
    out.push({ start: match.index!, end: match.index! + raw.length, category: "card", value: raw });
  }
}

// ── IBAN ──
const IBAN_LENGTHS: Readonly<Record<string, number>> = {
  AD: 24, AE: 23, AL: 28, AT: 20, AZ: 28, BA: 20, BE: 16, BG: 22, BH: 22, BR: 29, BY: 28, CH: 21,
  CR: 22, CY: 28, CZ: 24, DE: 22, DK: 18, DO: 28, EE: 20, EG: 29, ES: 24, FI: 18, FO: 18, FR: 27,
  GB: 22, GE: 22, GI: 23, GL: 18, GR: 27, GT: 28, HR: 21, HU: 28, IE: 22, IL: 23, IQ: 23, IS: 26,
  IT: 27, JO: 30, KW: 30, KZ: 20, LB: 28, LC: 32, LI: 21, LT: 20, LU: 20, LV: 21, MC: 27, MD: 24,
  ME: 22, MK: 19, MR: 27, MT: 31, MU: 30, NL: 18, NO: 15, PK: 24, PL: 28, PS: 29, PT: 25, QA: 29,
  RO: 24, RS: 22, SA: 24, SC: 31, SE: 24, SI: 19, SK: 24, SM: 27, ST: 25, SV: 28, TL: 23, TN: 24,
  TR: 26, UA: 29, VA: 22, VG: 24, XK: 20,
};
const IBAN_CANDIDATE = /(?<![A-Za-z0-9])[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?(?![A-Za-z0-9])/g;

function ibanValid(compact: string): boolean {
  if (IBAN_LENGTHS[compact.slice(0, 2)] !== compact.length) return false;
  const rearranged = compact.slice(4) + compact.slice(0, 4);
  let remainder = 0;
  for (const character of rearranged) {
    const code = character.charCodeAt(0);
    const value = code >= 65 ? String(code - 55) : character;
    for (const digit of value) remainder = (remainder * 10 + (digit.charCodeAt(0) - 48)) % 97;
  }
  return remainder === 1;
}

function findIbans(text: string, out: PrivacyFilterDetection[]): void {
  for (const match of text.matchAll(IBAN_CANDIDATE)) {
    const raw = match[0].trimEnd();
    if (!ibanValid(raw.replace(/ /g, ""))) continue;
    out.push({ start: match.index!, end: match.index! + raw.length, category: "iban", value: raw });
  }
}

// ── US SSN ──
const SSN = /(?<![\w-])(\d{3})-(\d{2})-(\d{4})(?![\w-])/g;

function findSsns(text: string, out: PrivacyFilterDetection[]): void {
  for (const match of text.matchAll(SSN)) {
    const area = Number(match[1]);
    if (area === 0 || area === 666 || area >= 900 || match[2] === "00" || match[3] === "0000") continue;
    out.push({ start: match.index!, end: match.index! + match[0].length, category: "ssn", value: match[0] });
  }
}

// ── IP addresses ──
const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const IPV4 = new RegExp(`(?<![\\w.])(?:${OCTET}\\.){3}${OCTET}(?![\\w]|\\.\\d)`, "g");
const IGNORED_IPV4 = new Set(["0.0.0.0", "127.0.0.1", "255.255.255.255"]);
const DOCUMENTATION_IPV4 = /^(?:192\.0\.2|198\.51\.100|203\.0\.113)\./;
// A version string, not an address: `v1.2.3.4`, `version 1.0.0.0`, `==1.2.3.4`, `@1.2.3.4`.
const VERSION_CONTEXT = /(?:version|ver|v|==|>=|<=|~=|\^|~|@|section|sec\.|§|clause|rule)\s*["']?$/i;
const IPV6 = /(?<![\w:.])(?=[0-9A-Fa-f:]*:[0-9A-Fa-f]*:)[0-9A-Fa-f:]{3,39}(?![\w:.])/g;

function isIpv6(candidate: string): boolean {
  if (/^:[^:]|[^:]:$|:::/.test(candidate)) return false;
  const halves = candidate.split("::");
  if (halves.length > 2) return false;
  const groups = candidate.split(":").filter((group) => group.length > 0);
  if (groups.length < 3) return false;
  if (!groups.every((group) => /^[0-9a-fA-F]{1,4}$/.test(group))) return false;
  if (halves.length === 1) return groups.length === 8;
  return groups.length <= 7;
}

function findIps(text: string, out: PrivacyFilterDetection[]): void {
  for (const match of text.matchAll(IPV4)) {
    const value = match[0];
    if (IGNORED_IPV4.has(value) || DOCUMENTATION_IPV4.test(value)) continue;
    // A network base (`10.0.0.0`), multicast and reserved addresses (224 and up) name no host.
    const octets = value.split(".").map(Number);
    if (octets[3] === 0 || octets[0]! >= 224) continue;
    // A CIDR range (`10.0.0.0/8`) names a network, not a host.
    if (/^\/\d{1,2}(?!\d)/.test(text.slice(match.index! + value.length))) continue;
    const before = text.slice(Math.max(0, match.index! - 12), match.index!);
    if (VERSION_CONTEXT.test(before)) continue;
    out.push({ start: match.index!, end: match.index! + value.length, category: "ip", value });
  }
  for (const match of text.matchAll(IPV6)) {
    const value = match[0];
    if (!isIpv6(value)) continue;
    out.push({ start: match.index!, end: match.index! + value.length, category: "ip", value });
  }
}

// ── user terms ──
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const termPatternCache = new Map<string, RegExp | null>();

function termPattern(terms: readonly string[]): RegExp | null {
  const key = terms.join("\u0000");
  const cached = termPatternCache.get(key);
  if (cached !== undefined) return cached;
  const normalized = normalizePrivacyFilterTerms(terms).sort((a, b) => b.length - a.length);
  const pattern =
    normalized.length === 0
      ? null
      : new RegExp(
          `(?<![\\p{L}\\p{N}_])(?:${normalized.map(escapeRegExp).join("|")})(?![\\p{L}\\p{N}_])`,
          "giu",
        );
  if (termPatternCache.size > 64) termPatternCache.clear();
  termPatternCache.set(key, pattern);
  return pattern;
}

function findTerms(text: string, terms: readonly string[], out: PrivacyFilterDetection[]): void {
  const pattern = termPattern(terms);
  if (!pattern) return;
  for (const match of text.matchAll(pattern)) {
    out.push({ start: match.index!, end: match.index! + match[0].length, category: "term", value: match[0] });
  }
}

const DETECTORS: Readonly<Record<PrivacyFilterBuiltinCategory, (text: string, out: PrivacyFilterDetection[]) => void>> = {
  secret: (text, out) => {
    for (const span of findSecretSpans(text)) {
      out.push({ ...span, category: "secret", value: text.slice(span.start, span.end) });
    }
  },
  email: findEmails,
  phone: findPhones,
  card: findCards,
  iban: findIbans,
  ssn: findSsns,
  ip: findIps,
  uk_nino: (text, out) => findRegionalIdentifiers("uk_nino", text, out),
  uk_nhs: (text, out) => findRegionalIdentifiers("uk_nhs", text, out),
  ca_sin: (text, out) => findRegionalIdentifiers("ca_sin", text, out),
  au_tfn: (text, out) => findRegionalIdentifiers("au_tfn", text, out),
  in_aadhaar: (text, out) => findRegionalIdentifiers("in_aadhaar", text, out),
  in_pan: (text, out) => findRegionalIdentifiers("in_pan", text, out),
  br_cpf: (text, out) => findRegionalIdentifiers("br_cpf", text, out),
  jp_mynumber: (text, out) => findRegionalIdentifiers("jp_mynumber", text, out),
};

// Cheap prefilters: skip a detector when its text cannot contain a match.
const PREFILTER: Readonly<Record<PrivacyFilterBuiltinCategory, (text: string) => boolean>> = {
  secret: () => true,
  email: (text) => text.includes("@"),
  phone: (text) => /\d{3}/.test(text),
  card: (text) => /\d{4}/.test(text),
  iban: (text) => /[A-Z]{2}\d{2}/.test(text),
  ssn: (text) => /\d{3}-\d{2}-\d{4}/.test(text),
  ip: (text) => text.includes(".") || text.includes(":"),
  uk_nino: (text) => /[A-Z]{2}/.test(text),
  uk_nhs: (text) => /\d{3}[ -]\d{3}[ -]\d{4}|\d{10}/.test(text),
  ca_sin: (text) => /\d{3}[ -]\d{3}[ -]\d{3}|\b\d{9}\b/.test(text),
  au_tfn: (text) => /\d{3}[ -]\d{3}[ -]\d{2,3}|\b\d{8,9}\b/.test(text),
  in_aadhaar: (text) => /\d{4}[ -]?\d{4}[ -]?\d{4}|\b\d{12}\b/.test(text),
  in_pan: (text) => /[A-Z]{5}\d{4}[A-Z]/.test(text),
  br_cpf: (text) => /\d{3}\.\d{3}\.\d{3}-\d{2}|\b\d{11}\b/.test(text),
  jp_mynumber: (text) => /\d{4}[ -]\d{4}[ -]\d{4}|\b\d{12}\b/.test(text),
};

/**
 * All detections in `text`, sorted and without overlaps (the earlier, longer span wins).
 * Existing placeholders are never detected again.
 */
export function detectPrivacyFilterSpans(
  text: string,
  options: PrivacyFilterDetectorOptions = {},
): PrivacyFilterDetection[] {
  if (text.length === 0) return [];
  const found: PrivacyFilterDetection[] = [];
  const categories = options.categories ?? PRIVACY_FILTER_CATEGORIES;
  for (const category of categories) {
    if (PREFILTER[category](text)) DETECTORS[category](text, found);
  }
  if (options.terms && options.terms.length > 0) findTerms(text, options.terms, found);
  if (found.length === 0 && !options.neural?.length) return found;
  const placeholders = [...text.matchAll(PRIVACY_FILTER_PLACEHOLDER_PATTERN)].map((match) => ({
    start: match.index!,
    end: match.index! + match[0].length,
  }));
  found.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));
  const result: PrivacyFilterDetection[] = [];
  let cursor = 0;
  for (const detection of found) {
    if (detection.end <= detection.start || detection.start < cursor) continue;
    if (placeholders.some((span) => detection.start < span.end && span.start < detection.end)) continue;
    result.push(detection);
    cursor = detection.end;
  }
  if (!options.neural?.length) return result;
  // Neural spans fill only what no deterministic rule or existing placeholder covers.
  const neural = [...options.neural]
    .filter((detection) => detection.start >= 0 && detection.end <= text.length && text.slice(detection.start, detection.end) === detection.value)
    .sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));
  const taken = [...result, ...placeholders];
  let neuralCursor = 0;
  for (const detection of neural) {
    if (detection.end <= detection.start || detection.start < neuralCursor) continue;
    if (taken.some((span) => detection.start < span.end && span.start < detection.end)) continue;
    result.push(detection);
    neuralCursor = detection.end;
  }
  return result.sort((a, b) => a.start - b.start);
}
