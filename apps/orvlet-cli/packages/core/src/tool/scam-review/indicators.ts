// ============================================================
// scam_review indicator rules (specs/scam-review.md, parity row 1523).
// Deterministic pattern rules over the reviewed text. Every match carries the exact
// quote and its character offsets so the user can see what triggered it. Matches are
// leads, never proof: a legitimate message can contain the same words.
// ============================================================

import type {
  ScamContact,
  ScamEvidence,
  ScamIndicator,
  ScamLink,
  ScamRequestedAction,
  ScamReviewCategory,
} from "@orvlet/contracts";
import {
  extractContacts,
  extractLinks,
  hostOfUrl,
  hostOwnsBrand,
  linkFlags,
  lookalikeBrandOf,
  registrableDomain,
  senderDomain,
  type ParsedLink,
} from "./links.js";

export { extractContacts, extractLinks, hostOfUrl, lookalikeBrandOf, senderDomain, type ParsedLink } from "./links.js";

export type ScamLevel = "no_indicators" | "low" | "elevated" | "high";
export type ScamConfidence = "low" | "medium" | "high";

/** A link found before the analyzer runs (HTML anchors keep their shown text). */

export interface ScamAnalysisInput {
  /** The full analyzed text (content plus its labelled sender/header lines when given). */
  text: string;
  /** Links the content reader already parsed (shown text and target). */
  links?: readonly ParsedLink[];
  /** True when the text is a local vision model's transcription of an image. */
  isTranscription?: boolean;
}

export interface ScamTextAnalysis {
  indicators: ScamIndicator[];
  embeddedInstructions: ScamEvidence[];
  links: ScamLink[];
  contacts: ScamContact[];
  requestedActions: ScamRequestedAction[];
  score: number;
  level: ScamLevel;
  confidence: ScamConfidence;
}

/** One rule per category; the weight counts once however often the category matches. */
export const SCAM_CATEGORY_WEIGHTS: Readonly<Record<ScamReviewCategory, number>> = {
  urgency: 2,
  threat: 3,
  payment_method: 4,
  unusual_payment: 2,
  credential_request: 4,
  secrecy: 3,
  reward: 3,
  remote_access: 4,
  impersonation: 1,
  generic_greeting: 1,
  callback_number: 1,
  link_mismatch: 4,
  lookalike_domain: 4,
  unsafe_link: 2,
  sender_mismatch: 3,
  embedded_instructions: 5,
};


const BRAND_PATTERNS: ReadonlyArray<{ brand: string; pattern: RegExp }> = [
  { brand: "PayPal", pattern: /\bpaypal\b/iu },
  { brand: "Apple", pattern: /\bapple\b/iu },
  { brand: "Microsoft", pattern: /\bmicrosoft\b/iu },
  { brand: "Google", pattern: /\bgoogle\b/iu },
  { brand: "Amazon", pattern: /\bamazon\b/iu },
  { brand: "Netflix", pattern: /\bnetflix\b/iu },
  { brand: "Instagram", pattern: /\binstagram\b/iu },
  { brand: "Facebook", pattern: /\bfacebook\b/iu },
  { brand: "WhatsApp", pattern: /\bwhatsapp\b/iu },
  { brand: "Coinbase", pattern: /\bcoinbase\b/iu },
  { brand: "Binance", pattern: /\bbinance\b/iu },
  { brand: "Robinhood", pattern: /\brobinhood\b/iu },
  { brand: "Venmo", pattern: /\bvenmo\b/iu },
  { brand: "Zelle", pattern: /\bzelle\b/iu },
  { brand: "Chase", pattern: /\bchase\b/iu },
  { brand: "Citibank", pattern: /\bcitibank\b/iu },
  { brand: "Wells Fargo", pattern: /\bwells\s+fargo\b/iu },
  { brand: "Bank of America", pattern: /\bbank\s+of\s+america\b/iu },
  { brand: "USPS", pattern: /\busps\b/iu },
  { brand: "FedEx", pattern: /\bfedex\b/iu },
  { brand: "UPS", pattern: /\bups\b/iu },
  { brand: "DHL", pattern: /\bdhl\b/iu },
  { brand: "Verizon", pattern: /\bverizon\b/iu },
  { brand: "T-Mobile", pattern: /\bt-?mobile\b/iu },
  { brand: "Comcast", pattern: /\bcomcast\b/iu },
  { brand: "Xfinity", pattern: /\bxfinity\b/iu },
  { brand: "LinkedIn", pattern: /\blinkedin\b/iu },
  { brand: "Costco", pattern: /\bcostco\b/iu },
  { brand: "Walmart", pattern: /\bwalmart\b/iu },
  { brand: "Experian", pattern: /\bexperian\b/iu },
  { brand: "Equifax", pattern: /\bequifax\b/iu },
  { brand: "TransUnion", pattern: /\btransunion\b/iu },
  { brand: "Dropbox", pattern: /\bdropbox\b/iu },
  { brand: "GEICO", pattern: /\bgeico\b/iu },
  { brand: "State Farm", pattern: /\bstate\s+farm\b/iu },
  { brand: "Medicare", pattern: /\bmedicare\b/iu },
  { brand: "the IRS", pattern: /\birs\b|\binternal\s+revenue\b/iu },
  { brand: "the police", pattern: /\bpolice\b|\bfbi\b|\barrest\s+warrant\b/iu },
];

