// Extension allowlist (specs/extension-allowlist.md): which extensions and MCP servers may be
// installed or started on this machine. The file `~/.orvlet/cli/extension-allowlist.json` is written
// only by the local Host; the Host and the agent read it. Pure: parsing, matching and candidates.
import { z } from "zod";

export const EXTENSION_ALLOWLIST_VERSION = 1;
export const EXTENSION_ALLOWLIST_PATH_SEGMENTS = [".orvlet", "cli", "extension-allowlist.json"] as const;
export const EXTENSION_ALLOWLIST_MAX_ENTRIES = 200;
export const EXTENSION_ALLOWLIST_MAX_PATTERN = 1_024;
/** MCP servers Orvlet itself starts; the allowlist governs what users add, not Orvlet's own tools. */
export const EXTENSION_ALLOWLIST_BUILT_IN_MCP_SERVERS: ReadonlySet<string> = new Set([
  "node_repl",
  "apple_data",
  "computer-use",
]);

const patternSchema = z.string().trim().min(1).max(EXTENSION_ALLOWLIST_MAX_PATTERN);

export const extensionAllowlistEntrySchema = z
  .strictObject({
    /** Glob over the candidate id (`mcp:<name>`, `extension:<extension id>`). */
    id: patternSchema.optional(),
    /** Glob over the candidate command line (MCP stdio), URL (MCP http/sse) or source path (extension). */
    command: patternSchema.optional(),
    note: z.string().max(200).optional(),
  })
  .refine((entry) => entry.id !== undefined || entry.command !== undefined, {
    message: "an entry needs an id or a command pattern",
  });
export type ExtensionAllowlistEntry = z.infer<typeof extensionAllowlistEntrySchema>;

export const extensionAllowlistSchema = z.strictObject({
  version: z.literal(EXTENSION_ALLOWLIST_VERSION),
  enabled: z.boolean(),
  entries: z.array(extensionAllowlistEntrySchema).max(EXTENSION_ALLOWLIST_MAX_ENTRIES),
});
export type ExtensionAllowlist = z.infer<typeof extensionAllowlistSchema>;

export const DEFAULT_EXTENSION_ALLOWLIST: ExtensionAllowlist = Object.freeze({
  version: EXTENSION_ALLOWLIST_VERSION,
  enabled: false,
  entries: [],
}) as ExtensionAllowlist;

/**
 * What the Host and agent enforce. `invalid` means the file exists but cannot be used: the policy
 * then fails closed and blocks every candidate with that reason.
 */
export type ExtensionAllowlistPolicy =
  | { state: "ok"; allowlist: ExtensionAllowlist }
  | { state: "invalid"; error: string };

export interface ExtensionAllowlistView {
  filePath: string;
  allowlist: ExtensionAllowlist;
  /** Set when the file exists but cannot be read or validated; everything is blocked then. */
  error?: string;
}

export type ParsedExtensionAllowlist = { ok: true; allowlist: ExtensionAllowlist } | { ok: false; error: string };

export function parseExtensionAllowlistText(text: string): ParsedExtensionAllowlist {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, error: "The extension allowlist file is not valid JSON." };
  }
  const parsed = extensionAllowlistSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    return { ok: false, error: `The extension allowlist file is invalid (${where}${issue?.message ?? "unknown format"}).` };
  }
  return { ok: true, allowlist: parsed.data };
}

export function serializeExtensionAllowlist(allowlist: ExtensionAllowlist): string {
  return `${JSON.stringify(extensionAllowlistSchema.parse(allowlist), null, 2)}\n`;
}

