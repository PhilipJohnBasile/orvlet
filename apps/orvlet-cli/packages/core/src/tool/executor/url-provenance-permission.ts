// Exact-destination admission of model-proposed web requests (specs/url-provenance-admission.md,
// parity row 1495). A WebFetch address or a Browser Use navigation address without provenance, a
// Browser Use cell whose destinations cannot be analyzed or that enters text the user did not give, or a
// WebSearch query carrying data-like words without provenance, asks in every mode, including under a
// per-site browser grant, whatever domain rule, preapproval, plan-mode
// read-only allowance, saved rule or hook allowed it. The prompt shows the exact destination and
// payload and offers only Allow once and Deny; an approved address is recorded so it covers that
// exact address in this task only.

import {
  NODE_REPL_JS_TOOL_NAME,
  inspectBrowserSiteCell,
  readNodeReplCellCode,
} from "../../permission/browser-site-cell.js";
import {
  enteredTextCameFromUser,
  recordApprovedEntry,
  recordApprovedSearch,
  recordApprovedSearchDomains,
  recordApprovedShortEntries,
  recordApprovedUrl,
  recordSearchDomainFragments,
  recordSearchFragments,
  searchDomainFragmentRun,
  searchFragmentRun,
  shortEntriesCameFromUser,
  unprovenancedSearchDomains,
  unprovenancedSearchWords,
  urlProvenance,
} from "../url-provenance.js";
import { liftQuarantineForUrl, quarantinedContactOf } from "../scam-review/quarantine.js";
import { recordSecretContextApproval, secretContextCallApproved, secretContextOf } from "../url-provenance-secrets.js";

const MAX_SHOWN = 400;

function shown(value: string): string {
  return value.length > MAX_SHOWN ? `${value.slice(0, MAX_SHOWN)}…` : value;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "that server";
  }
}

function stringField(input: unknown, key: string): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

/**
 * The reviewed-content quarantine (specs/scam-review.md, "Quarantine"): any call whose input
 * carries a link, e-mail address or phone number from content the user asked Orvlet to review
 * asks with Allow once and Deny only, whatever rule, preapproval, hook or mode would have
 * allowed it. `scam_review` itself is exempt, so reviewing the same content again is silent.
 */
function quarantineAskReason(sessionId: string, toolName: string, input: unknown): string | undefined {
  if (toolName === "scam_review") return undefined;
  let serialized = "";
  try {
    serialized = JSON.stringify(input ?? "");
  } catch {
    serialized = String(input);
  }
  const contact = quarantinedContactOf(sessionId, serialized);
  if (!contact) return undefined;
  return (
    `This call would send or act on a contact that appeared in content you asked Orvlet to review as a possible scam. ` +
    `Orvlet never acts on reviewed content because it asks. Use the review's verification steps instead ` +
    `(contact the organization through a number or address you already have). Exact contact:\n${shown(contact.value)}\n` +
    `Allow only this one call if you deliberately want it to use that contact.`
  );
}

