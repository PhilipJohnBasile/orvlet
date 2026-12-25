// The agent cannot switch its own shell policy off (specs/approval-reviewer.md, "The agent cannot
// switch its policy off (best effort until P14)"). File tools are compared by real path; shell text
// fails closed on anything that could reach `~/.orvlet` or the two reviewer files. P14's private-state
// guard, once merged, denies shell writes to all of `~/.orvlet` on macOS and closes what text
// matching cannot see (scripts, aliases, names built at run time).
import { batchEditPaths } from "../batch-edit-paths.js";
import { PROTECTED_FILE_NAMES, globMatches, normalize, shellTextMayTouchReviewerFiles } from "./reviewer-shell-patterns.js";
export { shellTextMayTouchReviewerFiles } from "./reviewer-shell-patterns.js";
import { readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { FILE_WRITE_TOOLS } from "../../permission/reviewer/hard-limit-tables.js";

const MAX_DEPTH = 8;

const SHELL_TOOLS: Readonly<Record<string, readonly string[]>> = {
  Bash: ["command"],
  TerminalStart: ["command"],
  TerminalWrite: ["input"],
  ApplyPatch: ["patch_text"],
};

export const PROTECTED_REVIEWER_FILE_REASON =
  "This call may touch your approval reviewer settings or shell policy. Only you can change them.";

function strings(value: unknown, depth = 0): string[] {
  if (typeof value === "string") return [value];
  if (depth >= MAX_DEPTH || value === null || typeof value !== "object") return [];
  if (Array.isArray(value)) return value.flatMap((item) => strings(item, depth + 1));
  return Object.entries(value).flatMap(([key, item]) => [key, ...strings(item, depth + 1)]);
}

const isWinDrive = (path: string): boolean => /^[A-Za-z]:[\\/]/u.test(path);
const toSlash = (path: string): string => path.replace(/\\/gu, "/");
const foldPath = (path: string): string => (process.platform === "win32" || isWinDrive(path) ? path.toLowerCase() : path);
function pathRoot(slashPath: string): string {
  const drive = /^[A-Za-z]:\//u.exec(slashPath)?.[0];
  if (drive) return drive;
  const unc = /^\/\/[^/]+\/[^/]+/u.exec(slashPath)?.[0];
  return unc ? `${unc}/` : "/";
}

/**
 * The path the kernel would reach, resolved component by component from the left: each prefix
 * through `realpath` (links followed), then `..` applied to the resolved folder, so `link/../x`
 * follows the link first. Missing levels, however many, are kept as written.
 */
async function realOrParent(path: string): Promise<string> {
  const normalized = toSlash(path);
  const root = pathRoot(normalized);
  const rest = root === "/" ? normalized : normalized.slice(root.length);
  let current = root;
  for (const part of rest.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      const curRoot = pathRoot(current);
      if (current === curRoot) continue;
      const trimmed = current.replace(/\/+$/u, "");
      const slash = trimmed.lastIndexOf("/");
      current = slash < curRoot.length ? curRoot : trimmed.slice(0, slash);
      continue;
    }
    const next = current.endsWith("/") ? `${current}${part}` : `${current}/${part}`;
    try {
      current = toSlash(await realpath(next));
    } catch (error) {
      // A missing level (or one the kernel would refuse as well: a file, a name too long) is kept
      // as written; a link loop or an unreadable level cannot be followed.
      if (!KEPT_AS_WRITTEN.has((error as NodeJS.ErrnoException).code ?? "")) throw new UnresolvablePathError();
      current = next;
    }
  }
  return current;
}

const KEPT_AS_WRITTEN = new Set(["ENOENT", "ENOTDIR", "ENAMETOOLONG"]);

/** A path the check cannot follow exactly (a link loop, an unreadable folder): the call asks. */
class UnresolvablePathError extends Error {}

