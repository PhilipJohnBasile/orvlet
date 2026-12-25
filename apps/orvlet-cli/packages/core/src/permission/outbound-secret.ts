// A secret-shaped value in an outbound web request (specs/tool-approvals.md, "Secrets in outbound
// requests"). Pure: finds the value's kind and builds the reason; it never returns the value.

import { SECRET_VALUE_PATTERNS, URL_CREDENTIAL_PATTERN } from "@orvlet/shared";
import { NODE_REPL_JS_TOOL_NAME, inspectBrowserSiteCell, readNodeReplCellCode } from "./browser-site-cell.js";

export const OUTBOUND_SECRET_RULE_ID = "outbound.secret";

const ADDRESS_FIELDS = ["url", "uri", "href", "endpoint", "urls"];
const MAX_STRINGS = 200;
const MAX_SHOWN = 400;
const MASK = "[secret]";
/** The model reads this one; it is not sent to the host. */
const NOT_SENT_FIELDS = new Set(["prompt"]);

export interface OutboundSecretFinding {
  /** Human name of the secret kind, for example "API key". */
  kind: string;
  host: string;
  /** The offending string with every secret value masked. */
  shown: string;
}

function collectStrings(value: unknown, depth = 0, out: string[] = []): string[] {
  if (out.length >= MAX_STRINGS || depth > 6) return out;
  if (typeof value === "string") {
    if (value) out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, depth + 1, out);
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (depth === 0 && NOT_SENT_FIELDS.has(key)) continue;
      collectStrings(item, depth + 1, out);
    }
  }
  return out;
}

function hasAddressField(input: unknown): boolean {
  if (!input || typeof input !== "object") return false;
  const record = input as Record<string, unknown>;
  return ADDRESS_FIELDS.some((field) => {
    const value = record[field];
    const values = Array.isArray(value) ? value : [value];
    return values.some((item) => typeof item === "string" && /^\s*https?:\/\//iu.test(item));
  });
}

/** The strings a call sends to a server, or undefined when the tool sends none. */
function outboundStrings(toolName: string, input: unknown): string[] | undefined {
  if (toolName === NODE_REPL_JS_TOOL_NAME) {
    const code = readNodeReplCellCode(input);
    if (!code) return undefined;
    const inspection = inspectBrowserSiteCell(code);
    return inspection.ok ? [...inspection.navigationUrls, ...inspection.enteredTexts] : [code];
  }
  if (toolName === "WebFetch" || toolName === "WebSearch" || toolName === "ImageSearch" || hasAddressField(input)) return collectStrings(input);
  return undefined;
}

function percentDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text.replace(/%([0-9a-f]{2})/giu, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  }
}

function maskAll(text: string): string {
  let masked = text.replace(new RegExp(URL_CREDENTIAL_PATTERN.source, URL_CREDENTIAL_PATTERN.flags), "$1" + MASK + "@");
  for (const rule of SECRET_VALUE_PATTERNS) masked = masked.replace(new RegExp(rule.pattern.source, rule.pattern.flags), MASK);
  return masked;
}

function kindIn(text: string): string | undefined {
  if (new RegExp(URL_CREDENTIAL_PATTERN.source, URL_CREDENTIAL_PATTERN.flags).test(text)) return "a password in the address";
  for (const rule of SECRET_VALUE_PATTERNS) {
    if (new RegExp(rule.pattern.source, rule.pattern.flags).test(text)) return rule.name;
  }
  return undefined;
}

function hostOf(strings: readonly string[]): string {
  for (const text of strings) {
    try {
      return new URL(text.trim()).host || "that server";
    } catch {
      continue;
    }
  }
  return "that server";
}

/** The first secret-shaped value an outbound call would send, found as written or percent-decoded. */
export function outboundSecretFinding(toolName: string, input: unknown): OutboundSecretFinding | undefined {
  const strings = outboundStrings(toolName, input);
  if (!strings) return undefined;
  for (const text of strings) {
    for (const variant of new Set([text, percentDecode(text), percentDecode(percentDecode(text))])) {
      const kind = kindIn(variant);
      if (kind) {
        const shown = maskAll(variant);
        return { kind, host: hostOf(strings), shown: shown.length > MAX_SHOWN ? `${shown.slice(0, MAX_SHOWN)}…` : shown };
      }
    }
  }
  return undefined;
}

/** The ask text: names the kind of secret and the host, never the value. */
export function outboundSecretReason(finding: OutboundSecretFinding): string {
  return (
    `This request would send ${finding.kind} to ${finding.host}. Orvlet always asks before a secret leaves ` +
    `this computer in a web request, in every mode, and no saved rule covers it. Allow only if you meant to send it:\n${finding.shown}`
  );
}
