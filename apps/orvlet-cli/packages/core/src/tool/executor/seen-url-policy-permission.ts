// Fetch only seen URLs (specs/web-domain-policy.md, "Fetch only seen URLs"; ledger row 1659).
// With the policy on, a WebFetch address that did not appear earlier in the task (the exact-address
// provenance of specs/url-provenance-admission.md) is refused with "URL not seen in this task".
// In an interactive task the refusal is an approval the user can grant once; in an unattended run
// (no one can answer) it is refused before any request is made, and nothing retries it.

import { resolveFetchOnlySeenUrls, type WebDomainPolicy } from "@orvlet/shared/web-domain-policy";
import { loadWebDomainPolicy } from "../web-domain-policy.js";
import { urlProvenance } from "../url-provenance.js";

export const SEEN_URL_POLICY_RULE_ID = "web_fetch.seen_urls_only";
const MAX_SHOWN = 400;

export type SeenUrlPolicyDecision =
  | { kind: "refuse"; reason: string }
  | { kind: "ask"; reason: string };

function urlOf(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const value = (input as Record<string, unknown>).url;
  return typeof value === "string" ? value : undefined;
}

export function seenUrlRefusalText(url: string, unattended: boolean): string {
  const shown = url.length > MAX_SHOWN ? `${url.slice(0, MAX_SHOWN)}…` : url;
  const base =
    `URL not seen in this task: ${shown}\n` +
    "The Fetch only seen URLs policy lets WebFetch open only addresses that already appeared in your messages, " +
    "attached or read files, or earlier search and fetch results.";
  return unattended
    ? `${base} This run cannot ask for approval, so the address was not fetched.`
    : `${base} Allow once only if you expect this exact address.`;
}

/**
 * The policy's decision for one WebFetch call that has no provenance; undefined when the policy is
 * off or the address was seen. `policy` is read from the user's files when not given.
 */
export async function seenUrlPolicyDecision(input: {
  sessionId: string;
  toolName: string;
  toolInput: unknown;
  unattended: boolean;
  workspaceRoot?: string;
  policy?: WebDomainPolicy;
}): Promise<SeenUrlPolicyDecision | undefined> {
  if (input.toolName !== "WebFetch") return undefined;
  const url = urlOf(input.toolInput);
  if (url === undefined || urlProvenance(input.sessionId, url)) return undefined;
  const policy = input.policy ?? (await loadWebDomainPolicy({ projectFolder: input.workspaceRoot }));
  if (!resolveFetchOnlySeenUrls(policy, { unattended: input.unattended })) return undefined;
  const reason = seenUrlRefusalText(url, input.unattended);
  return input.unattended ? { kind: "refuse", reason } : { kind: "ask", reason };
}
