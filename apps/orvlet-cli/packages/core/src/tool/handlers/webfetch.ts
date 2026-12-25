// ============================================================
// WebFetch Tool Handler
// ============================================================

import { STATUS_CODES } from "node:http";
import {
  WebFetchInputJsonSchema,
  WebFetchInputSchema,
  WebFetchOutputJsonSchema,
  WebFetchOutputSchema,
  type WebFetchInput,
  type WebFetchOutput,
} from "@orvlet/contracts";
import type { ToolEntry, ToolExecutionContext, ToolHandler } from "../types.js";
import {
  clearWebFetchCacheForTests as clearWebFetchContentCacheForTests,
  getWebFetchCache,
  putWebFetchCache,
} from "./webfetch-cache.js";
import {
  DEFAULT_WEBFETCH_TIMEOUT_MS,
  MAX_WEBFETCH_MODEL_BYTES,
  WEBFETCH_TOOL_NAME,
} from "./webfetch-constants.js";
import { fetchAndExtractContent } from "./webfetch-network.js";
import { processFetchedContent } from "./webfetch-processing.js";
import type {
  FetchAndExtractContentResult,
  HttpErrorFetchContent,
  RedirectFetchContent,
} from "./webfetch-types.js";
import { isWebFetchPreapprovedUrl } from "../webfetch-preapproved.js";
import { normalizeWebFetchUrl } from "./webfetch-url.js";
import {
  evaluateWebDomainPolicy,
  resolveFetchOnlySeenUrls,
  type WebDomainPolicy,
} from "@orvlet/shared/web-domain-policy";
import { urlProvenance } from "../url-provenance.js";
import { seenUrlRefusalText } from "../executor/seen-url-policy-permission.js";
import { loadWebDomainPolicy } from "../web-domain-policy.js";
import { webFetchError } from "./webfetch-errors.js";
import { recordWebFetchReceipt } from "./webfetch-receipts.js";

export function clearWebFetchCacheForTests(): void {
  clearWebFetchContentCacheForTests();
}

const WEBFETCH_DESCRIPTION = [
  "Downloads a public web page, converts its content to Markdown, and answers `prompt` against it.",
  "",
  "- Does not carry private credentials; use `gh` or an authenticated MCP tool for login-gated pages.",
  "- Automatically upgrades plain `http://` links to `https://`, caches pages for 15 minutes, and returns cross-origin redirects so you can call WebFetch again with the destination URL.",
].join("\n");

interface FreshWebFetchContent {
  fetched: FetchAndExtractContentResult;
  preapprovedUrl: boolean;
}