/** Policy of a file read: missing → allow everything; unreadable or invalid → block everything. */
export function extensionAllowlistPolicyFromRead(
  read: { kind: "missing" } | { kind: "text"; text: string } | { kind: "unreadable"; message: string },
): ExtensionAllowlistPolicy {
  if (read.kind === "missing") return { state: "ok", allowlist: DEFAULT_EXTENSION_ALLOWLIST };
  if (read.kind === "unreadable") {
    return { state: "invalid", error: `The extension allowlist file cannot be read (${read.message}).` };
  }
  const parsed = parseExtensionAllowlistText(read.text);
  return parsed.ok ? { state: "ok", allowlist: parsed.allowlist } : { state: "invalid", error: parsed.error };
}

export interface ExtensionAllowlistCandidate {
  kind: "mcp" | "extension";
  /** `mcp:<server name>` or `extension:<extension id>`. */
  id: string;
  /** MCP stdio: command and arguments joined by spaces; MCP http/sse: the URL; extension: source path. */
  command?: string;
  /** The server name for MCP candidates (built-in servers are exempt). */
  name?: string;
}

export type ExtensionAllowlistDecision = { allowed: true } | { allowed: false; reason: string };

function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (const character of pattern) {
    if (character === "*") source += "[\\s\\S]*";
    else if (character === "?") source += "[\\s\\S]";
    else source += character.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
  }
  return new RegExp(`^${source}$`, "u");
}

/** Whole-string glob match: `*` any run of characters, `?` exactly one; case-sensitive. */
export function matchesExtensionAllowlistPattern(pattern: string, value: string): boolean {
  return globToRegExp(pattern).test(value);
}

export function extensionAllowlistEntryMatches(
  entry: ExtensionAllowlistEntry,
  candidate: ExtensionAllowlistCandidate,
): boolean {
  if (entry.id !== undefined && !matchesExtensionAllowlistPattern(entry.id, candidate.id)) return false;
  if (entry.command !== undefined) {
    if (candidate.command === undefined) return false;
    if (!matchesExtensionAllowlistPattern(entry.command, candidate.command)) return false;
  }
  return true;
}

export function evaluateExtensionAllowlist(
  policy: ExtensionAllowlistPolicy,
  candidate: ExtensionAllowlistCandidate,
): ExtensionAllowlistDecision {
  if (candidate.kind === "mcp" && candidate.name && EXTENSION_ALLOWLIST_BUILT_IN_MCP_SERVERS.has(candidate.name)) {
    return { allowed: true };
  }
  if (policy.state === "invalid") {
    return { allowed: false, reason: `${policy.error} Every extension and MCP server is blocked until it is fixed.` };
  }
  const { allowlist } = policy;
  if (!allowlist.enabled) return { allowed: true };
  if (allowlist.entries.some((entry) => extensionAllowlistEntryMatches(entry, candidate))) return { allowed: true };
  const what = candidate.kind === "mcp" ? "MCP server" : "extension";
  const detail = candidate.command ? ` (${candidate.id}, ${truncate(candidate.command, 200)})` : ` (${candidate.id})`;
  return {
    allowed: false,
    reason: `Blocked by the extension allowlist: no entry allows this ${what}${detail}.`,
  };
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** The allowlist candidate of an MCP server entry (desktop config or agent protocol shape). */
export function mcpServerAllowlistCandidate(
  name: string,
  server: { command?: unknown; args?: unknown; url?: unknown },
): ExtensionAllowlistCandidate {
  const command =
    typeof server.command === "string" && server.command.length > 0
      ? [server.command, ...(Array.isArray(server.args) ? server.args.filter((arg): arg is string => typeof arg === "string") : [])].join(" ")
      : typeof server.url === "string" && server.url.length > 0
        ? server.url
        : undefined;
  return { kind: "mcp", id: `mcp:${name}`, name, ...(command !== undefined ? { command } : {}) };
}

/** The allowlist candidate of an extension (specs/extensions.md ids). */
export function extensionAllowlistCandidate(extensionId: string, entryPath?: string): ExtensionAllowlistCandidate {
  return { kind: "extension", id: `extension:${extensionId}`, ...(entryPath ? { command: entryPath } : {}) };
}
