// The shell part of the private-state deny (specs/tool-approvals.md, "Orvlet's private state"). The
// raw command line is scanned word by word, so quoting, backslashes, globs, braces, variables and
// `~` forms cannot hide a path into Orvlet's storage. Pure: no I/O; symbolic links of the literal
// paths it returns are checked by the caller.

import { dirname, resolve } from "node:path";
import { isOrvletPrivateStatePath } from "@orvlet/shared";

export interface ShellScanContext {
  home: string | undefined;
  cwd: string;
  /** Orvlet's storage roots (absolute). */
  roots: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
  /** Private folders outside the storage roots (the MCP bridge folder). */
  privateFolders?: readonly string[];
}

export interface ShellScanResult {
  /** Words that name or could expand into a private path or a protected folder. */
  denied: string[];
  /** Absolute literal paths the command names, to be resolved for symbolic links. */
  literalPaths: string[];
}

/** Commands that copy, move or archive whole folders. */
const COPY_COMMANDS = new Set(["tar", "bsdtar", "gtar", "rsync", "cp", "mv", "scp", "zip", "7z", "cpio", "pax", "ditto"]);
/** `find` actions that run, delete or write (listing is allowed). */
const FIND_ACTIONS = /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/u;

/** Whether an option makes this command work on whole folders (specs/tool-approvals.md). */
function makesRecursive(command: string, option: string): boolean {
  switch (command) {
    case "ls":
    case "chmod":
    case "chown":
      return /^-[A-Za-z]*R/u.test(option);
    case "grep":
    case "egrep":
    case "fgrep":
    case "rm":
      return /^-[A-Za-z]*[rR]/u.test(option) || option === "--recursive";
    case "rg":
      return option === "--hidden" || option === "--no-ignore-dot" || /^-u{2,3}$/u.test(option);
    case "find":
      return FIND_ACTIONS.test(option);
    default:
      return false;
  }
}

