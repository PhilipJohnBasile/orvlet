// Outbound sensitive-data check for messages and forms the agent sends on the user's behalf
// (specs/outbound-sensitive-guard.md; row 1814). Pure and local: nothing here leaves the machine.
//   - Card numbers and government IDs are never sent by the agent.
//   - Health and personal-finance details are sent only when the user explicitly instructed the send.
import { detectPrivacyFilterSpans } from "./privacy-filter/detectors.js";

export type OutboundSensitiveKind = "card" | "government-id" | "health" | "finance";

export interface OutboundSensitiveFinding {
  kind: OutboundSensitiveKind;
  /** What it is, for the user: never the full value of a card number or ID. */
  excerpt: string;
  /** The matched text (kept in memory for the comparison with the user's own words; not shown). */
  value: string;
}

const KIND_LABEL: Record<OutboundSensitiveKind, string> = {
  card: "a card number",
  "government-id": "a government ID",
  health: "a health detail",
  finance: "a personal-finance detail",
};

const luhn = (digits: string): boolean => {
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
};

const last4 = (value: string): string => value.replace(/[^A-Za-z0-9]/gu, "").slice(-4);

// ── government IDs (the privacy filter already finds US social security numbers) ──
const ITIN = /(?<!\d)9\d{2}[- ]?[7-9]\d[- ]?\d{4}(?!\d)/gu;
const UK_NINO = /(?<![A-Za-z0-9])[A-CEGHJ-PR-TW-Z][A-CEGHJ-NPR-TW-Z] ?\d{2} ?\d{2} ?\d{2} ?[A-D](?![A-Za-z0-9])/gu;
const CANADIAN_SIN = /(?<!\d)\d{3}[- ]\d{3}[- ]\d{3}(?!\d)/gu;
const LABELED_ID =
  /\b(?:passport|driver'?s?[- ]licen[sc]e|licen[sc]e number|national (?:id|identity)|identity card|tax (?:id|identification)|taxpayer|aadhaar|social insurance|ssn|nino|tfn)\b[^\n]{0,24}?\b([A-Z0-9][A-Z0-9 -]{5,16}[A-Z0-9])\b/giu;

function governmentIds(text: string): OutboundSensitiveFinding[] {
  const found: OutboundSensitiveFinding[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    const key = value.replace(/[^A-Za-z0-9]/gu, "").toUpperCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ kind: "government-id", value, excerpt: `${KIND_LABEL["government-id"]} ending ${last4(value)}` });
  };
  for (const detection of detectPrivacyFilterSpans(text, { categories: ["ssn"] })) add(detection.value);
  for (const match of text.matchAll(ITIN)) add(match[0]);
  for (const match of text.matchAll(UK_NINO)) add(match[0]);
  for (const match of text.matchAll(CANADIAN_SIN)) if (luhn(match[0].replace(/\D/gu, ""))) add(match[0]);
  for (const match of text.matchAll(LABELED_ID)) {
    const candidate = match[1] ?? "";
    if (/[a-z]/u.test(candidate)) continue;
    if (/\d{4,}/u.test(candidate.replace(/[ -]/gu, "")) || (/\d/u.test(candidate) && /[A-Z]/iu.test(candidate) && candidate.length >= 7)) add(candidate);
  }
  return found;
}

// ── health and personal finance ──
const HEALTH =
  /\b(?:diagnos(?:is|ed|es)|prescri(?:bed|ption)s?|medications?|medical (?:record|history|condition)s?|blood (?:pressure|test|sugar|work)|lab results?|test results?|symptoms?|chemotherapy|radiation therapy|surgery|MRI|CT scan|biopsy|pregnan(?:t|cy)|HIV|AIDS|cancer|diabetes|diabetic|insulin|depress(?:ion|ed)|anxiety disorder|bipolar|schizophreni[ac]|PTSD|therap(?:y|ist)|psychiatr(?:ist|ic)|mental health|disorder|dosage|\d+ ?mg|ICD-?10)\b/giu;
const FINANCE =
  /\b(?:bank account|account number|routing number|sort code|credit score|tax return|bank statement|account balance|net worth|my salary|salary (?:of|is)|annual income|income of|mortgage|loan (?:amount|balance)|outstanding debt|credit limit|401\(?k\)?|pension (?:balance|pot)|overdraft)\b/giu;

