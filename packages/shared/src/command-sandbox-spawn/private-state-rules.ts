// Seatbelt rules for Orvlet's private state (specs/command-sandbox.md, "Orvlet's private state";
// specs/tool-approvals.md). Private locations are denied for read, write and socket connection;
// Orvlet's storage areas are denied for write as a whole, except the subfolders commands legitimately
// write; settings outside them that start programs later are write-protected by name prefix; every
// folder above a protected location cannot be renamed or deleted. Each location is named by its
// absolute path and its real path (Seatbelt checks the real path), plus name-based rules for any
// `.orvlet` folder. SBPL regexes have no case-insensitive flag (`(?i)` is silently ignored), so
// letters are written as classes (`[oO]`).
import { realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  orvletPrivateStateLocations,
  type OrvletPrivateStateLocations,
  type PrivateStateLocationOptions,
} from "./private-state-locations.js";
import {
  PROVIDER_HOST_DENY_RULES,
  TERMINAL_HOST_DENY_RULES,
  type SeatbeltProfile,
} from "./seatbelt-profile.js";

export {
  CONFIG_INHERITANCE_USER_FILES,
  CONFIG_INHERITANCE_USER_FOLDERS,
  ORVLET_STORAGE_WRITABLE_SUBFOLDERS,
  orvletPrivateStateLocations,
  orvletStorageRoots,
  type OrvletDesktopPrivateArea,
  type OrvletPrivateStateLocations,
  type OrvletWriteProtectedArea,
  type PrivateStateLocationOptions,
} from "./private-state-locations.js";

/** A regex fragment matching `text` literally, with every letter in both cases. */
export function foldedLiteral(text: string): string {
  let result = "";
  for (const char of text) {
    if (/[A-Za-z]/u.test(char)) result += `[${char.toLowerCase()}${char.toUpperCase()}]`;
    else if (/[\\^$.|?*+()[\]{}]/u.test(char)) result += `\\${char}`;
    else result += char;
  }
  return result;
}

const RECORD_NAMES = `(${foldedLiteral("credentials")}|${foldedLiteral("remote-control")}|${foldedLiteral("messaging-channels")}|${foldedLiteral("storage-encryption")})`;

/** Name-based rules for any `.orvlet` folder and the fixed names of the private records. */
const GENERIC_PRIVATE_REGEXES: readonly string[] = [
  `/${foldedLiteral(".orvlet/cli/serve")}(/|$)`,
  `/${foldedLiteral(".orvlet/chronicle")}(/|$)`,
  `/${foldedLiteral(".orvlet/browser-memory")}(/|$)`,
  `/${foldedLiteral(".orvlet/v2/run/plugin-routes")}(/|$)`,
  `/${foldedLiteral(".orvlet/v2/run/agent-keepers")}(/|$)`,
  `/${foldedLiteral(".orvlet/v2/")}${foldedLiteral(".")}?${RECORD_NAMES}${foldedLiteral(".json")}[^/]*$`,
  `/${foldedLiteral(".orvlet/cli/command-sandbox.json")}[^/]*$`,
  `/${foldedLiteral(".orvlet/cli/restricted-profile.json")}[^/]*$`,
  `/${foldedLiteral(".orvlet/cli/security-findings-seal.key")}[^/]*$`,
  `/${foldedLiteral("foundation-models-bridge-")}[^/]*${foldedLiteral(".json")}[^/]*$`,
  `/${foldedLiteral("orvlet-serve-")}[0-9]+(/|$)`,
  `/${foldedLiteral("orvlet-mcp-")}[0-9a-fA-F]{16}(/|$)`,
  `/${foldedLiteral("orvlet-agent-")}[0-9a-fA-F]{16}(/|$)`,
  `/${foldedLiteral("mcp-bridge")}/${foldedLiteral("bridge.")}[^/]*$`,
];

/** The nearest existing ancestor's real path, with the rest appended (the file may not exist yet). */
async function realPathOf(path: string): Promise<string | undefined> {
  let current = path;
  const rest: string[] = [];
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const real = await realpath(current);
      return rest.length > 0 ? join(real, ...rest.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return undefined;
      rest.push(basename(current));
      current = parent;
    }
  }
  return undefined;
}

function ancestorsOf(path: string): string[] {
  const result: string[] = [];
  let current = path;
  for (;;) {
    const parent = dirname(current);
    if (parent === current) break;
    result.push(parent);
    current = parent;
  }
  return result;
}

