// Plugins suggested for the current folder (specs/plugin-recommendations.md, "Suggested for this
// folder", row 1893). A marketplace entry may declare relevance signals:
//   "relevance": { "filePatterns": ["**/*.tf", "Dockerfile"], "cliTools": ["terraform"] }
// The signals are matched against the workspace folder on this machine: file patterns against its
// file names (a bounded walk) and CLI tools against the commands the project itself runs (package
// scripts, Makefile and justfile recipes, CI workflow steps, Dockerfile RUN lines). Nothing is
// executed or sent anywhere; the workspace's file contents are not stored.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";

export interface PluginRelevance {
  filePatterns: string[];
  cliTools: string[];
}

export interface WorkspaceSignals {
  /** Paths relative to the workspace folder, with `/` separators. */
  files: string[];
  /** Executable names the project's own scripts invoke, lower case. */
  tools: Set<string>;
}

const MAX_SIGNALS = 20;
const MAX_SIGNAL_CHARS = 200;
const MAX_FILES = 4_000;
const MAX_DEPTH = 5;
const MAX_TEXT_BYTES = 256 * 1024;
const SKIPPED_DIRECTORIES = new Set([
  "node_modules", ".git", "dist", "build", "out", "target", "vendor", ".venv", "venv", "__pycache__",
  ".next", ".turbo", ".cache", "coverage", "Pods", ".gradle", ".idea",
]);
/** Words that start a shell line without being a tool of their own. */
const SHELL_WORDS = new Set([
  "cd", "echo", "export", "set", "if", "then", "else", "fi", "for", "do", "done", "while", "case", "esac",
  "exit", "return", "test", "true", "false", "source", "unset", "printf", "read", "shift", "wait", "trap",
]);

function cleanList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0 && item.length <= MAX_SIGNAL_CHARS && !/[\0-\x1f]/u.test(item))
    .slice(0, MAX_SIGNALS);
}

/** Reads `relevance` from a marketplace entry; undefined when it declares no usable signal. */
export function parsePluginRelevance(raw: unknown): PluginRelevance | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const filePatterns = cleanList(source.filePatterns ?? source.files);
  const cliTools = cleanList(source.cliTools ?? source.tools).map((tool) => tool.toLowerCase());
  return filePatterns.length + cliTools.length > 0 ? { filePatterns, cliTools } : undefined;
}

function globToRegExp(pattern: string): RegExp {
  let out = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        index += 1;
        if (pattern[index + 1] === "/") {
          index += 1;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (char === "?") {
      out += "[^/]";
    } else {
      out += char.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
    }
  }
  return new RegExp(`^${out}$`, "u");
}

function matchesPattern(pattern: string, files: readonly string[]): boolean {
  const regex = globToRegExp(pattern);
  // A pattern without a slash names a file anywhere in the folder.
  const anywhere = !pattern.includes("/");
  return files.some((file) => regex.test(file) || (anywhere && regex.test(basename(file))));
}

function readText(path: string): string {
  try {
    if (statSync(path).size > MAX_TEXT_BYTES) return "";
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function firstWords(command: string): string[] {
  // Every simple command of a line: split on && || ; | and subshell openers, drop assignments.
  return command
    .split(/&&|\|\||;|\||\$\(|`|\(/u)
    .map((part) => part.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/u, ""))
    .map((part) => part.split(/\s+/u)[0] ?? "")
    .map((word) => basename(word.replace(/^["'@-]+/u, "")).toLowerCase())
    .filter((word) => /^[a-z0-9][a-z0-9._+-]*$/u.test(word) && !SHELL_WORDS.has(word));
}

function collectTools(root: string, files: readonly string[]): Set<string> {
  const tools = new Set<string>();
  const add = (command: string) => firstWords(command).forEach((word) => tools.add(word));
  const packageJson = readText(join(root, "package.json"));
  if (packageJson) {
    try {
      const scripts = (JSON.parse(packageJson) as { scripts?: Record<string, unknown> }).scripts ?? {};
      for (const value of Object.values(scripts)) if (typeof value === "string") add(value);
    } catch {
      // An invalid package.json simply adds no tools.
    }
  }
  for (const file of files) {
    const name = basename(file);
    if (file.split("/").length > 4) continue;
    if (/^(?:GNUmakefile|Makefile|makefile|justfile|Justfile)$/u.test(name)) {
      for (const line of readText(join(root, file)).split("\n")) {
        if (/^[\t ]+\S/u.test(line)) add(line);
      }
    } else if (name === "Dockerfile" || name.startsWith("Dockerfile.")) {
      for (const line of readText(join(root, file)).split("\n")) {
        const run = /^\s*RUN\s+(.+)$/iu.exec(line);
        if (run) add(run[1]!);
      }
    } else if (/^\.github\/workflows\/.+\.ya?ml$/u.test(file)) {
      for (const line of readText(join(root, file)).split("\n")) {
        const run = /^\s*-?\s*run:\s*(?:[|>][-+]?\s*)?(.*)$/u.exec(line);
        if (run?.[1]) add(run[1]);
      }
    }
  }
  return tools;
}

/** A bounded, synchronous look at the workspace folder; unreadable folders count as empty. */
export function scanWorkspaceSignals(root: string): WorkspaceSignals {
  const files: string[] = [];
  const walk = (directory: string, relative: string, depth: number): void => {
    if (files.length >= MAX_FILES || depth > MAX_DEPTH) return;
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= MAX_FILES) return;
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name) || (entry.name.startsWith(".") && entry.name !== ".github")) continue;
        walk(join(directory, entry.name), path, depth + 1);
      } else if (entry.isFile()) {
        files.push(path);
      }
    }
  };
  walk(root, "", 0);
  return { files, tools: collectTools(root, files) };
}

/** Why the plugin fits the folder: one short reason per matching signal; empty when none match. */
export function matchPluginRelevance(relevance: PluginRelevance, signals: WorkspaceSignals): string[] {
  const reasons: string[] = [];
  for (const pattern of relevance.filePatterns) {
    if (matchesPattern(pattern, signals.files)) reasons.push(`has files matching ${pattern}`);
  }
  for (const tool of relevance.cliTools) {
    if (signals.tools.has(tool)) reasons.push(`the project runs ${tool}`);
  }
  return reasons.slice(0, 8);
}
