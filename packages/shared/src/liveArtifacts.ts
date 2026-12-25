/**
 * Live artifact contract (specs/live-artifacts.md): the capability declaration, the bridge message
 * envelope and the limits. Pure: no Node or DOM APIs, so Main, the preload, the Host store and the
 * renderer share it.
 */

export const LIVE_ARTIFACT_CAPABILITIES = ["state", "model", "tools", "downloads"] as const;
export type LiveArtifactCapability = (typeof LIVE_ARTIFACT_CAPABILITIES)[number];

export { LIVE_ARTIFACT_HOST_PREFIX } from "./artifacts.js";
/** ipc-message channel between the live artifact preload and the embedding renderer. */
export const LIVE_ARTIFACT_BRIDGE_CHANNEL = "orvlet:live-artifact-bridge";
export const LIVE_ARTIFACT_REQUEST_TYPE = "orvlet:live-request";
export const LIVE_ARTIFACT_RESPONSE_TYPE = "orvlet:live-response";

export const LIVE_ARTIFACT_LIMITS = {
  requestMaxBytes: 64 * 1024,
  responseMaxBytes: 1024 * 1024,
  maxTools: 16,
  stateKeyPattern: /^[A-Za-z0-9_.:-]{1,128}$/,
  stateValueMaxBytes: 32 * 1024,
  stateMaxKeys: 256,
  stateMaxBytes: 128 * 1024,
  modelBudgetTokens: 20_000,
  modelPromptMaxChars: 16_000,
  modelDefaultOutputTokens: 512,
  modelMaxOutputTokens: 2048,
  toolResultMaxChars: 256 * 1024,
  /** Largest file a page may hand to the save dialog (the guarded save limit). */
  downloadMaxBytes: 2 * 1024 * 1024,
  downloadFilenameMaxChars: 120,
  downloadsPerMinute: 3,
} as const;

export const LIVE_ARTIFACT_TOOL_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;

export interface LiveArtifactDeclaration {
  capabilities: LiveArtifactCapability[];
  tools: string[];
}

export type LiveArtifactDecision = "allowed" | "denied";

/** What the owning host stores for one live artifact (specs/live-artifacts.md "Consent"). */
export interface LiveArtifactRecord {
  decisions: Partial<Record<LiveArtifactCapability, LiveArtifactDecision>>;
  /** Tools the user set to "Always allow for this page". */
  alwaysAllowTools: string[];
  /**
   * The tools the page declared when the user allowed `tools` ("call these tools: …"). A version
   * that declares a tool outside this list asks again (specs/live-artifacts.md, "Consent").
   */
  toolsConsented?: string[];
  modelBudget: { limitTokens: number; usedTokens: number };
  stateBytes: number;
  stateKeyCount: number;
}

/** One operation on a live artifact's key/value state (owned by the host's artifact service). */
export type LiveArtifactStateOperation =
  | { kind: "get"; key: string }
  | { kind: "set"; key: string; value: unknown }
  | { kind: "delete"; key: string }
  | { kind: "keys" };

export type LiveArtifactStateResult =
  | { ok: true; value?: unknown; keys?: string[]; bytesUsed: number; changed: boolean }
  | { ok: false; reason: string; bytesUsed: number };

function readMetaContent(html: string, name: string): string | null {
  const tagPattern = /<meta\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(html)) !== null) {
    const tag = match[0];
    const nameMatch = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag);
    const tagName = (nameMatch?.[1] ?? nameMatch?.[2] ?? nameMatch?.[3] ?? "").trim().toLowerCase();
    if (tagName !== name) continue;
    const contentMatch = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag);
    return contentMatch?.[1] ?? contentMatch?.[2] ?? contentMatch?.[3] ?? "";
  }
  return null;
}

function splitWords(value: string): string[] {
  return value
    .split(/[\s,]+/)
    .map((word) => word.trim())
    .filter((word) => word.length > 0);
}

/**
 * Parses the `<meta name="orvlet-capabilities">` and `<meta name="orvlet-tools">` declaration of
 * an HTML entry. Null when the page declares no known capability (an ordinary artifact).
 */
export function parseLiveArtifactDeclaration(html: string): LiveArtifactDeclaration | null {
  if (typeof html !== "string" || html.length === 0) return null;
  const declared = readMetaContent(html, "orvlet-capabilities");
  if (declared === null) return null;
  const capabilities = LIVE_ARTIFACT_CAPABILITIES.filter((capability) =>
    splitWords(declared.toLowerCase()).includes(capability),
  );
  if (capabilities.length === 0) return null;
  const tools: string[] = [];
  if (capabilities.includes("tools")) {
    for (const word of splitWords(readMetaContent(html, "orvlet-tools") ?? "")) {
      if (!LIVE_ARTIFACT_TOOL_NAME_PATTERN.test(word) || tools.includes(word)) continue;
      tools.push(word);
      if (tools.length >= LIVE_ARTIFACT_LIMITS.maxTools) break;
    }
  }
  return { capabilities: [...capabilities], tools };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function encodeBounded(value: unknown, maxBytes: number): string | null {
  try {
    const json = JSON.stringify(value);
    return typeof json === "string" && json.length <= maxBytes ? json : null;
  } catch {
    return null;
  }
}

/**
 * Preload rule for page → host: only a request envelope from the page's own window, at most
 * 64 KiB as JSON. Returns the JSON to forward, or null to drop it.
 */
export function relayLiveArtifactPageMessage(input: {
  fromOwnWindow: boolean;
  data: unknown;
}): string | null {
  if (!input.fromOwnWindow || !isRecord(input.data)) return null;
  if (input.data.type !== LIVE_ARTIFACT_REQUEST_TYPE) return null;
  return encodeBounded(input.data, LIVE_ARTIFACT_LIMITS.requestMaxBytes);
}

/** Preload rule for host → page: only a response envelope. Returns the object to post, or null. */
export function relayLiveArtifactHostMessage(json: unknown): Record<string, unknown> | null {
  if (typeof json !== "string" || json.length > LIVE_ARTIFACT_LIMITS.responseMaxBytes) return null;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.type !== LIVE_ARTIFACT_RESPONSE_TYPE) return null;
  return value;
}

const RESERVED_STATE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function isLiveArtifactStateKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    LIVE_ARTIFACT_LIMITS.stateKeyPattern.test(value) &&
    !RESERVED_STATE_KEYS.has(value)
  );
}

/** Serialized size used for the state limits (UTF-16 length of the JSON, a safe upper bound). */
export function liveArtifactJsonSize(value: unknown): number | null {
  try {
    const json = JSON.stringify(value);
    return typeof json === "string" ? json.length : null;
  } catch {
    return null;
  }
}

export function estimateLiveArtifactModelTokens(prompt: string, maxOutputTokens: number): number {
  return Math.ceil(prompt.length / 4) + maxOutputTokens;
}