/** A path under a folder without collapsing `..` (the kernel resolves it after links). */
function under(folder: string, path: string): string {
  const p = toSlash(path);
  return p.startsWith("/") || isWinDrive(p) ? p : `${toSlash(folder).replace(/\/+$/u, "")}/${p}`;
}

const MAX_RESOLVED_WORDS = 64;

function expandHome(word: string, home: string): string {
  const h = toSlash(home);
  return word === "~" ? h : word.startsWith("~/") || word.startsWith("~\\") ? `${h}/${toSlash(word.slice(2))}` : word;
}

/** Commands that walk a folder tree. */
const RECURSIVE_COMMANDS = new Set(["find", "fd", "fdfind", "rg", "ag", "du", "tar", "zip", "rsync", "tree"]);
/** Commands that walk a folder tree with `-r`, `-R` or `--recursive` (`cp` also with `-a`). */
const RECURSIVE_WITH_FLAG = new Set(["grep", "egrep", "fgrep", "ls", "cp", "chmod", "chown", "chgrp", "rm", "scp"]);
const GLOB = /[*?[{]/u;
/** Bounds of a glob walk; beyond them the call asks. */
const MAX_GLOB_LINKS = 256;
const MAX_GLOB_FRONTIER = 4_096;

function isRecursive(words: readonly string[]): boolean {
  const names = words.map((word) => basename(word));
  if (names.some((name) => RECURSIVE_COMMANDS.has(name))) return true;
  if (!names.some((name) => RECURSIVE_WITH_FLAG.has(name))) return false;
  const cp = names.includes("cp");
  return words.some(
    (word) => word === "--recursive" || /^-[A-Za-z]*[rR][A-Za-z]*$/u.test(word) || (cp && /^-[A-Za-z]*a[A-Za-z]*$/u.test(word)),
  );
}

/** `$HOME` and `$PWD` replaced; undefined when another variable or a substitution is left. */
function substitute(word: string, cwd: string, home: string): string | undefined {
  const out = word.replace(/\$\{?home\}?(?![a-z0-9_])/giu, toSlash(home)).replace(/\$\{?pwd\}?(?![a-z0-9_])/giu, toSlash(cwd));
  return out.includes("$") ? undefined : out;
}

/**
 * Path words of shell text resolved against the working folder, which is followed across `cd`
 * (links resolved, such as a symlinked folder in the repository; globs expanded through links):
 * true when one lands in `~/.orvlet`, or the scope cannot be resolved while it could hold it: a
 * working folder or a recursive operation's root that is `~/.orvlet` or one of its ancestors (the
 * home folder, `/Users`, `/`), a `cd` to an unresolvable target, or a path built from a variable.
 */
export async function shellPathsReachOrvletFolder(
  text: string,
  workingDirectory: string,
  home: string = homedir(),
  toolName = "Bash",
): Promise<boolean> {
  try {
    return await pathsReachOrvletFolder(text, workingDirectory, home, toolName);
  } catch (error) {
    if (error instanceof UnresolvablePathError) return true;
    throw error;
  }
}

/** Any word that changes the working folder. */
const DIRECTORY_CHANGE = /(?:^|[^\w./$-])(?:cd|pushd|popd|chdir)(?=$|[\s;&|)<>])/u;
/** Shell constructs inside which a `cd` cannot be followed exactly. */
const COMPOUND =
  /[{}()`]|\$\(|(?:^|[\s;&|])(?:if|then|else|elif|fi|for|while|until|do|done|case|esac|function|select|eval|exec|time|coproc)(?=$|[\s;&|])|(?:^|[\s;&|])!(?=\s)/u;
/** Commands that create a symbolic link. */
const LINK_COMMANDS = new Set(["ln", "cp", "mklink"]);

type DirectoryChange = { kind: "follow"; physical: boolean; target: string } | { kind: "unknown" };

/**
 * A `cd` the check can follow exactly: the whole simple command is `cd` (also `builtin cd` or
 * `command cd`) with `-L`/`-P` options (the last one wins) and exactly one target that is not `-`,
 * `~user`, a variable or a glob; a plain name is followed only for the Bash tool, which clears
 * `CDPATH`. Anything else is unknown.
 */
function parseDirectoryChange(segment: string, toolName: string): DirectoryChange {
  const words = segment.trim().split(/\s+/u).filter(Boolean);
  let index = words[0] === "builtin" || words[0] === "command" ? 1 : 0;
  if (words[index] !== "cd") return { kind: "unknown" };
  index += 1;
  let physical = false;
  for (; index < words.length; index += 1) {
    const word = words[index]!;
    if (word === "--") {
      index += 1;
      break;
    }
    if (!word.startsWith("-") || word === "-") break;
    if (!/^-[LPe@]+$/u.test(word)) return { kind: "unknown" };
    for (const flag of word.slice(1)) {
      if (flag === "L") physical = false;
      if (flag === "P") physical = true;
    }
  }
  const rest = words.slice(index);
  if (rest.length !== 1) return { kind: "unknown" };
  const target = rest[0]!;
  if (target === "-" || /^~[^/]/u.test(target) || target.includes("$") || GLOB.test(target)) return { kind: "unknown" };
  // CDPATH applies to any target that does not start with `/`, `~`, or a `.`/`..` component.
  const plainName = !/^(?:\/|[A-Za-z]:\/|~|\.{1,2}(?:\/|$))/u.test(target);
  if (plainName && toolName !== "Bash") return { kind: "unknown" };
  return { kind: "follow", physical, target };
}

async function pathsReachOrvletFolder(text: string, workingDirectory: string, home: string, toolName: string): Promise<boolean> {
  const orvlet = await realOrParent(join(home, ".orvlet"));
  const realHome = await realOrParent(home);
  // `~/.orvlet` itself or a folder above it (whose tree holds it).
  const holds = (path: string) => isInside(orvlet, path);
  const normalized = normalizeCase(text);
  // CDPATH changes where `cd` goes; the check does not follow it.
  if (/cdpath/iu.test(normalized)) return true;
  // The shell's logical working folder (the Bash tool sets PWD to it) and the kernel's.
  let logical = resolve(workingDirectory);
  let cwd: string | undefined = await realOrParent(workingDirectory);
  let cwdHolds = holds(cwd) || holds(await realOrParent(logical));
  const compound = COMPOUND.test(normalized);
  // Names of links created earlier in this command: later paths through them ask.
  const linkNames = new Set<string>();
  let resolved = 0;
  for (const command of normalized.split(/&&|\|\||;|\n/u)) {
    const words = command.split(/[\s<>()`=|&]+/u).filter(Boolean);
    if (words.length === 0) continue;
    // After a `cd` whose target is unknown, any further command could run in `~/.orvlet` or above.
    if (cwd === undefined) return true;
    if (words.some((word) => word.split("/").some((part) => linkNames.has(part)))) return true;
    if (DIRECTORY_CHANGE.test(command)) {
      // A directory change the check cannot follow exactly (a prefix, a compound statement, a
      // function, pushd/popd, a pipeline or background job): every later path asks.
      // Inside a compound statement, a pipeline or a background job other commands share the text
      // with the `cd`: ask at once.
      if (compound || /[|&]/u.test(command)) return true;
      const change = parseDirectoryChange(command, toolName);
      if (change.kind === "unknown") {
        cwd = undefined;
        continue;
      }
      const path = expandHome(change.target, home);
      // Physical: the kernel from the physical folder. Logical: `..` collapsed from the logical
      // folder (and from the physical one, in case the shell's PWD is physical). All must agree.
      const physicalTarget = await realOrParent(under(cwd, path));
      const candidates: string[] = change.physical
        ? [physicalTarget]
        : [await realOrParent(resolve(logical, path)), await realOrParent(resolve(cwd, path)), physicalTarget];
      if (candidates.some((candidate) => isInside(candidate, orvlet))) return true;
      if (candidates.some((candidate) => foldPath(candidate) !== foldPath(candidates[0]!))) {
        cwd = undefined;
        continue;
      }
      const next = candidates[0]!;
      cwd = next;
      logical = change.physical ? next : resolve(logical, path);
      cwdHolds = holds(next) || holds(await realOrParent(logical));
      continue;
    }
    // `ln -s`, `cp -s` and `mklink` create links: later paths through their names ask.
    const linkAt = words.findIndex((word) => LINK_COMMANDS.has(basename(word)));
    if (
      linkAt >= 0 &&
      (basename(words[linkAt]!) === "mklink" ||
        words.slice(linkAt + 1).some((word) => /^-[A-Za-z]*s[A-Za-z]*$/u.test(word) || word === "--symbolic" || word === "--symbolic-link"))
    ) {
      for (const word of words.slice(linkAt + 1)) {
        if (word.startsWith("-")) continue;
        for (const part of word.split("/")) if (part && part !== "." && part !== "..") linkNames.add(part);
        linkNames.add(word.replace(/\/+$/u, ""));
      }
    }
    const recursive = isRecursive(words);
    // A tree walk from a working folder that holds `~/.orvlet` (fd with no pattern, find, rg ...).
    if (recursive && cwdHolds) return true;
    for (const raw of words) {
      if (raw.startsWith("-") || resolved >= MAX_RESOLVED_WORDS) continue;
      const word = substitute(raw, cwd, home);
      if (word === undefined) {
        // A path built from a variable could lead anywhere.
        if (raw.includes("/") || recursive) return true;
        continue;
      }
      resolved += 1;
      const relative = !isAbsolute(word) && !isWinDrive(word) && !word.startsWith("~");
      // `.`, a dot path or a glob in a working folder that holds `~/.orvlet`.
      if (cwdHolds && relative && (word.startsWith(".") || GLOB.test(word))) return true;
      const wildcard = word.search(GLOB);
      if (wildcard < 0) {
        const real = await realOrParent(under(cwd, expandHome(word, home)));
        if (isInside(real, orvlet) || (recursive && holds(real))) return true;
        continue;
      }
      // A glob: resolve the fixed part before the first wildcard through links, then expand it.
      const fixed = word.slice(0, wildcard);
      const slash = fixed.lastIndexOf("/");
      const base = slash >= 0 ? fixed.slice(0, slash) || "/" : ".";
      const rest = slash >= 0 ? word.slice(slash + 1) : word;
      const realBase = await realOrParent(under(cwd, expandHome(base, home)));
      if (isInside(realBase, orvlet) || (recursive && holds(realBase))) return true;
      const firstSegment = rest.split("/")[0] ?? "";
      if (foldPath(realBase) === foldPath(realHome) && globMatches(firstSegment, ".orvlet")) return true;
      if (await globReaches(realBase, rest.split("/"), recursive, orvlet, holds)) return true;
    }
  }
  return false;
}