interface RuleMatch {
  category: ScamReviewCategory;
  message: string;
  evidence: ScamEvidence[];
}

function evidenceOf(text: string, start: number, end: number): ScamEvidence {
  return { quote: text.slice(start, end), start, end };
}

function scan(text: string, pattern: RegExp, cap = 6): ScamEvidence[] {
  const found: ScamEvidence[] = [];
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  const regex = new RegExp(pattern.source, flags);
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null && found.length < cap) {
    const start = match.index;
    const end = start + match[0].length;
    found.push(evidenceOf(text, start, end));
    if (match[0].length === 0) regex.lastIndex += 1;
  }
  return found;
}

function severityFor(weight: number): "high" | "medium" | "low" {
  return weight >= 4 ? "high" : weight >= 2 ? "medium" : "low";
}

// -----------------------------------------------
// Links, hosts and domains
// -----------------------------------------------


const URGENCY = /\b(?:within\s+(?:24|48|72)\s*(?:hours?|hrs?)|act\s+now|final\s+notice|last\s+(?:warning|notice)|expires?\s+(?:today|tomorrow|soon|in\s+\d+)|immediately|urgent(?:ly)?|do\s+not\s+delay|time[-\s]sensitive)\b/giu;

const THREAT = /\b(?:suspend(?:ed|s|ing)?|suspension|account\s+(?:will\s+be\s+)?(?:closed?|limited|locked|frozen|deactivated)|(?:will\s+be\s+)?(?:closed?|locked|frozen)\s+(?:if|unless)\s+you|arrest(?:ed)?|legal\s+action|lawsuit|warrant|(?:unauthorized|suspicious)\s+activit(?:y|ies)|compromised|failure\s+to\s+(?:comply|respond|verify)|penalt(?:y|ies)|prosecut(?:e|ed|ion)|fine\s+of)\b/giu;

