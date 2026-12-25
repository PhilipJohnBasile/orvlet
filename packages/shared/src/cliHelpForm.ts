/**
 * Command forms from a program's `--help` output (specs/terminal-workbench.md, "Command forms from
 * `--help`"): parsing usage lines, options and subcommands, and building the command from the
 * form's values. Pure; the help text is untrusted data and is only read, never run.
 */
import { quoteShellArgument } from "./terminalInsertion.js";

export interface CliHelpOption {
  /** Every spelling, e.g. `["-o", "--output"]`. */
  flags: string[];
  /** `FILE` for `--output FILE`; absent for a flag without a value. */
  valueName?: string;
  /** The value may be left out (`--color[=WHEN]`). */
  valueOptional?: boolean;
  description: string;
}

export interface CliHelpSubcommand {
  name: string;
  description: string;
}

export interface CliHelpForm {
  usage: string[];
  options: CliHelpOption[];
  subcommands: CliHelpSubcommand[];
}

const MAX_OPTIONS = 300;
const MAX_SUBCOMMANDS = 200;
const MAX_TEXT = 256 * 1024;

/** Removes ANSI sequences and man-page overstriking (`X\bX`, `_\bX`). */
export function plainHelpText(text: string): string {
  return text
    .slice(0, MAX_TEXT)
    // oxlint-disable-next-line eslint(no-control-regex) -- terminal text is filtered for control characters on purpose.
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    // oxlint-disable-next-line eslint(no-control-regex) -- terminal text is filtered for control characters on purpose.
    .replace(/\u001b\][^\u0007\u001b]*(\u0007|\u001b\\)/g, "")
    // oxlint-disable-next-line eslint(no-control-regex) -- terminal text is filtered for control characters on purpose.
    .replace(/.\u0008/g, "")
    .replace(/\r\n?/g, "\n");
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

interface ParsedFlag {
  flag: string;
  valueName?: string;
  valueOptional?: boolean;
}

/** One spelling: `-o`, `--out`, `--out=FILE`, `--out <file>`, `--color[=WHEN]`, `--[no-]quiet`. */
function parseFlagPart(part: string): ParsedFlag | null {
  const cleaned = part.trim().replace(/^--\[no-\]/, "--");
  const match = /^(--?[A-Za-z0-9?][A-Za-z0-9_.?-]*)(.*)$/.exec(cleaned);
  if (!match) return null;
  const flag = match[1]!;
  let rest = (match[2] ?? "").trim();
  if (!rest) return { flag };
  let valueOptional = false;
  if (rest.startsWith("[") && rest.endsWith("]")) {
    valueOptional = true;
    rest = rest.slice(1, -1);
  }
  rest = rest.replace(/^[= ]/, "").trim();
  // `--eval=...` (node) names no value.
  if (rest === "..." || rest === "…") return { flag, valueName: "value", ...(valueOptional ? { valueOptional: true } : {}) };
  const value = /^[<[{]?([A-Za-z][A-Za-z0-9_.:|/-]*(?:\.\.\.)?)[>\]}]?(?:\.\.\.)?$/.exec(rest);
  if (value) return { flag, valueName: value[1]!, ...(valueOptional ? { valueOptional: true } : {}) };
  // Unusual shapes such as `[host:]port` keep their text as the value name.
  if (/^\S{1,40}$/.test(rest) && /[A-Za-z]/.test(rest)) {
    return { flag, valueName: rest.replace(/[<>[\]{}]/g, ""), ...(valueOptional ? { valueOptional: true } : {}) };
  }
  return null;
}

/** An option line: flags, then two or more spaces (or a tab) and the description. */
function parseOptionLine(line: string): { option: CliHelpOption; hasDescription: boolean } | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("-") || trimmed.startsWith("---")) return null;
  const split = /^(.*?\S)(?:\s{2,}|\t+)(\S.*)$/.exec(trimmed);
  const spec = split ? split[1]! : trimmed;
  const description = split ? split[2]!.trim() : "";
  const parts = spec.split(/,\s*|\s+\|\s+/);
  const flags: string[] = [];
  let valueName: string | undefined;
  let valueOptional = false;
  for (const part of parts) {
    // `-o FILE` written as one part with a space is handled by parseFlagPart; a bare word after
    // a comma is not a flag, so the line is not an option.
    const parsed = parseFlagPart(part);
    if (!parsed) return null;
    flags.push(parsed.flag);
    if (parsed.valueName && !valueName) {
      valueName = parsed.valueName;
      valueOptional = parsed.valueOptional === true;
    }
  }
  if (flags.length === 0) return null;
  return {
    option: { flags, ...(valueName ? { valueName } : {}), ...(valueOptional ? { valueOptional } : {}), description },
    hasDescription: description.length > 0,
  };
}

