// Unix-domain socket allow and deny entries of a command sandbox policy (specs/command-sandbox.md,
// "Unix sockets"; row 1898). Pure: the renderer validates entries with it and the adapter turns
// the resolved paths into Seatbelt rules. Entries name one socket file exactly (no globs).
import { normalizePosixPath } from "./deny-read-rules.js";

export const MAX_UNIX_SOCKET_ENTRIES = 32;

/** Why an entry cannot be used, or undefined when it is valid. */
export function unixSocketEntryProblem(entry: string): string | undefined {
  const value = entry.trim();
  if (value.length === 0) return "is empty";
  if (value.length > 1024) return "is longer than 1024 characters";
  if (/[\0\n\r"\\]/u.test(value)) return "contains a quote, backslash or control character";
  if (/[*?[\]{}]/u.test(value)) return "must name one socket file exactly (no wildcards)";
  if (value.startsWith("~/")) return value.length > 2 ? undefined : "must name a socket below your home folder";
  if (value.startsWith("~")) return "must start with ~/ to name a socket below your home folder";
  if (!value.startsWith("/")) return "must be an absolute path or start with ~/";
  if (value.split("/").includes("..")) return "must not contain ..";
  if (value === "/") return "must name a socket file";
  return undefined;
}

/** The absolute, normalized paths of valid entries (`~/` expanded); invalid entries are dropped. */
export function resolveUnixSocketEntries(entries: readonly string[] | undefined, homeDir: string): string[] {
  const paths = new Set<string>();
  for (const raw of entries ?? []) {
    const entry = raw.trim();
    if (unixSocketEntryProblem(entry) !== undefined) continue;
    paths.add(normalizePosixPath(entry.startsWith("~/") ? `${homeDir}/${entry.slice(2)}` : entry));
  }
  return [...paths];
}

function sbplString(text: string): string {
  return `"${text.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`;
}

/**
 * Seatbelt rules for the resolved socket paths: allow rules first, then deny rules, so a socket
 * in both lists is denied (later rules win in SBPL).
 */
export function unixSocketSeatbeltRules(sockets: { allow: readonly string[]; deny: readonly string[] }): string[] {
  const rule = (verb: "allow" | "deny", path: string) =>
    `(${verb} network-outbound (remote unix-socket (path-literal ${sbplString(path)})))`;
  return [...sockets.allow.map((path) => rule("allow", path)), ...sockets.deny.map((path) => rule("deny", path))];
}