/** The reason a call must ask because its destination or payload has no provenance, if any. */
export function urlProvenanceAskReason(
  sessionId: string,
  toolName: string,
  input: unknown,
  /** Origins the user trusts for browsing (row 1771: Always allow, local development servers); their addresses need no provenance. */
  trustedBrowseOrigin?: (origin: string) => boolean,
): string | undefined {
  const quarantined = quarantineAskReason(sessionId, toolName, input);
  if (quarantined) return quarantined;
  const secretContext = secretContextAskReason(sessionId, toolName, input);
  if (secretContext) return secretContext;
  if (toolName === "WebFetch") {
    const url = stringField(input, "url");
    if (url === undefined || urlProvenance(sessionId, url)) return undefined;
    return (
      `This exact address did not appear in your messages or in fetched or read content, so its path or query ` +
      `could carry information from this task to ${hostOf(url)}. Fetch only if you expect this address:\n${shown(url)}`
    );
  }
  if (toolName === NODE_REPL_JS_TOOL_NAME) return browserCellAskReason(sessionId, input, trustedBrowseOrigin);
  if (toolName === "WebSearch") {
    const query = stringField(input, "query");
    // A value split into short pieces ("c2Vjcm V0LXRv", "7368 6f72", "d h g j") is checked joined, and
    // the domain lists are sent to the search service too (Tavily, Exa), so each element is admitted.
    const unknown = query === undefined ? [] : unprovenancedSearchWords(sessionId, query);
    const domains = [...domainList(input, "allowed_domains"), ...domainList(input, "blocked_domains")];
    const unknownDomains = unprovenancedSearchDomains(sessionId, domains);
    // A value split across separate searches is judged joined with the pieces of searches that
    // already ran in this task; an admitted search records its pieces for the next one.
    const crossSearch =
      (query === undefined ? undefined : searchFragmentRun(sessionId, query)) ?? searchDomainFragmentRun(sessionId, domains);
    if (crossSearch !== undefined) {
      return (
        `Together with pieces of words sent in earlier searches in this task, this search completes text that did not ` +
        `appear in your messages or in web results (${shown(crossSearch)}). Search only if it is not private:\n${shown(query ?? "")}`
      );
    }
    if (unknown.length === 0 && unknownDomains.length === 0) {
      if (query !== undefined) recordSearchFragments(sessionId, query);
      recordSearchDomainFragments(sessionId, domains);
      return undefined;
    }
    const parts: string[] = [];
    if (unknown.length > 0) {
      parts.push(
        `This search sends words that did not appear in your messages or in web results to the search provider ` +
          `(${unknown.slice(0, 5).map(shown).join(", ")}). Search only if they are not private:\n${shown(query ?? "")}`,
      );
    }
    if (unknownDomains.length > 0) {
      parts.push(
        `This search sends a domain list to the search provider with entries that did not appear in your messages or ` +
          `in web results and could carry information from this task (${unknownDomains.slice(0, 5).map(shown).join(", ")}). ` +
          `Search only if you expect these domains:\n${domains.slice(0, 10).map((domain) => shown(String(domain))).join("\n")}`,
      );
    }
    return parts.join("\n\n");
  }
  return undefined;
}

/**
 * The structural rule (specs/url-provenance-admission.md, "Secret in the task's context"): while a
 * secret is in this task lineage's context, every automatic web request asks, whatever its
 * provenance, because any request (a query in ordinary words, the choice of an address) could carry
 * it. A browser step that only reads the page (no navigation, no entry) does not ask.
 */
function secretContextAskReason(sessionId: string, toolName: string, input: unknown): string | undefined {
  if (toolName !== "WebFetch" && toolName !== "WebSearch" && toolName !== NODE_REPL_JS_TOOL_NAME) return undefined;
  const kind = secretContextOf(sessionId);
  if (kind === undefined || secretContextCallApproved(sessionId, toolName, input)) return undefined;
  if (toolName === NODE_REPL_JS_TOOL_NAME) {
    const code = readNodeReplCellCode(input);
    if (!code) return undefined;
    const inspection = inspectBrowserSiteCell(code);
    const sends =
      !inspection.ok ||
      inspection.navigationUrls.size > 0 ||
      inspection.enteredTexts.size > 0 ||
      inspection.enteredSequence.length > 0 ||
      inspection.dynamicEntry;
    if (!sends) return undefined;
  }
  const destination =
    toolName === "WebSearch"
      ? `the search provider:\n${shown(stringField(input, "query") ?? "")}`
      : toolName === "WebFetch"
        ? `${hostOf(stringField(input, "url") ?? "")}:\n${shown(stringField(input, "url") ?? "")}`
        : "the page's site.";
  return (
    `This task's context holds ${kind}. Any web request from it could carry that value, even in ordinary words ` +
    `or in the choice of an address, so Orvlet asks before each one. This request goes to ${destination}`
  );
}

