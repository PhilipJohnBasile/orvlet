// Deny-read rules of a command sandbox policy or permission profile (specs/command-sandbox.md,
// "Deny-read rules"). One compiler serves both enforcement points: the Seatbelt profile of a
// sandboxed command and the file tools' permission check, so both refuse exactly the same paths.
// Pure (no node: imports): the renderer validates entries with it. Paths are POSIX paths.

const WINDOWS_DRIVE_ABS = /^[A-Za-z]:[\\/]/u;
const WINDOWS_UNC_ABS = /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/u;

export function isWindowsAbsolutePath(path: string): boolean {
  return WINDOWS_DRIVE_ABS.test(path) || WINDOWS_UNC_ABS.test(path);
}

export function isAbsoluteRulePath(path: string): boolean {
  return path.startsWith("/") || isWindowsAbsolutePath(path);
}

function collapsePathSegments(raw: string, absolute: boolean): string[] {
  const out: string[] = [];
  for (const part of raw.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (!absolute) out.push("..");
      continue;
    }
    out.push(part);
  }
  return out;
}

/** `.` and `..` segments resolved, backslashes normalized to `/`, duplicate and trailing slashes removed. */
export function normalizePosixPath(path: string): string {
  const slash = path.replace(/\\/gu, "/");
  const drive = /^([A-Za-z]):\/(.*)$/u.exec(slash);
  if (drive) {
    const joined = collapsePathSegments(drive[2]!, true).join("/");
    return `${drive[1]!.toUpperCase()}:/${joined}`;
  }
  const unc = /^\/\/([^/]+)\/([^/]+)(?:\/(.*))?$/u.exec(slash);
  if (unc) {
    const joined = collapsePathSegments(unc[3] ?? "", true).join("/");
    return joined ? `//${unc[1]!}/${unc[2]!}/${joined}` : `//${unc[1]!}/${unc[2]!}`;
  }
  const absolute = slash.startsWith("/");
  const joined = collapsePathSegments(slash, absolute).join("/");
  return absolute ? `/${joined}` : joined || ".";
}

/** At most this many entries in one policy or profile. */
export const MAX_DENY_READ_ENTRIES = 64;

/**
 * Why an entry cannot be used, or undefined when it is valid. Valid entries are an absolute path,
 * a path below the home folder (`~/...`), or a workspace-relative glob (`**` any folders, `*` and
 * `?` inside one name) that does not climb out with `..`.
 */
export function denyReadEntryProblem(entry: string): string | undefined {
  const value = entry.trim();
  if (value.length === 0) return "is empty";
  if (value.length > 4096) return "is longer than 4096 characters";
  if (/[\0\n\r]/u.test(value)) return "contains a control character";
  if (value === "~" || value.startsWith("~/") || value.startsWith("~\\")) return undefined;
  if (value.startsWith("~")) return "must start with ~/ to name a folder below your home folder";
  if (isAbsoluteRulePath(value)) return undefined;
  if (value.split(/[\\/]/u).includes("..")) return "must not contain .. (write an absolute path instead)";
  return undefined;
}

export interface CompiledDenyReadRules {
  /** Absolute paths: the path and everything below it. */
  paths: string[];
  /** Anchored regular expressions over absolute paths (workspace-relative globs). */
  patterns: string[];
  /** The entry as the user wrote it, for each path and pattern (for messages). */
  origins: Record<string, string>;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** `**` any folders (also none), `*` any characters except `/`, `?` one such character. */
export function denyReadGlobToRegExpSource(glob: string): string {
  const parts = glob.replace(/\\/gu, "/").replace(/^\.\//u, "").split("/").filter((part) => part.length > 0);
  let source = "";
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    const last = index === parts.length - 1;
    if (part === "**") {
      source += last ? "(/.*)?" : "(/[^/]+)*";
      continue;
    }
    source += "/";
    for (const char of part) {
      if (char === "*") source += "[^/]*";
      else if (char === "?") source += "[^/]";
      else source += escapeRegExp(char);
    }
  }
  // A matching folder hides everything below it.
  return `${source}(/.*)?$`;
}

/**
 * Compiles entries for the given workspace roots (the project folder and a multi-folder project's
 * additional folders). A glob is anchored at each root; absolute and `~/` entries are kept as paths.
 */
export function compileDenyReadRules(
  entries: readonly string[] | undefined,
  options: { workspaceRoots: readonly string[]; homeDir: string },
): CompiledDenyReadRules {
  const paths = new Set<string>();
  const patterns = new Set<string>();
  const origins: Record<string, string> = {};
  for (const raw of entries ?? []) {
    const entry = raw.trim();
    if (denyReadEntryProblem(entry) !== undefined) continue;
    if (entry === "~" || entry.startsWith("~/") || entry.startsWith("~\\")) {
      const rest = entry.length > 1 ? entry.slice(2) : "";
      const path = normalizePosixPath(rest ? `${options.homeDir}/${rest}` : options.homeDir);
      paths.add(path);
      origins[path] ??= entry;
      continue;
    }
    if (isAbsoluteRulePath(entry)) {
      const path = normalizePosixPath(entry);
      paths.add(path);
      origins[path] ??= entry;
      continue;
    }
    const glob = denyReadGlobToRegExpSource(entry);
    for (const root of options.workspaceRoots) {
      if (!root) continue;
      const rawAnchored = normalizePosixPath(root);
      const anchored =
        rawAnchored === "/"
          ? ""
          : rawAnchored.endsWith("/")
            ? rawAnchored.slice(0, -1)
            : rawAnchored;
      const pattern = `^${escapeRegExp(anchored)}${glob}`;
      patterns.add(pattern);
      origins[pattern] ??= entry;
    }
  }
  return { paths: [...paths], patterns: [...patterns], origins };
}

/** The entry (as the user wrote it) that denies reading `absolutePath`, if any. */
export function matchDenyReadRules(rules: CompiledDenyReadRules, absolutePath: string): string | undefined {
  const target = normalizePosixPath(absolutePath);
  const targetIsWin = isWindowsAbsolutePath(target);
  for (const path of rules.paths) {
    const caseInsensitive = targetIsWin || isWindowsAbsolutePath(path);
    const t = caseInsensitive ? target.toLowerCase() : target;
    const p = caseInsensitive ? path.toLowerCase() : path;
    const prefix = p === "/" || /^[a-z]:\/$/u.test(p) ? p : `${p}/`;
    if (t === p || t.startsWith(prefix)) return rules.origins[path] ?? path;
  }
  for (const pattern of rules.patterns) {
    const flags = targetIsWin || /^\^[A-Za-z]:/u.test(pattern) ? "iu" : "u";
    if (new RegExp(pattern, flags).test(target)) return rules.origins[pattern] ?? pattern;
  }
  return undefined;
}

function sbplString(text: string): string {
  return `"${text.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`;
}

/**
 * Seatbelt rules that refuse reading the compiled paths (macOS). Placed after every allow rule, so
 * no broader rule re-allows them. A pattern containing a double quote cannot be written as a raw
 * regex and is left out (the file tools still refuse it).
 */
export function denyReadSeatbeltRules(rules: CompiledDenyReadRules): string[] {
  const filters = [
    ...rules.paths.map((path) => `(subpath ${sbplString(path)})`),
    ...rules.patterns.filter((pattern) => !pattern.includes('"')).map((pattern) => `(regex #"${pattern}")`),
  ];
  return filters.length > 0 ? [`(deny file-read* ${filters.join(" ")})`] : [];
}