const webFetchHandler: ToolHandler = async (input, context) => {
  const parsed = WebFetchInputSchema.parse(input) as WebFetchInput;
  const startedAt = Date.now();
  const normalizedUrl = normalizeWebFetchUrl(parsed.url);
  // The user's web domain policy is checked before the cache and before every request
  // (specs/web-domain-policy.md).
  const domainPolicy = await loadWebDomainPolicy({ projectFolder: context.workspaceRoot });
  assertWebFetchDomainPolicy(domainPolicy, normalizedUrl);
  // Fetch only seen URLs, turned on in a policy file (specs/web-domain-policy.md): the tool layer
  // checks again after the approval flow, so no path reaches the network with an unseen address.
  // An Allow once records the address, which then counts as seen.
  if (resolveFetchOnlySeenUrls(domainPolicy, { unattended: false }) && !urlProvenance(String(context.sessionId), parsed.url)) {
    throw webFetchError("UrlNotSeen", seenUrlRefusalText(parsed.url, false), { url: parsed.url });
  }
  const cacheKey = parsed.url;
  const cached = getWebFetchCache(cacheKey);
  if (cached !== undefined) assertWebFetchDomainPolicy(domainPolicy, new URL(cached.finalUrl));
  const content =
    cached === undefined
      ? await fetchFreshContent({
          context,
          domainPolicy,
          originalUrl: cacheKey,
          url: normalizedUrl,
        })
      : {
          fetched: cached,
          preapprovedUrl: isWebFetchPreapprovedUrl(parsed.url),
        };
  const fetched = content.fetched;

  if (isTerminalFetchContent(fetched)) {
    const output = formatTerminalOutput(parsed, fetched, Math.max(0, Date.now() - startedAt));
    // A receipt says the call happened and returned no page (specs/dynamic-workflows.md, "WebFetch receipts").
    recordWebFetchReceipt(context.sessionId, { url: parsed.url, finalUrl: output.finalUrl, status: output.status, ok: false, text: "" });
    return output;
  }

  if (cached === undefined) {
    putWebFetchCache(cacheKey, fetched);
  }

  const processing = await processFetchedContent(parsed, fetched, context, {
    preapprovedUrl: content.preapprovedUrl,
  });
  const durationMs = Math.max(0, Date.now() - startedAt);
  // The receipt keeps the extracted page text, not the side model's answer, so a workflow can check
  // that a quote is really on the page.
  recordWebFetchReceipt(context.sessionId, {
    url: parsed.url,
    finalUrl: fetched.finalUrl,
    status: fetched.status,
    ok: fetched.status >= 200 && fetched.status < 300,
    text: fetched.content,
  });

  return {
    url: parsed.url,
    finalUrl: fetched.finalUrl,
    status: fetched.status,
    statusText: httpStatusText(fetched.status, fetched.statusText),
    contentType: fetched.contentType,
    bytes: fetched.bytes,
    durationMs,
    result: processing.result,
    cacheHit: cached !== undefined,
    redirects: fetched.redirects,
    artifactUri: fetched.artifactUri,
    artifactPath: fetched.artifactPath,
    truncated: processing.truncated,
  } satisfies WebFetchOutput;
};

/** Refuses a URL the user's web domain policy refuses, before any request is made. */
export function assertWebFetchDomainPolicy(policy: WebDomainPolicy, url: URL): void {
  const decision = evaluateWebDomainPolicy(policy, url);
  if (decision.allowed) return;
  throw webFetchError("DomainPolicyRefused", decision.message, { domain: decision.host, url: url.toString() });
}

async function fetchFreshContent(options: {
  context: ToolExecutionContext;
  domainPolicy: WebDomainPolicy;
  originalUrl: string;
  url: URL;
}): Promise<FreshWebFetchContent> {
  const fetched = await fetchAndExtractContent({
    context: options.context,
    beforeRequest: (url) => assertWebFetchDomainPolicy(options.domainPolicy, url),
    originalUrl: options.originalUrl,
    url: options.url,
  });
  return {
    fetched,
    preapprovedUrl: isWebFetchPreapprovedUrl(options.originalUrl),
  };
}

function formatTerminalOutput(
  input: WebFetchInput,
  fetched: HttpErrorFetchContent | RedirectFetchContent,
  durationMs: number,
): WebFetchOutput {
  if (fetched.type === "redirect") {
    return formatRedirectOutput(input, fetched, durationMs);
  }
  return formatHttpErrorOutput(fetched, durationMs);
}

function formatRedirectOutput(
  input: WebFetchInput,
  redirect: RedirectFetchContent,
  durationMs: number,
): WebFetchOutput {
  const statusText = httpStatusText(redirect.status, redirect.statusText);
  const result = [
    "REDIRECT DETECTED: The URL redirects to a different host.",
    "",
    `Original URL: ${redirect.originalUrl}`,
    `Redirect URL: ${redirect.redirectUrl}`,
    `Status: ${redirect.status} ${statusText}`,
    "",
    "This address redirects to another origin. Re-run WebFetch with the destination URL below to inspect that page:",
    `- url: "${redirect.redirectUrl}"`,
    `- prompt: "${input.prompt}"`,
  ].join("\n");

  return {
    url: input.url,
    finalUrl: redirect.originalUrl,
    status: redirect.status,
    statusText,
    contentType: "text/plain",
    bytes: Buffer.byteLength(result, "utf8"),
    durationMs,
    result,
    cacheHit: false,
    redirects: redirect.redirects,
    truncated: false,
  };
}