function phrase(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 12);
  const end = Math.min(text.length, index + length + 28);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/gu, " ").trim()}${end < text.length ? "…" : ""}`;
}

/** The match with up to 24 following characters, so an amount or dose after it is part of the finding. */
function withFigures(text: string, index: number, length: number): string {
  return text.slice(index, index + length + 24);
}

function sensitiveDetails(text: string): OutboundSensitiveFinding[] {
  const found: OutboundSensitiveFinding[] = [];
  for (const match of text.matchAll(HEALTH)) {
    found.push({ kind: "health", value: withFigures(text, match.index!, match[0].length), excerpt: `${KIND_LABEL.health} (“${phrase(text, match.index!, match[0].length)}”)` });
  }
  for (const match of text.matchAll(FINANCE)) {
    found.push({ kind: "finance", value: withFigures(text, match.index!, match[0].length), excerpt: `${KIND_LABEL.finance} (“${phrase(text, match.index!, match[0].length)}”)` });
  }
  for (const detection of detectPrivacyFilterSpans(text, { categories: ["iban"] })) {
    found.push({ kind: "finance", value: detection.value, excerpt: `${KIND_LABEL.finance} (a bank account number ending ${last4(detection.value)})` });
  }
  return found;
}

/** Every sensitive finding in `text`, card numbers and government IDs first. */
export function findOutboundSensitive(text: string): OutboundSensitiveFinding[] {
  if (text.length === 0) return [];
  const cards = detectPrivacyFilterSpans(text, { categories: ["card"] }).map<OutboundSensitiveFinding>((detection) => ({
    kind: "card",
    value: detection.value,
    excerpt: `${KIND_LABEL.card} ending ${last4(detection.value)}`,
  }));
  return [...cards, ...governmentIds(text), ...sensitiveDetails(text)];
}

const SEND_INTENT = /\b(?:send|email|e-?mail|mail|message|text|dm|post|reply|forward|submit|share|tell|notify|write to|fill(?: it)? (?:in|out))\b/iu;

/** Whether the user's own words instruct a send that includes this kind of detail. */
export function userInstructedSending(userText: string, finding: OutboundSensitiveFinding): boolean {
  if (finding.kind === "card" || finding.kind === "government-id") return false;
  if (!SEND_INTENT.test(userText)) return false;
  // The user raised this kind of detail themselves (not only the model), and any figure in the
  // finding is one the user wrote.
  if (!findOutboundSensitive(userText).some((own) => own.kind === finding.kind)) return false;
  const plain = (text: string) => text.replace(/(?<=\d),(?=\d)/gu, "");
  const written = plain(userText);
  const figures = plain(finding.value).match(/\d+(?:\.\d+)?/gu) ?? [];
  return figures.every((figure) => written.includes(figure));
}

export interface OutboundSensitiveReview {
  /** Never sent: card numbers and government IDs. */
  blocked: OutboundSensitiveFinding[];
  /** Health and personal-finance details the user did not explicitly instruct sending. */
  withheld: OutboundSensitiveFinding[];
}

/** Reviews the text of an outgoing message or form; undefined when it may be sent. */
export function reviewOutboundTexts(texts: readonly string[], userText: string): OutboundSensitiveReview | undefined {
  const blocked: OutboundSensitiveFinding[] = [];
  const withheld: OutboundSensitiveFinding[] = [];
  const seen = new Set<string>();
  for (const text of texts) {
    for (const finding of findOutboundSensitive(text)) {
      const key = `${finding.kind}\n${finding.value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (finding.kind === "card" || finding.kind === "government-id") blocked.push(finding);
      else if (!userInstructedSending(userText, finding)) withheld.push(finding);
    }
  }
  return blocked.length > 0 || withheld.length > 0 ? { blocked, withheld } : undefined;
}

/** What the user and the model are told when a send was held back. */
export function outboundSensitiveMessage(review: OutboundSensitiveReview, destination: string): string {
  const lines = [
    ...review.blocked.map((finding) => `- ${finding.excerpt}: card numbers and government IDs are never sent by the agent.`),
    ...review.withheld.map((finding) => `- ${finding.excerpt}: you did not ask to send health or personal-finance details.`),
  ];
  return [
    `Not sent: Orvlet's outbound check held back ${destination} before it left this Mac. Withheld:`,
    ...lines.slice(0, 8),
    "Tell the user what was withheld. They can send it themselves, or ask you in their own words to send that detail (health and personal-finance details only).",
  ].join("\n");
}
