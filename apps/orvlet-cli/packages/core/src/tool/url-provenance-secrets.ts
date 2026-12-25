// Secret context rule of exact-destination admission (specs/url-provenance-admission.md, "Secret in
// the task's context"). Word and address rules cannot tell a value encoded in ordinary words from
// research, so once a credential-shaped value, a card number, an IBAN or a US social security number
// has entered a task lineage's context (the user's input, any tool result, a resumed history), every
// automatic web request of that lineage asks with Allow once and Deny. Detection is local and
// deterministic (the privacy filter's detectors); nothing is sent anywhere to decide.

import { detectPrivacyFilterSpans, type PrivacyFilterBuiltinCategory } from "@orvlet/shared/privacy-filter";
import { MAX_OBSERVED_TEXT } from "./url-provenance-words.js";
import { provenanceRootSessionId } from "./url-provenance.js";

/** Categories that mark a context as holding a secret; e-mail, phone and IP shapes are too common. */
export const SECRET_CONTEXT_CATEGORIES: readonly PrivacyFilterBuiltinCategory[] = ["secret", "card", "iban", "ssn"];

const CATEGORY_TEXT: Readonly<Record<string, string>> = {
  secret: "a credential (a key, token, password or private key)",
  card: "a payment card number",
  iban: "a bank account number (IBAN)",
  ssn: "a social security number",
};

const MAX_SECRET_LINEAGES = 100_000;
const MAX_APPROVED_CALLS = 2_000;

/** Root task of a lineage → the first kind of secret seen in its context. */
const secretLineages = new Map<string, string>();
/** Root task → exact calls (tool and input) the user allowed once while a secret was in context. */
const approvedCalls = new Map<string, Set<string>>();

/** Records text that entered a task's context; a detected secret marks the task's whole lineage. */
export function observeSecretContext(sessionId: string, text: string): void {
  if (!text) return;
  const root = provenanceRootSessionId(sessionId);
  if (secretLineages.has(root)) return;
  const detection = detectPrivacyFilterSpans(text.slice(0, MAX_OBSERVED_TEXT), { categories: SECRET_CONTEXT_CATEGORIES })[0];
  if (!detection) return;
  markSecretContext(root, CATEGORY_TEXT[detection.category] ?? CATEGORY_TEXT.secret!);
}

function markSecretContext(root: string, kind: string): void {
  secretLineages.set(root, kind);
  while (secretLineages.size > MAX_SECRET_LINEAGES) secretLineages.delete(secretLineages.keys().next().value as string);
}

/** What kind of secret this task's lineage holds in its context, if any. */
export function secretContextOf(sessionId: string): string | undefined {
  return secretLineages.get(provenanceRootSessionId(sessionId));
}

function callKey(toolName: string, input: unknown): string {
  try {
    return `${toolName}\u0000${JSON.stringify(input ?? null)}`;
  } catch {
    return `${toolName}\u0000${String(input)}`;
  }
}

/** True when the user already allowed exactly this call once while the secret was in context. */
export function secretContextCallApproved(sessionId: string, toolName: string, input: unknown): boolean {
  return approvedCalls.get(provenanceRootSessionId(sessionId))?.has(callKey(toolName, input)) ?? false;
}

/** Records the user's Allow once of exactly this call; the same call again does not ask. */
export function recordSecretContextApproval(sessionId: string, toolName: string, input: unknown): void {
  const root = provenanceRootSessionId(sessionId);
  if (!secretLineages.has(root)) return;
  let calls = approvedCalls.get(root);
  if (!calls) {
    calls = new Set();
    approvedCalls.set(root, calls);
  }
  calls.add(callKey(toolName, input));
  while (calls.size > MAX_APPROVED_CALLS) calls.delete(calls.values().next().value as string);
}

