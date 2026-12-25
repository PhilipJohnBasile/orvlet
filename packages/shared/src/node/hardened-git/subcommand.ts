// Mandatory per-subcommand flags and the read/write classification of a Git command line
// (specs/git-hardening.md, "Mandatory per-command flags"). Pure; no I/O.
import type { GitTrust } from "./policy.js";

/** Global options that take the next argument as their value. */
const GLOBAL_OPTIONS_WITH_VALUE = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--config-env", "--exec-path", "--list-cmds", "--attr-source"]);

/** Index of the subcommand in `args`, skipping Git's global options; -1 when there is none. */
export function subcommandIndex(args: readonly string[]): number {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (GLOBAL_OPTIONS_WITH_VALUE.has(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return index;
  }
  return -1;
}

const DIFF_FLAGS = ["--no-ext-diff", "--no-textconv"];
const SIGNATURE_FLAG = "--no-show-signature";
const IGNORE_SUBMODULES = "--ignore-submodules=all";

export class HardenedGitRefusedError extends Error {
  readonly code = "GIT_HARDENING_REFUSED";
}

/** Caller options that would undo a mandatory flag (Git's last option wins) or move the repository. */
const OVERRIDING_OPTIONS = ["--ext-diff", "--textconv", "--show-signature", "--filters"];
const RELOCATING_GLOBALS = ["--git-dir", "--work-tree", "--exec-path", "--config-env", "--namespace", "--attr-source", "--super-prefix"];

/**
 * Subcommand options that run a program named on the command line. Orvlet never passes them, so one
 * here came from a value a client, tool, model or repository supplied in an argument slot
 * (specs/git-hardening.md, "Refs from outside").
 */
const EXECUTING_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  fetch: ["--upload-pack"], pull: ["--upload-pack"], "ls-remote": ["--upload-pack", "-u"],
  clone: ["--upload-pack", "-u", "--template", "-c", "--config"], push: ["--receive-pack", "--exec"],
  archive: ["--exec"], "fetch-pack": ["--upload-pack", "--exec"], "send-pack": ["--receive-pack", "--exec"],
  init: ["--template"], grep: ["-O", "--open-files-in-pager"], rebase: ["--exec", "-x"], difftool: ["-x", "--extcmd"],
  // Not a program, but a write to any file Git can reach.
  diff: ["--output"], log: ["--output"], show: ["--output"], "diff-tree": ["--output"], "diff-index": ["--output"],
  "diff-files": ["--output"], whatchanged: ["--output"],
};

function isExecutingOption(subcommand: string, arg: string): boolean {
  // `--template=` (empty) is how Orvlet itself asks for no templates.
  if (arg === "--template=") return false;
  return (EXECUTING_OPTIONS[subcommand] ?? []).some((option) =>
    arg === option || arg.startsWith(`${option}=`) || (option.length === 2 && !option.startsWith("--") && arg.startsWith(option) && arg.length > 2));
}

function refuseOverridingOptions(args: readonly string[], subcommandAt: number): void {
  for (let index = 0; index < subcommandAt; index += 1) {
    const arg = args[index]!;
    if (RELOCATING_GLOBALS.some((option) => arg === option || arg.startsWith(`${option}=`))) {
      throw new HardenedGitRefusedError(`Git was not run: ${arg.split("=")[0]} would bypass the configuration scan; pass the location in the environment instead.`);
    }
  }
  const rest = args.slice(subcommandAt + 1);
  const separator = rest.findIndex((arg) => arg === "--" || arg === "--end-of-options");
  const options = separator < 0 ? rest : rest.slice(0, separator);
  const subcommand = args[subcommandAt]!;
  for (const arg of options) {
    if (OVERRIDING_OPTIONS.includes(arg)) throw new HardenedGitRefusedError(`Git was not run: ${arg} would run a program the repository names.`);
    if (isExecutingOption(subcommand, arg)) {
      throw new HardenedGitRefusedError(`Git was not run: ${arg.split("=")[0]} would run a program or write a file named on the command line.`);
    }
  }
}