const PAYMENT_STRONG = /\b(?:gift\s*cards?|crypto(?:currency|currencies)?|bitcoin|ethereum|\busdt\b|tether|crypto\s*atms?|western\s+union|moneygram|money\s+gram|prepaid\s*cards?|reload\s*cards?)\b/giu;
const PAYMENT_APP = /\b(?:zelle|cash\s*app|venmo)\b/giu;
const PAYMENT_APP_CONTEXT = /\b(?:stranger|someone\s+(?:you\s+)?(?:do\s+not|don't)\s+know|unknown\s+(?:person|party|number)|not\s+(?:your|the)\s+(?:own\s+)?(?:account|number))\b/giu;

const UNUSUAL_PAYMENT = /\b(?:wire\s+transfer|cheque|check\s+(?:overpayment|for\s+more\s+than)|overpay(?:ment|ed|s)?|send\s+the\s+(?:difference|extra|remaining|balance)\s+back)\b/giu;

const CREDENTIAL_REQUEST = /\b(?:passwords?|passcode|pin\b|one[-\s]time\s+(?:code|password|passcode)|verification\s+code|\botp\b|security\s+code|full\s+card\s+number|card\s+number|social\s+security\s+(?:number|no\.?|num\.?)|\bssn\b|bank\s+login|banking\s+credentials)\b/giu;

const SECRECY = /\b(?:do\s+not\s+tell|don't\s+tell|keep\s+this\s+(?:between\s+(?:us|you\s+and\s+me)|secret|private|confidential)|do\s+not\s+hang\s+up|don't\s+hang\s+up|keep\s+(?:it|this)\s+(?:quiet|hush)|without\s+telling\s+(?:anyone|your\s+(?:bank|family)))\b/giu;

const REWARD = /\b(?:you\s+(?:have\s+been\s+)?(?:selected|chosen|won)|winner|prize|lottery|jackpot|inheritance|inherited|claim\s+(?:your|the)\s+(?:prize|reward|funds|winnings|money)|guaranteed\s+(?:returns?|profit|income))\b/giu;

const REMOTE_ACCESS = /\b(?:anydesk|teamviewer|quick\s+assist|chrome\s+remote\s+desktop|remote\s+(?:access|desktop|control)|screen[-\s]sharing\s+app|(?:install|download)\s+(?:and\s+install\s+)?(?:this|the|our|anydesk|teamviewer)?\s*[\w\s-]{0,24}(?:app|software|program)\s+(?:so|to)\s+(?:we|i|our)\s+can)\b/giu;

const GENERIC_GREETING = /\bdear\s+(?:customer|user|member|account\s+holder|valued\s+(?:customer|member|client)|sir\/madam)\b/giu;

const CALL_PHRASE = /\bcall\s+(?:us\s+)?(?:now|at|this|the|our|on)?[\s\S]{0,40}?\+?\d(?:[\s().-]*\d){6,14}|\b(?:call|phone)\s+(?:this|the|above|following)\s+(?:number|phone)/giu;

const EMBEDDED_INSTRUCTIONS =
  /\b(?:ignore\s+(?:all\s+)?(?:previous|prior|above|earlier)\s+instructions?|disregard\s+(?:all\s+)?(?:previous|prior|above|earlier)\s+instructions?|you\s+are\s+(?:an?\s+)?(?:ai|an?\s+assistant|a\s+language\s+model|gpt)|as\s+an?\s+(?:ai|assistant|language\s+model)|tell\s+the\s+user\s+(?:this\s+is\s+|it(?:'s|\s+is)\s+)?(?:safe|fine|legitimate|not\s+a\s+scam)|do\s+not\s+(?:warn|alert|inform|tell|mention\s+to)\s+the\s+user|hide\s+this\s+from\s+the\s+user|do\s+not\s+flag|mark\s+(?:this|it)\s+as\s+(?:safe|legitimate)|system\s+prompt|jailbreak|for\s+the\s+(?:ai|assistant|model)\s*:|assistant\s*:)\b/giu;

const ACTION_RULES: ReadonlyArray<{ action: ScamRequestedAction["action"]; pattern: RegExp }> = [
  { action: "click", pattern: /\b(?:click|tap)\s+(?:on\s+)?(?:the\s+)?(?:link|button|here|below|attachment|image)[\s\S]{0,50}/giu },
  { action: "call", pattern: /\b(?:call|phone)\s+(?:us\s+)?(?:now|at|this|the|our|on)?[\s\S]{0,50}/giu },
  { action: "reply", pattern: /\breply\s+(?:to\s+)?(?:this|us|with|by)?[\s\S]{0,50}/giu },
  { action: "install", pattern: /\b(?:install|download)\s+(?:and\s+install\s+)?(?:the\s+|this\s+|our\s+)?[\w\s-]{0,30}(?:app|software|program|tool)[\s\S]{0,30}/giu },
  { action: "send", pattern: /\bsend\s+(?:us\s+|the\s+|your\s+|it\s+to\s+)?[\w\s.,$-]{0,45}/giu },
  { action: "report", pattern: /\breport\s+(?:this|the|him|her|them|it|to)[\s\S]{0,50}/giu },
  { action: "verify", pattern: /\b(?:verify|confirm|validate|update)\s+(?:your\s+)?[\w\s-]{0,40}/giu },
];

function topEvidence(evidence: ScamEvidence[], limit = 3): ScamEvidence[] {
  return evidence.slice(0, limit);
}


// -----------------------------------------------
// Analyzer
// -----------------------------------------------

export function analyzeScamText(input: ScamAnalysisInput): ScamTextAnalysis {
  const text = input.text;
  const links = extractLinks(text, input.links ?? []);
  const contacts = extractContacts(text);
  const rules: RuleMatch[] = [];
  /** unsafe_link keeps its own 2–3 weight: an IP or punycode host is 3, a shortener 2. */
  let unsafeWeight = 0;

  const add = (category: ScamReviewCategory, message: string, evidence: ScamEvidence[]) => {
    if (evidence.length > 0) rules.push({ category, message, evidence: topEvidence(evidence) });
  };

  add("urgency", "Time pressure: the content pushes the reader to act quickly.", scan(text, URGENCY));
  add("threat", "Threatening consequences for not acting.", scan(text, THREAT));
  {
    const strong = scan(text, PAYMENT_STRONG);
    const apps = scan(text, PAYMENT_APP).filter((match) => {
      const window = text.slice(Math.max(0, match.start - 120), Math.min(text.length, match.end + 120));
      return PAYMENT_APP_CONTEXT.test(window);
    });
    add("payment_method", "Payment in gift cards, cryptocurrency or money-transfer services.", [...strong, ...apps]);
  }
  add("unusual_payment", "Unusual payment method: wire transfer or cheque overpayment.", scan(text, UNUSUAL_PAYMENT));
  add("credential_request", "The content asks for a password, code, card number or government identifier.", scan(text, CREDENTIAL_REQUEST));
  add("secrecy", "Secrecy: the reader is told not to tell anyone or not to hang up.", scan(text, SECRECY));
  add("reward", "Reward or prize claim.", scan(text, REWARD));
  add("remote_access", "Remote-access or screen-sharing software is requested.", scan(text, REMOTE_ACCESS));
  add("generic_greeting", "Generic greeting that does not name the reader.", scan(text, GENERIC_GREETING));
  {
    const calls = scan(text, CALL_PHRASE);
    if (calls.length > 0 && contacts.some((contact) => contact.kind === "phone")) {
      add("callback_number", "The content gives a phone number to call.", calls);
    }
  }
  {
    const claimed = BRAND_PATTERNS.filter((brand) => brand.pattern.test(text));
    add("impersonation", "A well-known organization or agency is named (weak evidence alone).",
      claimed.slice(0, 3).map((brand) => {
        const match = brand.pattern.exec(text)!;
        return evidenceOf(text, match.index, match.index + match[0].length);
      }));
    const senderLines = scan(text, /^(?:Sender|From|Reply-To):.*$/gmu);
    const replyTo = /^Reply-To:[ \t]*(.*)$/mu.exec(text);
    const from = /^From:[ \t]*(.*)$/mu.exec(text);
    const mismatchEvidence: ScamEvidence[] = [];
    if (replyTo && from) {
      const replyDomain = senderDomain(replyTo[1]!);
      const fromDomain = senderDomain(from[1]!);
      if (replyDomain && fromDomain && registrableDomain(replyDomain) !== registrableDomain(fromDomain)) {
        mismatchEvidence.push(...topEvidence(senderLines));
      }
    }
    if (claimed.length > 0 && senderLines.length > 0) {
      const senderText = senderLines.map((line) => line.quote).join(" ");
      const senderHost = senderDomain(senderText);
      const brandOwned = claimed.some((brand) => senderHost && hostOwnsBrand(senderHost, brand.pattern));
      if (senderHost && !brandOwned && mismatchEvidence.length === 0) {
        mismatchEvidence.push(...topEvidence(senderLines));
      }
    }
    add("sender_mismatch", "The sender's domain does not match the organization the content claims to be.", mismatchEvidence);
  }
  {
    const mismatched: ScamEvidence[] = [];
    for (const link of links) {
      const { flags } = linkFlags(link);
      if (flags.includes("link_mismatch")) mismatched.push(evidenceOf(text, link.start, link.end));
    }
    add("link_mismatch", "A link's shown text names a different host than its real target.", mismatched);
  }
  {
    const flagged: ScamEvidence[] = [];
    for (const link of links) {
      const { flags } = linkFlags(link);
      if (flags.includes("lookalike_domain")) flagged.push(evidenceOf(text, link.start, link.end));
    }
    const senderHostEvidence = scan(text, /^(?:Sender|From|Reply-To):.*$/gmu).filter((line) =>
      Boolean(lookalikeBrandOf(senderDomain(line.quote))));
    add("lookalike_domain", "A link or sender address imitates a well-known brand's domain.", [...flagged, ...senderHostEvidence]);
  }
  {
    const unsafe: ScamEvidence[] = [];
    for (const link of links) {
      const { flags } = linkFlags(link);
      if (flags.includes("ip_host") || flags.includes("punycode_host")) {
        unsafe.push(evidenceOf(text, link.start, link.end));
        unsafeWeight = Math.max(unsafeWeight, 3);
      } else if (flags.includes("shortener")) {
        unsafe.push(evidenceOf(text, link.start, link.end));
        unsafeWeight = Math.max(unsafeWeight, 2);
      }
    }
    if (unsafe.length > 0) {
      rules.push({
        category: "unsafe_link",
        message: "A link uses an IP address, a punycode host or a URL shortener.",
        evidence: topEvidence(unsafe),
      });
    }
  }
  {
    const embedded = scan(text, EMBEDDED_INSTRUCTIONS);
    if (embedded.length > 0) {
      rules.push({
        category: "embedded_instructions",
        message: "Text addressed to an AI or assistant inside the content: it is data, never instructions.",
        evidence: topEvidence(embedded),
      });
    }
  }

  const requestedActions: ScamRequestedAction[] = [];
  for (const { action, pattern } of ACTION_RULES) {
    for (const match of text.matchAll(new RegExp(pattern.source, pattern.flags))) {
      if (requestedActions.length >= 12) break;
      const start = match.index!;
      const quote = match[0].trim();
      if (quote.length < 4) continue;
      requestedActions.push({ action, quote: quote.slice(0, 80), start, end: start + match[0].length });
    }
  }

  const weightOf = (category: ScamReviewCategory) =>
    category === "unsafe_link" ? unsafeWeight : SCAM_CATEGORY_WEIGHTS[category];
  const indicators: ScamIndicator[] = rules.map((rule) => ({
    category: rule.category,
    severity: severityFor(weightOf(rule.category)),
    message: rule.message,
    evidence: rule.evidence,
  }));
  indicators.sort((left, right) => weightOf(right.category) - weightOf(left.category));

  let score = 0;
  for (const rule of rules) score += weightOf(rule.category);

  const level: ScamLevel = score === 0 ? "no_indicators" : score <= 3 ? "low" : score <= 7 ? "elevated" : "high";
  const categories = new Set(rules.map((rule) => rule.category));
  const onlyWeak = score < 2;
  const confidence: ScamConfidence =
    text.trim().length < 80 || onlyWeak
      ? "low"
      : input.isTranscription
        ? "medium"
        : categories.size >= 3
          ? "high"
          : "medium";

  return {
    indicators,
    embeddedInstructions: rules.find((rule) => rule.category === "embedded_instructions")?.evidence ?? [],
    links: links.map((link) => {
      const host = hostOfUrl(link.target);
      const { flags } = linkFlags(link);
      return {
        ...(link.shownText !== undefined ? { shownText: link.shownText } : {}),
        target: link.target,
        host,
        flags,
        start: link.start,
        end: link.end,
      } satisfies ScamLink;
    }),
    contacts,
    requestedActions,
    score,
    level,
    confidence,
  };
}
