/**
 * Work offline (specs/offline-mode.md): one switch that keeps every Orvlet process off the network
 * except loopback, and the outbound connection audit log. Pure: safe in every environment.
 */
import { z } from "zod";

/** Error code of a connection the offline switch refused. */
export const OFFLINE_ERROR_CODE = "EOFFLINE";
export const OFFLINE_ERROR_MESSAGE =
  "Orvlet is working offline, so connections outside this Mac are blocked. Turn off Work offline to connect.";

/** JSONL file next to the desktop settings file. */
export const NETWORK_AUDIT_FILE_NAME = "network-audit.jsonl";
/** The file is started over when it grows beyond this (the previous one is kept as `.1`). */
export const NETWORK_AUDIT_MAX_BYTES = 2 * 1024 * 1024;

export const networkAuditEntrySchema = z.strictObject({
  /** Milliseconds since the epoch. */
  time: z.number().int().nonnegative(),
  /** `main`, `host`, `agent` or `browser` (Chromium network of the app windows and the built-in browser). */
  process: z.string().min(1).max(40),
  pid: z.number().int().nonnegative(),
  host: z.string().min(1).max(300),
  port: z.number().int().min(0).max(65_535).optional(),
  decision: z.enum(["allowed", "blocked"]),
  /**
   * Present on the fetch of a default marketplace catalog (specs/plugin-sources.md, "Default marketplaces"):
   * the `owner/repo` that was fetched. Host and port stay `github.com` and 443.
   */
  marketplace: z.string().min(1).max(200).optional(),
  /**
   * Present on a change-of-AI transfer record (specs/multi-ai-chat.md, row 3230): `host` is the receiving AI's title.
   * Counts only; the transferred text is never written here.
   */
  handoff: z
    .strictObject({
      fromAiId: z.string().max(64),
      toAiId: z.string().max(64),
      location: z.enum(["local", "cloud", "agent", "unknown"]),
      providerId: z.string().max(160).optional(),
      includedMessages: z.number().int().nonnegative(),
      excludedPrivateMessages: z.number().int().nonnegative(),
      redactedSecrets: z.number().int().nonnegative(),
    })
    .optional(),
});
export type NetworkAuditEntry = z.infer<typeof networkAuditEntrySchema>;

/** Hosts that never leave this Mac: loopback addresses and `localhost`. */
export function isLoopbackHost(host: string | undefined | null): boolean {
  if (!host) return false;
  const value = host.trim().toLowerCase().replace(/^\[|\]$/gu, "");
  if (value === "localhost" || value.endsWith(".localhost")) return true;
  if (value === "::1" || value === "0:0:0:0:0:0:0:1") return true;
  // Connecting to the unspecified address reaches this Mac.
  if (value === "0.0.0.0" || value === "::") return true;
  if (/^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(value)) return true;
  // WHATWG URL parsing writes an IPv4-mapped address in hex (`[::ffff:127.0.0.1]` → `::ffff:7f00:1`),
  // so a URL's hostname never matches the dotted form above; 127.0.0.0/8 is `::ffff:7fXX:XXXX`.
  if (/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/u.test(value)) return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(value);
}

/** Whether a URL stays on this Mac (loopback http(s)/ws(s), or a non-network scheme). */
export function isLocalOnlyUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!["http:", "https:", "ws:", "wss:", "ftp:"].includes(parsed.protocol)) return true;
  return isLoopbackHost(parsed.hostname);
}

export interface NetworkAuditView {
  file: string;
  /** Newest first. */
  entries: NetworkAuditEntry[];
}

export function parseNetworkAuditLines(text: string): NetworkAuditEntry[] {
  const entries: NetworkAuditEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = networkAuditEntrySchema.safeParse(JSON.parse(line));
      if (parsed.success) entries.push(parsed.data);
    } catch {
      // A line cut by a crash is skipped.
    }
  }
  return entries;
}