/** Words that run the next word as the command. */
const PREFIX_COMMANDS = new Set(["sudo", "env", "command", "builtin", "exec", "nohup", "time", "nice", "xargs", "doas"]);
const OPERATORS = new Set([";", "&", "|", "(", ")", "<", ">", "\n", "`"]);
const META = /[*?[{$`]/u;

interface Token {
  text: string;
  operator: boolean;
}

/** Splits the command into words (quotes and backslashes removed) and operators. */
function tokenize(command: string): Token[] {
  const tokens: Token[] = [];
  let word = "";
  let started = false;
  let quote: "'" | '"' | undefined;
  const flush = () => {
    if (started) tokens.push({ text: word, operator: false });
    word = "";
    started = false;
  };
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (quote) {
      if (char === quote) quote = undefined;
      else if (char === "\\" && quote === '"' && index + 1 < command.length) word += command[(index += 1)]!;
      else word += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      started = true;
      continue;
    }
    if (char === "\\") {
      if (index + 1 < command.length && command[index + 1] !== "\n") word += command[index + 1]!;
      index += 1;
      started = true;
      continue;
    }
    if (/\s/u.test(char) && char !== "\n") {
      flush();
      continue;
    }
    if (OPERATORS.has(char)) {
      flush();
      tokens.push({ text: char, operator: true });
      continue;
    }
    word += char;
    started = true;
  }
  flush();
  return tokens;
}

function expandHome(word: string, home: string | undefined): string {
  if (!home) return word;
  if (word === "~") return home;
  if (word.startsWith("~/")) return `${home}${word.slice(1)}`;
  return word;
}

function substitute(word: string, variables: ReadonlyMap<string, string>, env: ShellScanContext["env"]): string {
  let current = word;
  for (let pass = 0; pass < 3 && current.includes("$"); pass += 1) {
    current = current.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/gu, (match, braced: string, bare: string) => {
      const name = braced ?? bare;
      const value = variables.get(name) ?? env[name];
      return value === undefined ? match : value;
    });
  }
  return current;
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

export function scanShellCommand(command: string, context: ShellScanContext): ShellScanResult {
  // Comparisons ignore case (APFS is case-insensitive by default).
  const lower = (path: string) => path.toLowerCase();
  const roots = context.roots.map((root) => lower(resolve(root)));
  const innerFolders = new Set([
    ...roots.flatMap((root) => [root, `${root}/cli`, `${root}/cli/serve`, `${root}/v2`]),
    ...(context.privateFolders ?? []).map((folder) => lower(resolve(folder))),
  ]);
  const parentFolders = new Set([...innerFolders].flatMap((folder) => ancestorsOf(folder)));
  const privateFolders = (context.privateFolders ?? []).map((folder) => lower(resolve(folder)));
  const tokens = tokenize(command);
  const variables = new Map<string, string>();
  for (const token of tokens) {
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/su.exec(token.text);
    if (!token.operator && assignment) variables.set(assignment[1]!, expandHome(assignment[2]!, context.home));
  }
  const denied = new Set<string>();
  const literalPaths = new Set<string>();

  const leadsIntoStorage = (prefix: string): boolean => {
    const absolute = lower(resolve(context.cwd, expandHome(prefix, context.home)));
    return [...roots, ...privateFolders].some((root) => root.startsWith(absolute) || absolute === root || absolute.startsWith(`${root}/`));
  };

  /** `inner`: a folder change; `parents`: a copy, archive or recursive command. */
  const checkWord = (raw: string, scope: "none" | "inner" | "parents") => {
    if (raw.length === 0) return;
    const word = substitute(expandHome(raw, context.home), variables, context.env);
    const meta = META.exec(word);
    if (meta) {
      // The literal part before the first glob, brace, variable or substitution.
      if (leadsIntoStorage(word.slice(0, meta.index))) denied.add(raw);
      return;
    }
    const absolute = resolve(context.cwd, word);
    const folded = lower(absolute);
    const insidePrivateFolder = privateFolders.some((folder) => folded === folder || folded.startsWith(`${folder}/`));
    if (
      isOrvletPrivateStatePath(word, context.roots) ||
      isOrvletPrivateStatePath(absolute, context.roots) ||
      insidePrivateFolder ||
      innerFolders.has(folded)
    ) {
      denied.add(raw);
      return;
    }
    // A fragment of a storage root's name (`~/.orv`) can only serve to build the path.
    if (roots.some((root) => root.startsWith(folded) && root !== folded && root[folded.length] !== "/" && !folded.endsWith("/"))) {
      denied.add(raw);
      return;
    }
    if (scope === "parents" && (innerFolders.has(folded) || parentFolders.has(folded))) {
      denied.add(raw);
      return;
    }
    literalPaths.add(absolute);
  };

  let commandName: string | undefined;
  let recursive = false;
  let expectFolder = false;
  let words: string[] = [];
  const finish = () => {
    if (commandName !== undefined) {
      const changesFolder = commandName === "cd" || commandName === "pushd";
      const wholeFolders = COPY_COMMANDS.has(commandName) || recursive;
      const scope = changesFolder ? "inner" : wholeFolders ? "parents" : "none";
      // A search command's first word is its pattern; the pattern word is still checked by name.
      const searches = commandName === "grep" || commandName === "egrep" || commandName === "fgrep" || commandName === "rg";
      const paths = searches ? words.slice(1) : words;
      if (searches && words[0] !== undefined) checkWord(words[0], "none");
      // A recursive command without a path works on the current folder.
      const targets = wholeFolders && paths.length === 0 ? ["."] : paths;
      for (const word of targets) checkWord(word, scope);
    }
    commandName = undefined;
    recursive = false;
    words = [];
  };
  for (const token of tokens) {
    if (token.operator) {
      finish();
      continue;
    }
    const text = token.text;
    if (commandName === undefined) {
      if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(text)) {
        checkWord(text.slice(text.indexOf("=") + 1), "none");
        continue;
      }
      const name = text.split("/").at(-1) ?? text;
      if (PREFIX_COMMANDS.has(name)) {
        checkWord(text, "none");
        continue;
      }
      // The command word itself may be a path (`$(< ~/.orvlet/…)` leaves the path in this position).
      checkWord(text, "none");
      commandName = name;
      continue;
    }
    if (expectFolder) {
      expectFolder = false;
      checkWord(text, "inner");
      continue;
    }
    if (text === "-C" || text === "--directory" || text === "--cwd") {
      expectFolder = true;
      continue;
    }
    if (text.startsWith("--directory=") || text.startsWith("--cwd=")) {
      checkWord(text.slice(text.indexOf("=") + 1), "inner");
      continue;
    }
    if (/^-C./u.test(text)) {
      checkWord(text.slice(2), "inner");
      continue;
    }
    if (makesRecursive(commandName, text)) recursive = true;
    if (text.startsWith("-")) {
      // `--file=<path>` and attached short options (`-f<path>`, `-d@<path>`) may carry a path.
      const equals = text.indexOf("=");
      if (equals > 0) words.push(text.slice(equals + 1));
      else if (/^-[A-Za-z]@?[~/$.]/u.test(text)) words.push(text.slice(2).replace(/^@/u, ""));
      continue;
    }
    words.push(text);
  }
  finish();
  return { denied: [...denied], literalPaths: [...literalPaths] };
}