/** Flags inserted right after the subcommand (or after `stash show` / `reflog show`). */
function flagsFor(subcommand: string, rest: readonly string[], ignoreSubmodules: boolean): { flags: string[]; after: number } {
  switch (subcommand) {
    case "diff":
      return { flags: [...DIFF_FLAGS, SIGNATURE_FLAG, ...(ignoreSubmodules ? [IGNORE_SUBMODULES] : [])], after: 0 };
    case "log":
    case "show":
    case "whatchanged":
      return { flags: [...DIFF_FLAGS, SIGNATURE_FLAG], after: 0 };
    case "diff-index":
    case "diff-files":
      return { flags: [...DIFF_FLAGS, ...(ignoreSubmodules ? [IGNORE_SUBMODULES] : [])], after: 0 };
    case "diff-tree":
    case "format-patch":
      return { flags: [...DIFF_FLAGS], after: 0 };
    case "blame":
    case "annotate":
    case "grep":
      return { flags: ["--no-textconv"], after: 0 };
    case "hash-object":
      return { flags: rest.some((arg) => arg === "--path" || arg.startsWith("--path=")) ? [] : ["--no-filters"], after: 0 };
    case "status":
      return { flags: ignoreSubmodules ? [IGNORE_SUBMODULES] : [], after: 0 };
    case "stash":
      return rest[0] === "show" ? { flags: [...DIFF_FLAGS], after: 1 } : { flags: [], after: 0 };
    case "reflog":
      if (rest[0] === "show") return { flags: [SIGNATURE_FLAG], after: 1 };
      return rest[0] === undefined || rest[0].startsWith("-") ? { flags: [SIGNATURE_FLAG], after: 0 } : { flags: [], after: 0 };
    default:
      return { flags: [], after: 0 };
  }
}

/**
 * Inserts the mandatory flags of the subcommand. Refuses `cat-file --textconv` / `--filters`, which
 * run repository-named programs.
 */
export function injectSubcommandFlags(args: readonly string[], options: { trust: GitTrust; ignoreSubmodules?: boolean }): string[] {
  const index = subcommandIndex(args);
  if (index < 0) return [...args];
  const subcommand = args[index]!;
  const rest = args.slice(index + 1);
  if (subcommand === "cat-file" && rest.some((arg) => arg === "--textconv" || arg === "--filters")) {
    throw new HardenedGitRefusedError("Git was not run: cat-file with --textconv or --filters runs programs the repository names.");
  }
  refuseOverridingOptions(args, index);
  const { flags, after } = flagsFor(subcommand, rest, options.ignoreSubmodules === true);
  const missing = flags.filter((flag) => !rest.includes(flag));
  if (missing.length === 0) return [...args];
  const insertAt = index + 1 + after;
  return [...args.slice(0, insertAt), ...missing, ...args.slice(insertAt)];
}

const READ_SUBCOMMANDS = new Set([
  "rev-parse", "rev-list", "log", "show", "diff", "diff-tree", "diff-index", "diff-files", "status",
  "ls-files", "ls-tree", "ls-remote", "cat-file", "check-ignore", "check-attr", "check-ref-format",
  "for-each-ref", "show-ref", "merge-base", "blame", "annotate", "grep", "describe", "name-rev",
  "whatchanged", "shortlog", "cherry", "count-objects", "var", "version", "help", "range-diff",
  "format-patch", "merge-tree", "verify-commit", "verify-tag", "get-tar-commit-id", "hash-object",
  "check-mailmap", "fsck",
]);

/** Subcommands whose first argument decides whether they only read. */
function readsByAction(subcommand: string, rest: readonly string[]): boolean | null {
  const first = rest.find((arg) => !arg.startsWith("-"));
  const flags = rest.filter((arg) => arg.startsWith("-"));
  switch (subcommand) {
    case "stash":
      return first === "list" || first === "show";
    case "worktree":
      return first === "list";
    case "reflog":
      return first === undefined || first === "show" || first === "exists";
    case "remote":
      return first === undefined || first === "show" || first === "get-url";
    case "submodule":
      // `foreach` runs a command in every submodule: never a read.
      return first === undefined || first === "status" || first === "summary";
    case "lfs":
      return ["ls-files", "status", "env", "version", "track", "locks", "fsck"].includes(first ?? "") && !(first === "track" && rest.length > 1);
    case "notes":
      return first === undefined || first === "list" || first === "show";
    case "config":
      return flags.some((flag) => ["--get", "--get-all", "--get-regexp", "--list", "-l", "--get-urlmatch", "--show-origin"].includes(flag)) || first === "get" || first === "list";
    case "branch":
    case "tag":
      return rest.length === 0 || flags.some((flag) => ["--list", "-l", "--show-current", "--contains", "--merged", "--no-merged", "--points-at", "-v", "-vv", "--format"].includes(flag) || flag.startsWith("--format="));
    case "merge-file":
      return flags.includes("-p") || flags.includes("--stdout");
    case "symbolic-ref":
      return rest.filter((arg) => !arg.startsWith("-")).length <= 1;
    default:
      return null;
  }
}

/**
 * Whether a command line only reads the repository. Used by user-initiated services to run their
 * reads at `read` and their changes at `user-action`. Unknown subcommands count as changes.
 */
export function isReadOnlyGitCommand(args: readonly string[]): boolean {
  const index = subcommandIndex(args);
  if (index < 0) return true;
  const subcommand = args[index]!;
  const rest = args.slice(index + 1);
  const byAction = readsByAction(subcommand, rest);
  if (byAction !== null) return byAction;
  return READ_SUBCOMMANDS.has(subcommand);
}
