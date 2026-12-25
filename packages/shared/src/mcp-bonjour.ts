// Local MCP server discovery with Bonjour / DNS-SD (specs/bonjour-mcp-discovery.md): the
// runtime-validated result Main returns to Settings, the parser for the system `dns-sd` tool's
// output, and the new-server draft a picked server opens. Discovery only lists servers; nothing
// here connects to, trusts or saves one. TXT values are untrusted text.
import { z } from "zod";

export const MCP_BONJOUR_SERVICE_TYPES = ["_mcp._tcp", "_mcp-sse._tcp"] as const;
export type McpBonjourServiceType = (typeof MCP_BONJOUR_SERVICE_TYPES)[number];
export const MCP_BONJOUR_DOMAIN = "local.";
export const MCP_BONJOUR_BROWSE_MS = 3_000;
export const MCP_BONJOUR_RESOLVE_MS = 2_000;
export const MCP_BONJOUR_RESOLVE_CONCURRENCY = 4;
export const MCP_BONJOUR_MAX_INSTANCES = 32;
export const MCP_BONJOUR_MAX_TXT_VALUE_CHARS = 512;
export const MCP_BONJOUR_MAX_TXT_KEYS = 32;

export const mcpBonjourServerSchema = z
  .object({
    /** `<serviceType>/<instance>`, stable for one browse. */
    id: z.string().min(1).max(400),
    instance: z.string().min(1).max(255),
    serviceType: z.enum(MCP_BONJOUR_SERVICE_TYPES),
    displayName: z.string().min(1).max(255),
    host: z.string().min(1).max(255),
    port: z.number().int().min(1).max(65_535),
    scheme: z.enum(["http", "https"]),
    path: z.string().min(1).max(MCP_BONJOUR_MAX_TXT_VALUE_CHARS),
    url: z.string().min(1).max(1_200),
    transport: z.enum(["http", "sse"]),
    /** The host is this Mac (its own `.local` name or a loopback name). */
    local: z.boolean(),
    txt: z.record(z.string().max(64), z.string().max(MCP_BONJOUR_MAX_TXT_VALUE_CHARS)),
  })
  .strict();
export type McpBonjourServer = z.infer<typeof mcpBonjourServerSchema>;

export const mcpBonjourBrowseResultSchema = z
  .object({
    servers: z.array(mcpBonjourServerSchema).max(MCP_BONJOUR_MAX_INSTANCES),
    /** More instances were announced than are listed. */
    truncated: z.boolean(),
    /** Instances that did not resolve in time. */
    unresolved: z.number().int().nonnegative(),
    durationMs: z.number().int().nonnegative(),
    error: z.string().max(500).optional(),
  })
  .strict();
export type McpBonjourBrowseResult = z.infer<typeof mcpBonjourBrowseResultSchema>;

// ── dns-sd output ──

export interface McpBonjourBrowseEvent {
  action: "add" | "remove";
  instance: string;
  serviceType: McpBonjourServiceType;
  domain: string;
}

/**
 * One line of `dns-sd -B <type> <domain>`:
 * `12:00:00.123  Add        2   4 local.               _mcp._tcp.           My Server`.
 * The instance name is the rest of the line after the service type column and may contain spaces.
 */
export function parseDnsSdBrowseLine(line: string): McpBonjourBrowseEvent | null {
  const match = /^\s*\d{1,2}:\d{2}:\d{2}\.\d+\s+(Add|Rmv)\s+\d+\s+\d+\s+(\S+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
  if (!match) return null;
  const serviceType = normalizeServiceType(match[3] as string);
  if (!serviceType) return null;
  const instance = sanitizeText(match[4] as string, 255);
  if (!instance) return null;
  return {
    action: match[1] === "Add" ? "add" : "remove",
    instance,
    serviceType,
    domain: match[2] as string,
  };
}

/** The instances still announced at the end of a browse, in first-seen order, without duplicates. */
export function collectDnsSdBrowseInstances(output: string): McpBonjourBrowseEvent[] {
  const present = new Map<string, McpBonjourBrowseEvent>();
  for (const line of output.split(/\r?\n/)) {
    const event = parseDnsSdBrowseLine(line);
    if (!event) continue;
    const key = `${event.serviceType}/${event.instance}`;
    if (event.action === "add") {
      if (!present.has(key)) present.set(key, event);
    } else {
      present.delete(key);
    }
  }
  return [...present.values()];
}

export interface McpBonjourResolved {
  host: string;
  port: number;
  txt: Record<string, string>;
}

/**
 * `dns-sd -L <instance> <type> <domain>` prints
 * `<time>  My\032Server._mcp._tcp.local. can be reached at host.local.:8931 (interface 1)` and, on
 * the next line, the TXT record as space-separated `key=value` entries (space and backslash escaped
 * with a backslash, other bytes as `\DDD`). The first answer wins.
 */
export function parseDnsSdLookupOutput(output: string): McpBonjourResolved | null {
  const lines = output.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const match = /can be reached at\s+(\S+?)\.?:(\d{1,5})\b/.exec(lines[index] as string);
    if (!match) continue;
    const host = sanitizeText(match[1] as string, 255).replace(/\.$/, "");
    const port = Number.parseInt(match[2] as string, 10);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65_535) return null;
    const next = lines[index + 1];
    const txt = next !== undefined && /^\s/.test(next) && !/can be reached at/.test(next) ? parseDnsSdTxtLine(next) : {};
    return { host, port, txt };
  }
  return null;
}

