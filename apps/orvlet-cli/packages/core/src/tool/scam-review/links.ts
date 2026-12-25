// ============================================================
// scam_review links, hosts and contacts (specs/scam-review.md, parity row 1523).
// Parsing and lookalike detection shared by the indicator rules and the quarantine.
// ============================================================

import type { ScamContact, ScamLinkFlag } from "@orvlet/contracts";

export interface ParsedLink {
  shownText?: string;
  target: string;
  start: number;
  end: number;
}



const SHORTENER_HOSTS = new Set([
  "bit.ly",
  "tinyurl.com",
  "t.co",
  "goo.gl",
  "is.gd",
  "ow.ly",
  "cutt.ly",
  "rb.gy",
  "shorturl.at",
  "tiny.cc",
  "buff.ly",
  "rebrand.ly",
]);

const BRANDS = [
  "paypal",
  "apple",
  "microsoft",
  "google",
  "amazon",
  "netflix",
  "instagram",
  "facebook",
  "whatsapp",
  "coinbase",
  "binance",
  "robinhood",
  "venmo",
  "zelle",
  "chase",
  "citi",
  "wellsfargo",
  "bankofamerica",
  "usps",
  "fedex",
  "ups",
  "dhl",
  "verizon",
  "tmobile",
  "comcast",
  "xfinity",
  "linkedin",
  "costco",
  "walmart",
  "experian",
  "equifax",
  "transunion",
  "dropbox",
  "geico",
  "statefarm",
  "medicare",
  "irs",
];

/** Two-label public suffixes the registrable approximation must not split (amazon.co.uk). */
const TWO_LABEL_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "net.uk",
  "ac.uk",
  "gov.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.jp",
  "com.br",
  "co.in",
  "com.mx",
  "co.nz",
  "com.sg",
  "com.hk",
  "co.za",
  "com.tw",
  "com.ar",
  "co.kr",
]);