/**
 * Expands a glob from a real folder, following links: true when a match lands in `~/.orvlet`, or
 * (for a recursive operation) is a folder that holds it, or when the walk is too large to follow.
 */
async function globReaches(
  base: string,
  segments: readonly string[],
  recursive: boolean,
  orvlet: string,
  holds: (path: string) => boolean,
): Promise<boolean> {
  let frontier = [base];
  let links = 0;
  for (const [index, segment] of segments.entries()) {
    if (!segment) continue;
    const last = index === segments.length - 1;
    const next: string[] = [];
    for (const folder of frontier) {
      if (!GLOB.test(segment)) {
        const real = await realOrParent(`${folder}/${segment}`);
        if (isInside(real, orvlet) || (recursive && last && holds(real))) return true;
        next.push(real);
        continue;
      }
      const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!globMatches(segment, entry.name)) continue;
        let real = toSlash(join(folder, entry.name));
        if (entry.isSymbolicLink()) {
          links += 1;
          if (links > MAX_GLOB_LINKS) return true;
          real = await realOrParent(real);
        }
        if (isInside(real, orvlet) || ((recursive || !last) && holds(real))) return true;
        next.push(real);
      }
    }
    if (next.length > MAX_GLOB_FRONTIER) return true;
    frontier = next;
    if (frontier.length === 0) return false;
  }
  return false;
}