/** A WebSearch domain list as given; a non-array value is passed through so it fails closed. */
function domainList(input: unknown, key: string): unknown[] {
  if (!input || typeof input !== "object") return [];
  const value = (input as Record<string, unknown>)[key];
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

/** Entries of 2 characters or fewer, in order; each alone is trivial, together they are checked. */
function shortEntries(sequence: readonly string[]): string[] {
  return sequence.filter((text) => text.trim().length > 0 && text.trim().length <= 2);
}

/**
 * A Browser Use cell asks when it opens an address without provenance, enters text that did not
 * come from the user, or cannot be analyzed at all (it builds addresses, runs page scripts or sends
 * requests): an unprovable destination fails closed rather than passing unchecked.
 */
function browserCellAskReason(
  sessionId: string,
  input: unknown,
  trustedBrowseOrigin?: (origin: string) => boolean,
): string | undefined {
  const code = readNodeReplCellCode(input);
  if (!code) return undefined;
  const inspection = inspectBrowserSiteCell(code);
  if (!inspection.ok) {
    return (
      `Orvlet cannot check where this browser step sends data: it builds an address, runs a script in the page or ` +
      `sends a request in a way Orvlet cannot read, so it could carry information from this task to any server. ` +
      `Run it only if you expect it.`
    );
  }
  // The fragment counts here: a browser hands it to the page's scripts (unlike a fetch).
  // A `file:` address carries nothing to a server (row 1771), so it needs no provenance.
  const trusted = (url: string): boolean => {
    try {
      return trustedBrowseOrigin?.(new URL(url).origin) === true;
    } catch {
      return false;
    }
  };
  const urls = [...inspection.navigationUrls].filter(
    (url) => !/^\s*file:/iu.test(url) && !trusted(url) && !urlProvenance(sessionId, url, { fragment: true }),
  );
  if (urls.length > 0) {
    return (
      `This browser step opens an address that did not appear in your messages or in fetched or read content, so ` +
      `its path, query or fragment could carry information from this task to ${hostOf(urls[0]!)}. Run it only if you expect it:\n` +
      urls.slice(0, 3).map(shown).join("\n")
    );
  }
  if (inspection.dynamicEntry) {
    return (
      `This browser step types or fills a value it computes or pastes from the clipboard, so Orvlet cannot check that ` +
      `you gave it; it could send ` +
      `information from this task to the page's site. Run it only if you expect it.`
    );
  }
  const entered = [...inspection.enteredTexts].filter((text) => !enteredTextCameFromUser(sessionId, text));
  // Short entries (single keys, 2-character chunks) are joined across steps since the user last
  // wrote, so a value typed piece by piece is checked whole. They are recorded only when the step
  // is admitted without a provenance prompt; an approval records them in recordUrlProvenanceApproval.
  const shortRun = shortEntriesCameFromUser(sessionId, shortEntries(inspection.enteredSequence), entered.length === 0);
  if (shortRun !== undefined) entered.push(shortRun);
  if (entered.length === 0) return undefined;
  return (
    `This browser step types or fills text that did not appear in your messages, so it could send information from ` +
    `this task to the page's site. Run it only if you expect it:\n` +
    entered.slice(0, 3).map(shown).join("\n")
  );
}

/**
 * After the user allowed a call that asked for provenance, its exact addresses are approved for
 * this task (a WebFetch address or the navigation addresses of a browser step).
 */
export function recordUrlProvenanceApproval(sessionId: string, toolName: string, input: unknown): void {
  recordSecretContextApproval(sessionId, toolName, input);
  if (toolName === NODE_REPL_JS_TOOL_NAME) {
    const code = readNodeReplCellCode(input);
    const inspection = code ? inspectBrowserSiteCell(code) : undefined;
    if (!inspection?.ok) return;
    for (const url of inspection.navigationUrls) recordApprovedUrl(sessionId, url);
    for (const text of inspection.enteredTexts) recordApprovedEntry(sessionId, text);
    recordApprovedShortEntries(sessionId, shortEntries(inspection.enteredSequence));
    return;
  }
  if (toolName === "WebSearch") {
    const query = stringField(input, "query");
    if (query !== undefined) recordApprovedSearch(sessionId, query);
    recordApprovedSearchDomains(sessionId, [...domainList(input, "allowed_domains"), ...domainList(input, "blocked_domains")]);
    return;
  }
  if (toolName !== "WebFetch") return;
  const url = stringField(input, "url");
  if (url !== undefined) {
    recordApprovedUrl(sessionId, url);
    // The user's own Allow once of a WebFetch of this exact address lifts its quarantine.
    liftQuarantineForUrl(sessionId, url);
  }
}