export function parseDnsSdTxtLine(line: string): Record<string, string> {
  const entries: string[] = [];
  let current = "";
  const text = line.trim();
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] as string;
    if (char === "\\" && index + 1 < text.length) {
      const digits = /^\d{3}/.exec(text.slice(index + 1, index + 4));
      if (digits) {
        current += String.fromCharCode(Number.parseInt(digits[0], 10) & 0xff);
        index += 3;
      } else {
        current += text[index + 1];
        index += 1;
      }
    } else if (char === " ") {
      if (current) entries.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  if (current) entries.push(current);
  const txt: Record<string, string> = {};
  for (const entry of entries) {
    if (Object.keys(txt).length >= MCP_BONJOUR_MAX_TXT_KEYS) break;
    const equals = entry.indexOf("=");
    const key = sanitizeText(equals === -1 ? entry : entry.slice(0, equals), 64).toLowerCase();
    if (!key || key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (Object.hasOwn(txt, key)) continue;
    txt[key] = equals === -1 ? "" : sanitizeText(entry.slice(equals + 1), MCP_BONJOUR_MAX_TXT_VALUE_CHARS);
  }
  return txt;
}

/** Builds the listed server from a browse event and its resolve answer; null when unusable. */
export function buildMcpBonjourServer(input: {
  event: McpBonjourBrowseEvent;
  resolved: McpBonjourResolved;
  /** Whether an address the host resolves to is this Mac's (decided by the caller, never from the name). */
  local: boolean;
}): McpBonjourServer | null {
  const { event, resolved } = input;
  const transport = event.serviceType === "_mcp-sse._tcp" ? "sse" : "http";
  const scheme = resolved.txt.scheme === "https" ? "https" : "http";
  const declaredPath = resolved.txt.path;
  const path =
    declaredPath && declaredPath.startsWith("/") && !/[\s#?]/.test(declaredPath)
      ? declaredPath
      : transport === "sse"
        ? "/sse"
        : "/mcp";
  if (!/^[A-Za-z0-9.-]+$/.test(resolved.host)) return null;
  const local = input.local;
  let url: string;
  try {
    url = new URL(`${scheme}://${resolved.host}:${resolved.port}${path}`).toString();
  } catch {
    return null;
  }
  const declaredName = resolved.txt.name ? sanitizeText(resolved.txt.name, 100) : "";
  const candidate = {
    id: `${event.serviceType}/${event.instance}`,
    instance: event.instance,
    serviceType: event.serviceType,
    displayName: declaredName || event.instance,
    host: resolved.host,
    port: resolved.port,
    scheme,
    path,
    url,
    transport,
    local,
    txt: resolved.txt,
  };
  const parsed = mcpBonjourServerSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/** A valid MCP server name for the new-server form: letters, digits, `-` and `_`. */
export function mcpBonjourServerName(server: Pick<McpBonjourServer, "displayName">): string {
  const name = server.displayName
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase()
    .slice(0, 64);
  return name || "discovered-server";
}

/**
 * The new-server form draft for a picked server: name, transport and URL only. No header, token or
 * environment value is ever prefilled.
 */
export function mcpBonjourServerDraft(server: McpBonjourServer): {
  key: string;
  label: string;
  name: string;
  type: "http" | "sse";
  url: string;
  requiredInputs: string[];
  secretInputs: string[];
} {
  return {
    key: `bonjour:${server.id}`,
    label: server.displayName,
    name: mcpBonjourServerName(server),
    type: server.transport,
    url: server.url,
    requiredInputs: [],
    secretInputs: [],
  };
}

function normalizeServiceType(value: string): McpBonjourServiceType | null {
  const trimmed = value.replace(/\.$/, "");
  return (MCP_BONJOUR_SERVICE_TYPES as readonly string[]).includes(trimmed)
    ? (trimmed as McpBonjourServiceType)
    : null;
}

function sanitizeText(value: string, max: number): string {
  // Control characters (and DEL) are removed; the text is shown, never interpreted.
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);
}

/** Loopback, or one of this Mac's own interface addresses (specs/bonjour-mcp-discovery.md). */
export function isOwnAddress(address: string, ownAddresses: readonly string[]): boolean {
  const normalized = address.toLowerCase().replace(/^::ffff:/u, "");
  if (normalized === "::1" || normalized.startsWith("127.")) return true;
  return ownAddresses.some((own) => own.toLowerCase().replace(/^::ffff:/u, "").split("%")[0] === normalized.split("%")[0]);
}