function isInside(path: string, folder: string): boolean {
  const p = foldPath(toSlash(path)).replace(/\/+$/u, "") || "/";
  const f = foldPath(toSlash(folder)).replace(/\/+$/u, "") || "/";
  // A bare `/` on Windows is the current drive's root (or the MSYS root): it may hold any drive path.
  return f === "/" ? p.startsWith("/") || isWinDrive(`${p}/`) : p === f || p.startsWith(`${f}/`);
}

/** Quotes and escape backslashes removed, keeping Windows drive/relative separators intact. */
function normalizeCase(text: string): string {
  const winSlashed = text.replace(/(?:[A-Za-z]:|~|\.{1,2})(?:\\[^\s"'`;&|<>()]*)+/gu, (m) => toSlash(m));
  return winSlashed.replace(/["'\\]/gu, "");
}

async function protectedTargets(home: string): Promise<string[]> {
  const folder = toSlash(join(home, ".orvlet", "cli"));
  const real = await realOrParent(folder).catch(() => folder);
  return [...new Set([folder, real])].flatMap((base) => [base, ...PROTECTED_FILE_NAMES.map((name) => `${base}/${name}`)]);
}

/** The prompt reason when the call may touch a protected reviewer file, else undefined. */
export async function protectedReviewerFileReason(
  toolName: string,
  input: unknown,
  workingDirectory: string,
  home: string = homedir(),
): Promise<string | undefined> {
  const record = typeof input === "object" && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const all = strings(input);
  // Any input that names a reviewer file by name, whatever the tool.
  if (all.some((value) => PROTECTED_FILE_NAMES.some((name) => normalize(value).includes(name)))) {
    return PROTECTED_REVIEWER_FILE_REASON;
  }
  for (const field of SHELL_TOOLS[toolName] ?? []) {
    const value = record[field];
    if (typeof value !== "string") continue;
    if (shellTextMayTouchReviewerFiles(value)) return PROTECTED_REVIEWER_FILE_REASON;
    if (await shellPathsReachOrvletFolder(value, workingDirectory, home, toolName)) return PROTECTED_REVIEWER_FILE_REASON;
  }
  const paths = toolName === "edit_files_batch" ? batchEditPaths(input) : FILE_WRITE_TOOLS[toolName]?.map((key) => record[key]);
  if (paths) {
    const toComparable = (rawPath: string) => foldPath(toSlash(rawPath)).replace(/\/+$/u, "");
    const comparableTargets = (await protectedTargets(home)).map(toComparable);
    for (const value of paths) {
      if (typeof value !== "string" || !value.trim()) continue;
      const expanded = expandHome(value, home);
      const absolute = isAbsolute(expanded) || isWinDrive(expanded) ? expanded : under(workingDirectory, expanded);
      let reals: string[];
      try {
        reals = [await realOrParent(absolute), await realOrParent(resolve(absolute))];
      } catch (error) {
        if (error instanceof UnresolvablePathError) return PROTECTED_REVIEWER_FILE_REASON;
        throw error;
      }
      const normAbsolute = toComparable(absolute);
      for (const real of reals) {
        const normReal = toComparable(real);
        if (
          comparableTargets.includes(normReal) ||
          comparableTargets.includes(normAbsolute) ||
          comparableTargets.some(
            (target) =>
              (normReal.startsWith(`${target}/`) || normAbsolute.startsWith(`${target}/`)) && target.endsWith("/cli"),
          )
        ) {
          return PROTECTED_REVIEWER_FILE_REASON;
        }
      }
    }
  }
  return undefined;
}