function formatHttpErrorOutput(error: HttpErrorFetchContent, durationMs: number): WebFetchOutput {
  const statusText = httpStatusText(error.status, error.statusText);
  const retryAfter = error.retryAfter ? `\nRetry-After: ${error.retryAfter}` : "";
  const result = [
    `The server returned HTTP ${error.status} ${statusText}.${retryAfter}`,
    "",
    "No page body was returned. If the target requires sign-in, switch to an authenticated tool such as `gh` or a configured MCP integration.",
  ].join("\n");

  return {
    url: error.originalUrl,
    finalUrl: error.finalUrl,
    status: error.status,
    statusText,
    contentType: "text/plain",
    bytes: 0,
    durationMs,
    result,
    cacheHit: false,
    redirects: error.redirects,
    truncated: false,
  };
}

function httpStatusText(status: number, statusText: string): string {
  return statusText.trim() || STATUS_CODES[status] || "Unknown Status";
}

function isTerminalFetchContent(
  value: FetchAndExtractContentResult,
): value is HttpErrorFetchContent | RedirectFetchContent {
  return "type" in value;
}

export const webFetchToolEntry: ToolEntry = {
  capability:
    "Fetch a public URL, convert readable content to markdown, and answer a prompt from it",
  metadata: {
    name: WEBFETCH_TOOL_NAME,
    description: WEBFETCH_DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: DEFAULT_WEBFETCH_TIMEOUT_MS,
    maxOutputBytes: MAX_WEBFETCH_MODEL_BYTES,
    sideEffectScope: "network",
    riskLevel: "medium",
    untrustedContent: "outside",
    needsApproval: true,
  },
  handler: webFetchHandler,
  // specs/privacy-filter.md "Tool egress": the URL (and anything in it) goes to its host.
  resolvePrivacyEgress: (input) => {
    const url = typeof input === "object" && input !== null ? (input as { url?: unknown }).url : undefined;
    try {
      return typeof url === "string" ? new URL(url).host || "the web" : "the web";
    } catch {
      return "the web";
    }
  },
  formatModelContent: formatWebFetchModelContent,
  inputSchema: WebFetchInputJsonSchema,
  outputSchema: WebFetchOutputJsonSchema,
  runtimeInputSchema: WebFetchInputSchema,
  runtimeOutputSchema: WebFetchOutputSchema,
  permission: {
    permission: "webfetch",
    reason: "WebFetch performs an outbound network GET request to the requested domain",
    riskLevel: "medium",
    sideEffectScope: "network",
    needsApproval: true,
    patternSources: ["network"],
    alwaysAllowPatternSources: ["network"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: MAX_WEBFETCH_MODEL_BYTES,
    maxModelBytes: MAX_WEBFETCH_MODEL_BYTES,
    strategy: "artifact",
    preview: {
      maxBytes: MAX_WEBFETCH_MODEL_BYTES,
      direction: "head",
    },
    artifact: {
      enabled: true,
      retention: "session",
    },
  },
  timeout: {
    defaultMs: DEFAULT_WEBFETCH_TIMEOUT_MS,
    maxMs: DEFAULT_WEBFETCH_TIMEOUT_MS,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "bestEffort",
    userVisibleMessage: "WebFetch was cancelled before the page could be processed",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};

function formatWebFetchModelContent(output: unknown): string {
  if (isWebFetchOutput(output)) {
    return output.result;
  }
  return typeof output === "string" ? output : (JSON.stringify(output) ?? "");
}

function isWebFetchOutput(value: unknown): value is WebFetchOutput {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as WebFetchOutput).result === "string" &&
    typeof (value as WebFetchOutput).finalUrl === "string"
  );
}