/** A path that cannot be written into a rule refuses the command (fail closed). */
function assertRuleSafe(path: string): string {
  if (/["\\\r\n]/u.test(path)) {
    throw new Error(
      `Orvlet cannot protect ${JSON.stringify(path)} (the path contains a quote, backslash or line break), so the command was not run.`,
    );
  }
  return path;
}

// Leave headroom below Seatbelt's roughly 1024-byte string token limit. An individual
// pattern that cannot fit must refuse the command rather than omit a protection.
function seatbeltRegexLiteral(pattern: string): string {
  if (Buffer.byteLength(pattern, "utf8") > 900) {
    throw new Error(
      "Orvlet cannot encode a private-state rule within Seatbelt's regex size limit, so the command was not run.",
    );
  }
  return `#"${pattern}"`;
}

const readWriteSocket = (pattern: string) => {
  const literal = seatbeltRegexLiteral(pattern);
  return [
    `(deny file-read* file-write* (regex ${literal}))`,
    `(deny network-outbound (remote unix-socket (path-regex ${literal})))`,
  ];
};
const writeOnly = (pattern: string) => [
  `(deny file-write* (regex ${seatbeltRegexLiteral(pattern)}))`,
];
/** A file name with and without a leading dot, followed by anything (temporary, lock, backup). */
const namePrefixRegex = (path: string) =>
  `^${foldedLiteral(dirname(path))}/\\.?${foldedLiteral(basename(path).replace(/^\./u, ""))}[^/]*$`;

/** Deny rules for every location (as written and as real paths) and the generic names. */
export async function privateStateSeatbeltRules(
  locations: OrvletPrivateStateLocations,
  resolveRealPath: (path: string) => Promise<string | undefined> = realPathOf,
): Promise<string[]> {
  const rules = new Set<string>(GENERIC_PRIVATE_REGEXES.flatMap(readWriteSocket));
  const variants = async (path: string) =>
    [
      ...new Set(
        [path, await resolveRealPath(path)].filter((value): value is string => Boolean(value)),
      ),
    ].map(assertRuleSafe);
  const parents = new Set<string>();
  const protect = (path: string) => {
    for (const parent of ancestorsOf(path)) parents.add(parent);
  };
  for (const folder of locations.folders) {
    for (const path of await variants(folder)) {
      for (const rule of readWriteSocket(`^${foldedLiteral(path)}(/|$)`)) rules.add(rule);
      protect(path);
    }
  }
  for (const file of locations.filePrefixes) {
    for (const path of await variants(file)) {
      for (const rule of readWriteSocket(`^${foldedLiteral(path)}[^/]*$`)) rules.add(rule);
      protect(path);
    }
  }
  for (const area of locations.desktopPrivateAreas ?? []) {
    for (const path of await variants(area.path)) {
      const base = `^${foldedLiteral(path)}${area.namePrefix ? "[^/]*" : ""}`;
      const entry = `${base}(/${foldedLiteral("session")})?/`;
      // Separate denies match the same alternatives without a single growing string literal.
      for (const name of area.folders) {
        for (const rule of readWriteSocket(`${entry}${foldedLiteral(assertRuleSafe(name))}(/|$)`)) {
          rules.add(rule);
        }
      }
      for (const name of area.filePrefixes) {
        for (const rule of readWriteSocket(`${entry}${foldedLiteral(assertRuleSafe(name))}[^/]*$`)) {
          rules.add(rule);
        }
      }
      protect(path);
    }
  }
  for (const area of locations.writeProtected.areas) {
    for (const path of await variants(area.path)) {
      const base = `^${foldedLiteral(path)}${area.namePrefix ? "[^/]*" : ""}`;
      // The exceptions are part of the deny itself, so they never widen a sandboxed mode's allows.
      const exceptions = area.except.map((name) => {
        const pattern = `${base}/${foldedLiteral(assertRuleSafe(name))}(/|$)`;
        return `(require-not (regex ${seatbeltRegexLiteral(pattern)}))`;
      });
      const areaRegex = seatbeltRegexLiteral(`${base}(/|$)`);
      rules.add(
        exceptions.length > 0
          ? `(deny file-write* (require-all (regex ${areaRegex}) ${exceptions.join(" ")}))`
          : `(deny file-write* (regex ${areaRegex}))`,
      );
      protect(path);
    }
  }
  for (const folder of locations.writeProtected.folders) {
    for (const path of await variants(folder)) {
      for (const rule of writeOnly(`^${foldedLiteral(path)}(/|$)`)) rules.add(rule);
      protect(path);
    }
  }
  for (const file of locations.writeProtected.files) {
    for (const path of await variants(file)) {
      for (const rule of writeOnly(namePrefixRegex(path))) rules.add(rule);
      protect(path);
    }
  }
  // The XDG Git folders cannot be created either: a folder moved into place would plant a global
  // Git configuration (hooks, fsmonitor) that every later Git run treats as the user's own.
  for (const { path: folder, depth } of locations.writeProtected.fixedChildren ?? []) {
    for (const path of await variants(folder)) {
      const entry = "/[^/]+";
      const pattern = `^${foldedLiteral(path)}${depth === 2 ? `${entry}(${entry})?` : entry}$`;
      rules.add(`(deny file-write-unlink (regex ${seatbeltRegexLiteral(pattern)}))`);
    }
  }
  for (const folder of locations.writeProtected.fixedFolders ?? []) {
    for (const path of await variants(folder)) {
      const literal = seatbeltRegexLiteral(`^${foldedLiteral(path)}$`);
      rules.add(`(deny file-write-create file-write-unlink (regex ${literal}))`);
      protect(path);
    }
  }
  // Folders above a location cannot be renamed, moved or deleted (file-write-unlink covers rename of
  // the folder, replacing it and removing it); creating a missing one and writing inside is allowed.
  for (const parent of parents)
    rules.add(`(deny file-write-unlink (regex ${seatbeltRegexLiteral(`^${foldedLiteral(parent)}$`)}))`);
  return [...rules];
}

/**
 * Rules cached per environment and settings stamp (specs/command-sandbox.md): the real paths are
 * resolved once, not on every command.
 */
export function createPrivateStateRulesCache(options: PrivateStateLocationOptions = {}): {
  get(env: NodeJS.ProcessEnv, home: string, stamp?: string): Promise<string[]>;
} {
  let key: string | undefined;
  let value: Promise<string[]> | undefined;
  return {
    get(env, home, stamp = "") {
      const locations = orvletPrivateStateLocations(env, home, options);
      const next = `${JSON.stringify(locations)}|${stamp}`;
      if (next !== key || !value) {
        key = next;
        value = privateStateSeatbeltRules(locations);
        // A failure (a path that cannot be protected) is not cached.
        value.catch(() => {
          if (key === next) key = undefined;
        });
      }
      return value;
    },
  };
}

/** The name-based rules alone (every resolved list starts with them); never used as a fallback. */
export const ORVLET_PRIVATE_STATE_DENY_RULES: readonly string[] =
  GENERIC_PRIVATE_REGEXES.flatMap(readWriteSocket);

/**
 * The private-state guard for commands that run without the sandbox (specs/command-sandbox.md):
 * everything is allowed except the private locations, kept provider hosts and the terminal host;
 * while offline the offline network rules too. Including PROVIDER_HOST_DENY_RULES and
 * TERMINAL_HOST_DENY_RULES here prevents any guarded child (Full-Access Bash, default-on stdio
 * MCP/LSP servers, workflow children, desktop Git, or denyRead-only processes) from reading
 * `$TMPDIR/orvlet-th-<uid>-<hash>/token` or Engine attach records or connecting to their Unix sockets to
 * spawn unsandboxed shells.
 */
export function buildPrivateStateSeatbeltProfile(
  rules: readonly string[],
  options: { offline?: boolean } = {},
): SeatbeltProfile {
  return {
    profile: [
      "(version 1)",
      "; Orvlet: private-state guard",
      "(allow default)",
      ...(options.offline
        ? [
            '(deny network-outbound (remote ip "*:*"))',
            '(allow network-outbound (remote ip "localhost:*"))',
            '(deny mach-lookup (global-name "com.apple.dnssd.service"))',
            '(deny mach-lookup (global-name "com.apple.mDNSResponder"))',
          ]
        : []),
      ...PROVIDER_HOST_DENY_RULES,
      ...rules,
      ...TERMINAL_HOST_DENY_RULES,
    ].join("\n"),
    parameters: [],
  };
}
