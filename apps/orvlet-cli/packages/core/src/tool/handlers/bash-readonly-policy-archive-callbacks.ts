import { isUnsafeWindowsUncPath } from "./bash-readonly-policy-argv-io.js";
import { OPTION_PATTERN } from "./bash-readonly-policy-flags-text.js";

const UNZIP_VALUE_FLAGS = new Set(["I", "O"]);
const UNZIP_LIST_MODE_FLAGS = new Set(["l", "t", "v"]);
// Info-ZIP parses option characters directly: beyond letters, `-` (negates the next flag), `:`, `^`, `$`, `/`
// are also option characters, whereas generic OPTION_PATTERN only checks words starting with `-[A-Za-z0-9_-]`
// (so `-:-l` would look positional). Validate every `-`-prefixed Info-ZIP word strictly against the character
// allowlist (with charset values allowed after -O/-I), rejecting bare `-`, `--`, and any other characters.
const UNZIP_OPTION_WORD = /^-(?=.)[Clqtv]*(?:[IO].*)?$/s;
const ZIPINFO_OPTION_WORD = /^-(?=.)[12CThlmstvz]*(?:[IO].*)?$/s;

function infoZipOptionsAreDangerous(args: readonly string[], optionWord: RegExp): boolean {
  return args.some((arg) => arg.startsWith("-") && !optionWord.test(arg));
}

export function zipinfoCommandIsDangerous(_commandText: string, args: readonly string[]): boolean {
  return infoZipOptionsAreDangerous(args, ZIPINFO_OPTION_WORD);
}

export function unzipCommandIsDangerous(_commandText: string, args: readonly string[]): boolean {
  if (infoZipOptionsAreDangerous(args, UNZIP_OPTION_WORD)) return true;
  // Without -l/-v/-t, unzip extracts files; values attached to -O/-I (e.g. -Olatin1) must not be scanned as flags.
  let hasListMode = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (!arg.startsWith("-") || arg.length < 2) continue;
    for (let offset = 1; offset < arg.length; offset += 1) {
      const flag = arg[offset] ?? "";
      if (UNZIP_VALUE_FLAGS.has(flag)) {
        if (offset === arg.length - 1) {
          if (index + 1 >= args.length) return true;
          index += 1;
        }
        break;
      }
      if (UNZIP_LIST_MODE_FLAGS.has(flag)) hasListMode = true;
    }
  }
  return !hasListMode;
}

const XXD_VALUE_FLAGS = new Set([
  "-c",
  "-cols",
  "-g",
  "-groupsize",
  "-l",
  "-len",
  "-o",
  "-s",
  "-seek",
]);

export function xxdCommandIsDangerous(_commandText: string, args: readonly string[]): boolean {
  // xxd stops parsing options after the first input filename and treats the next argument as an output file,
  // so at most one positional argument is permitted.
  let positionals = 0;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (positionals > 0) return true;
    if (arg === "--") return args.length - index - 1 > 1;
    if (arg.startsWith("-") && arg !== "-") {
      // Generic flag checking skips non-alphanumeric second characters like `-:`, which xxd parses; reject them here.
      if (!OPTION_PATTERN.test(arg)) return true;
      if (XXD_VALUE_FLAGS.has(arg)) index += 1;
      continue;
    }
    positionals += 1;
  }
  return false;
}

const TAR_NO_VALUE_SHORT_FLAGS = new Set(["J", "j", "t", "v", "z"]);
const TAR_NO_VALUE_LONG_FLAGS = new Set([
  "--bzip2",
  "--force-local",
  "--full-time",
  "--gunzip",
  "--gzip",
  "--list",
  "--no-wildcards",
  "--numeric-owner",
  "--ungzip",
  "--utc",
  "--verbose",
  "--wildcards",
  "--xz",
  "--zstd",
]);
const TAR_VALUE_LONG_FLAGS = new Set(["--exclude", "--file"]);

interface TarListState {
  archives: string[];
  list: boolean;
}

export function tarCommandIsDangerous(_commandText: string, args: readonly string[]): boolean {
  // Strict allowlist for list mode (-t/--list) or standalone --version/--help.
  // Blocks extraction/creation and ALL program-executing GNU tar options (--to-command,
  // --checkpoint-action, --rsh-command, --rmt-command, --use-compress-program, -I, -F,
  // --info-script, --new-volume-script, -T/--files-from, -X/--exclude-from, abbreviated long options).
  // Also unconditionally rejects GNU `host:path` rsh archive specs (colon before any `/`),
  // even when `--force-local` is supplied (closing POSIXLY_CORRECT / BSD-tar bypasses).
  if (args.length === 1 && (args[0] === "--version" || args[0] === "--help")) return false;
  const state: TarListState = { archives: [], list: false };
  let index = 0;
  const first = args[0] ?? "";
  if (/^[A-Za-z]+$/.test(first)) {
    // Old-style clustered flags (`tar tzf a.tgz`): option letters without a leading `-` consume subsequent args in order.
    index = 1;
    for (const flag of first) {
      if (TAR_NO_VALUE_SHORT_FLAGS.has(flag)) {
        markTarFlag(state, `-${flag}`);
        continue;
      }
      if (flag !== "f" || !acceptTarArchive(state, args[index])) return true;
      index += 1;
    }
  }
  for (; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--") break;
    if (arg.startsWith("--")) {
      const equalsIndex = arg.indexOf("=");
      const name = equalsIndex < 0 ? arg : arg.slice(0, equalsIndex);
      if (equalsIndex < 0 && TAR_NO_VALUE_LONG_FLAGS.has(name)) {
        markTarFlag(state, name);
        continue;
      }
      if (!TAR_VALUE_LONG_FLAGS.has(name)) return true;
      let value = arg.slice(equalsIndex + 1);
      if (equalsIndex < 0) {
        index += 1;
        value = args[index] ?? "";
        if (index >= args.length) return true;
      }
      if (name === "--file") {
        if (!acceptTarArchive(state, value)) return true;
      } else if (value === "" || value.startsWith("-")) {
        return true;
      }
      continue;
    }
    if (!arg.startsWith("-") || arg.length < 2) continue;
    for (let offset = 1; offset < arg.length; offset += 1) {
      const flag = arg[offset] ?? "";
      if (TAR_NO_VALUE_SHORT_FLAGS.has(flag)) {
        markTarFlag(state, `-${flag}`);
        continue;
      }
      if (flag !== "f") return true;
      const attached = arg.slice(offset + 1);
      if (!attached) index += 1;
      if (!acceptTarArchive(state, attached || args[index])) return true;
      break;
    }
  }
  return !state.list || state.archives.length === 0;
}

function markTarFlag(state: TarListState, flag: string): void {
  if (flag === "-t" || flag === "--list") state.list = true;
}

function hasRemoteTarColonSyntax(archive: string): boolean {
  const colonIndex = archive.indexOf(":");
  if (colonIndex < 0) return false;
  const slashIndex = archive.indexOf("/");
  return slashIndex < 0 || colonIndex < slashIndex;
}

function acceptTarArchive(state: TarListState, value: string | undefined): boolean {
  if (value === undefined || value === "" || (value.startsWith("-") && value !== "-")) return false;
  if (isUnsafeWindowsUncPath(value)) return false;
  if (hasRemoteTarColonSyntax(value)) return false;
  state.archives.push(value);
  return true;
}