export function hostOfUrl(target: string): string {
  try {
    return new URL(target).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function isIpHost(host: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(host) || host.includes(":") || host === "localhost";
}

function isPunycodeHost(host: string): boolean {
  return host.split(".").some((label) => label.startsWith("xn--"));
}

function isShortenerHost(host: string): boolean {
  return SHORTENER_HOSTS.has(host);
}

/** Registrable approximation: the last two labels, or three with a two-label public suffix. */
function registrableLabels(host: string): string[] {
  const labels = host.split(".").filter(Boolean);
  if (labels.length < 2) return labels;
  const suffix = labels.slice(-2).join(".");
  return TWO_LABEL_SUFFIXES.has(suffix) && labels.length >= 3 ? labels.slice(-3) : labels.slice(-2);
}

export function registrableDomain(host: string): string {
  return registrableLabels(host).join(".");
}

/**
 * Character-substitution normalization: digit and letter lookalikes, `rn` for `m`. The ambiguous
 * `1` is tried as both `l` and `i` ("paypa1" imitates "paypal").
 */
function leetVariants(label: string): string[] {
  const base = label
    .toLowerCase()
    .replace(/rn/gu, "m")
    .replace(/0/gu, "o")
    .replace(/3/gu, "e")
    .replace(/4/gu, "a")
    .replace(/5/gu, "s")
    .replace(/7/gu, "t")
    .replace(/@/gu, "a");
  return [...new Set([base.replace(/1/gu, "l"), base.replace(/1/gu, "i")])];
}

/**
 * A host that imitates a brand: the brand in a subdomain of another domain
 * (`paypal.secure-login.net`), a digit or letter substitution (`paypa1.com`, `arnazon.com`),
 * or the brand joined with words (`apple-id-verify.com`). The brand's own domain is not one.
 */
export function lookalikeBrandOf(host: string): string | undefined {
  if (!host) return undefined;
  const labels = host.split(".").filter(Boolean);
  if (labels.length < 2) return undefined;
  const registrable = registrableLabels(host);
  const secondLevel = registrable[registrable.length - 2]!;
  const subLabels = labels.slice(0, labels.length - registrable.length);
  const segments = secondLevel.split("-").filter(Boolean);
  for (const brand of BRANDS) {
    for (const sub of subLabels) {
      if (sub === brand) return brand;
      if (leetVariants(sub).some((variant) => variant === brand)) return brand;
    }
    if (secondLevel === brand) continue;
    // The brand joined with words ("apple-id-verify", "paypa1-secure", "usps-track-parcel").
    if (segments.some((segment) => leetVariants(segment).some((variant) => variant === brand))) return brand;
    // Hyphenated spelling of the brand itself ("wells-fargo").
    if (segments.length > 1 && leetVariants(segments.join("")).some((variant) => variant === brand)) return brand;
    // The whole label with substitutions or a joined suffix ("arnazon", "paypalsecure").
    for (const variant of leetVariants(secondLevel)) {
      if (variant === brand) return brand;
      if (brand.length >= 5 && (variant.startsWith(brand) || variant.endsWith(brand))) return brand;
    }
  }
  return undefined;
}

/** Whether the host plausibly belongs to the named brand: its second-level label is the brand. */
export function hostOwnsBrand(host: string, brandPattern: RegExp): boolean {
  const registrable = registrableLabels(host);
  const secondLevel = registrable[registrable.length - 2] ?? "";
  return secondLevel !== "" && brandPattern.test(secondLevel);
}

const BARE_URL = /\bhttps?:\/\/[^\s<>"'()[\]]+/giu;
const MARKDOWN_LINK = /\[([^\]\n]{0,160})\]\((https?:\/\/[^)\s]{1,2000})\)/giu;

/** Markdown links plus bare URLs, each with offsets; recorded spans are not scanned again. */
export function extractLinks(text: string, recorded: readonly ParsedLink[] = []): ParsedLink[] {
  const links: ParsedLink[] = [...recorded];
  const covered = (start: number, end: number) =>
    links.some((link) => start < link.end && end > link.start);
  for (const match of text.matchAll(MARKDOWN_LINK)) {
    const start = match.index!;
    const end = start + match[0].length;
    if (covered(start, end)) continue;
    links.push({ shownText: match[1], target: match[2]!, start, end });
  }
  for (const match of text.matchAll(BARE_URL)) {
    const start = match.index!;
    let target = match[0];
    let end = start + target.length;
    while (/[.,;:!?]$/u.test(target)) {
      target = target.slice(0, -1);
      end -= 1;
    }
    if (covered(start, end)) continue;
    links.push({ target, start, end });
  }
  links.sort((left, right) => left.start - right.start);
  return links;
}

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/giu;
const PHONE = /\+?\d(?:[\s().-]*\d){6,14}/gu;

function phoneDigits(value: string): string {
  return value.replace(/\D/gu, "");
}

export function extractContacts(text: string): ScamContact[] {
  const contacts: ScamContact[] = [];
  for (const match of text.matchAll(EMAIL)) {
    contacts.push({ kind: "email", value: match[0], start: match.index!, end: match.index! + match[0].length });
  }
  for (const match of text.matchAll(PHONE)) {
    const digits = phoneDigits(match[0]);
    if (digits.length < 7 || digits.length > 15) continue;
    contacts.push({ kind: "phone", value: match[0], start: match.index!, end: match.index! + match[0].length });
  }
  return contacts;
}

// -----------------------------------------------
// Rules
// -----------------------------------------------


export function linkFlags(link: ParsedLink): { flags: ScamLinkFlag[]; lookalikeBrand?: string } {
  const host = hostOfUrl(link.target);
  const flags: ScamLinkFlag[] = [];
  const lookalikeBrand = lookalikeBrandOf(host);
  if (lookalikeBrand) flags.push("lookalike_domain");
  if (isIpHost(host)) flags.push("ip_host");
  if (isPunycodeHost(host)) flags.push("punycode_host");
  if (isShortenerHost(host)) flags.push("shortener");
  const shownHost = link.shownText ? hostOfUrl(link.shownText) || (link.shownText.includes(".") ? link.shownText.toLowerCase().replace(/^www\./u, "") : "") : "";
  if (shownHost && host && registrableDomain(shownHost) !== registrableDomain(host)) flags.push("link_mismatch");
  return { flags, lookalikeBrand };
}


/** The domain of a sender line: an e-mail address, a URL, or the host-like token it carries. */
export function senderDomain(line: string): string {
  const email = /[\w.+-]+@([\w-]+(?:\.[\w-]+)+)/u.exec(line);
  if (email) return email[1]!.toLowerCase();
  const url = hostOfUrl(line.replace(/^.*<(https?:\/\/[^>]+)>.*$/u, "$1"));
  if (url) return url;
  const token = /([a-z0-9-]+(?:\.[a-z0-9-]+)+)/iu.exec(line.replace(/</gu, " ").replace(/>/gu, " "));
  return token ? token[1]!.toLowerCase() : "";
}