function isSectionHeader(line: string): boolean {
  if (indentOf(line) > 2) return false;
  const trimmed = line.trim();
  return /^[A-Za-z][A-Za-z0-9 ,/()'-]*:$/.test(trimmed) || /^[A-Z][A-Z0-9 ]{2,}$/.test(trimmed);
}

const SUBCOMMAND_LINE = /^\s{1,10}([a-z][a-z0-9_:-]*)(?:,\s*[a-z][a-z0-9_-]*)*\s{2,}(\S.*)$/;

export function parseCliHelp(text: string): CliHelpForm {
  const lines = plainHelpText(text).split("\n");
  const usage: string[] = [];
  const options: CliHelpOption[] = [];
  const subcommands: CliHelpSubcommand[] = [];
  const seenFlags = new Set<string>();
  let section = "";
  let inUsage = false;
  let last: { option: CliHelpOption; indent: number; open: boolean } | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^usage:/i.test(trimmed)) {
      inUsage = true;
      const rest = trimmed.slice("usage:".length).trim();
      if (rest) usage.push(rest);
      last = null;
      continue;
    }
    if (inUsage) {
      if (trimmed && indentOf(line) > 0 && !trimmed.startsWith("-")) {
        usage.push(trimmed.replace(/^or:\s*/i, ""));
        continue;
      }
      inUsage = false;
    }
    if (!trimmed) {
      if (last && last.option.description) last.open = false;
      continue;
    }
    if (isSectionHeader(line)) {
      section = trimmed.toLowerCase();
      last = null;
      continue;
    }
    const parsed = parseOptionLine(line);
    if (parsed) {
      const primary = parsed.option.flags.find((flag) => flag.startsWith("--")) ?? parsed.option.flags[0]!;
      if (seenFlags.has(primary) || options.length >= MAX_OPTIONS) {
        last = null;
        continue;
      }
      seenFlags.add(primary);
      options.push(parsed.option);
      last = { option: parsed.option, indent: indentOf(line), open: true };
      continue;
    }
    if (last && last.open && indentOf(line) > last.indent) {
      last.option.description = last.option.description ? `${last.option.description} ${trimmed}` : trimmed;
      continue;
    }
    last = null;
    if (/command/.test(section) && subcommands.length < MAX_SUBCOMMANDS) {
      const match = SUBCOMMAND_LINE.exec(line);
      if (match && !subcommands.some((entry) => entry.name === match[1])) {
        subcommands.push({ name: match[1]!, description: match[2]!.trim() });
      }
    }
  }
  return {
    usage,
    options: options.filter((option) => !option.flags.every((flag) => /^(-h|--help|-\?|--version|-V)$/.test(flag))),
    subcommands,
  };
}

export interface CliFormValue {
  option: CliHelpOption;
  /** For a flag: included when true. */
  enabled?: boolean;
  /** For an option with a value: included when not empty (or enabled with an optional value). */
  value?: string;
}

function preferredFlag(option: CliHelpOption): string {
  return option.flags.find((flag) => flag.startsWith("--")) ?? option.flags[0]!;
}

/** The command the form describes; values are single-quoted for the shell. */
export function buildCliCommand(params: {
  program: string;
  subcommands?: readonly string[];
  values: readonly CliFormValue[];
  args?: string;
}): string {
  const words: string[] = [params.program, ...(params.subcommands ?? []).filter(Boolean)];
  for (const entry of params.values) {
    const flag = preferredFlag(entry.option);
    if (!entry.option.valueName) {
      if (entry.enabled) words.push(flag);
      continue;
    }
    const value = entry.value ?? "";
    if (value === "") {
      if (entry.enabled && entry.option.valueOptional) words.push(flag);
      continue;
    }
    if (entry.option.valueOptional) {
      words.push(flag.startsWith("--") ? `${flag}=${quoteShellArgument(value)}` : `${flag}${quoteShellArgument(value)}`);
    } else {
      words.push(flag, quoteShellArgument(value));
    }
  }
  const args = params.args?.trim();
  if (args) words.push(args);
  return words.join(" ");
}

/** A program name the Host may run for `--help`: one word, no path, no shell syntax. */
export function isValidHelpProgramName(value: string): boolean {
  return /^[A-Za-z0-9._+-]{1,64}$/.test(value) && !value.startsWith("-") && value !== "." && value !== "..";
}
