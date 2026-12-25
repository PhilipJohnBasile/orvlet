import { parseArgs } from "node:util";

export const parseGlobalArgs = (argv: string[]) =>
  parseArgs({
    allowPositionals: true,
    args: argv,
    options: {
      help: {
        short: "h",
        type: "boolean",
      },
      json: {
        type: "boolean",
      },
      "output-format": {
        type: "string",
      },
      "no-color": {
        type: "boolean",
      },
      // specs/tui-v508-terminal-additions.md: plain linear output for screen readers.
      "screen-reader": {
        type: "boolean",
      },
      // specs/tui-retro-look.md: retro (default), classic or plain for this run.
      look: {
        type: "string",
      },
      "no-browser": {
        type: "boolean",
      },
      "browser-use": {
        type: "string",
      },
      "browser-executable": {
        type: "string",
      },
      prompt: {
        short: "p",
        type: "string",
      },
      "memory-bench": {
        type: "boolean",
      },
      attach: {
        multiple: true,
        type: "string",
      },
      cwd: {
        type: "string",
      },
      locale: {
        type: "string",
      },
      resume: {
        type: "string",
      },
      target: {
        type: "string",
      },
      "target-replace": {
        type: "boolean",
      },
      continue: {
        short: "c",
        type: "boolean",
      },
      force: {
        short: "f",
        type: "boolean",
      },
      "force-mcs": {
        type: "boolean",
      },
      mode: {
        type: "string",
      },
      config: { multiple: true, type: "string" },
      enable: { multiple: true, type: "string" },
      disable: { multiple: true, type: "string" },
      model: {
        type: "string",
      },
      // `orvlet exec` and `-p`: run against one OpenAI-compatible endpoint (specs/headless-cli.md, row 1727).
      "base-url": { type: "string" },
      "agent-profile": {
        type: "string",
      },
      verbose: {
        type: "boolean",
      },
      version: {
        short: "v",
        type: "boolean",
      },
      "prepare-storage": { type: "boolean" },
      // `orvlet exec` only (specs/headless-cli.md).
      "output-schema": { type: "string" },
      "output-last-message": { short: "o", type: "string" },
      "approval-policy": { type: "string" },
      // `orvlet exec` only: run in a copy of an existing session (specs/client-protocol-extensions.md, row 1926).
      fork: { type: "string" },
      // `orvlet exec` and `-p`: deliver the prompt exactly as written (row 1863).
      verbatim: { type: "boolean" },
      // Design-first mode: a user-authored locked outline the agent must implement inside (row 1998).
      "design-outline": { type: "string" },
      // `orvlet acp` only: serve a local socket instead of stdio (row 1816).
      listen: { type: "string" },
      "print-token": { type: "boolean" },
      // `orvlet exec`, `-p` and `--target` (specs/headless-cli.md, "Restricted mode").
      restricted: { type: "boolean" },
      // `orvlet exec`, `-p` and `--target`: per-run caps (specs/sdk-host-control.md, row 1894).
      "max-turns": { type: "string" },
      "max-budget-usd": { type: "string" },
      "token-budget": { type: "string" },
      // Every command that starts an agent (specs/safe-mode.md).
      "safe-mode": { type: "boolean" },
      // `orvlet triage [--agent claude|codex] [--model m]` (specs/problem-triage.md).
      agent: { type: "string" },
      // `orvlet doctor --storage [--fix|--dry-run]` only (specs/storage-maintenance.md).
      storage: { type: "boolean" },
      fix: { type: "boolean" },
      // `orvlet doctor --analyse` only (specs/doctor-repairs.md).
      analyse: { type: "boolean" },
      analyze: { type: "boolean" },
      // `orvlet review` only (specs/headless-cli.md).
      uncommitted: { type: "boolean" },
      staged: { type: "boolean" },
      base: { type: "string" },
      commit: { type: "string" },
      stdio: {
        type: "boolean",
      },
      surface: {
        type: "string",
      },

      // in the full registration, run.ts After the collection plugins-command, Do not contaminate the option of other commands.
      all: {
        short: "a",
        type: "boolean",
      },
      available: {
        type: "boolean",
      },
      "keep-data": {
        type: "boolean",
      },
      "dry-run": {
        type: "boolean",
      },
      scope: {
        short: "s",
        type: "string",
      },
      sparse: {
        multiple: true,
        type: "string",
      },
    },
    strict: true,
  });

/** The entry point and command router share argument definitions; do not prompt/cwd The value of the error is the agreement order. */
export function isProtocolServerInvocation(argv: string[]): boolean {
  try {
    const parsed = parseGlobalArgs(argv);
    return (
      parsed.values.prompt === undefined &&
      parsed.values.target === undefined &&
      !parsed.values.help &&
      !parsed.values.version &&
      (parsed.positionals[0] === "app-server" ||
        parsed.positionals[0] === "agent-server" ||
        parsed.positionals[0] === "acp")
    );
  } catch {
    // Unvalidity of parameters run Formated; clear protocol commands are still protected stdout.
    return argv[0] === "app-server" || argv[0] === "agent-server" || argv[0] === "acp";
  }
}

const DISALLOWED_TOOLS_FLAGS = new Set(["--disallowedTools", "--disallowed-tools"]);

export const extractDisallowedToolsArgs = (
  argv: readonly string[],
): { args: string[]; toolDisallowlist?: readonly string[] } => {
  const args: string[] = [];
  const values: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const equalsMatch = arg.match(/^(--disallowedTools|--disallowed-tools)=(.*)$/);
    if (equalsMatch) {
      values.push(equalsMatch[2] ?? "");
      continue;
    }

    if (!DISALLOWED_TOOLS_FLAGS.has(arg)) {
      args.push(arg);
      continue;
    }

    let consumed = false;
    while (index + 1 < argv.length && !isCliOptionToken(argv[index + 1])) {
      values.push(argv[index + 1]);
      index += 1;
      consumed = true;
    }
    if (!consumed) {
      throw new Error(`${arg} requires at least one tool.`);
    }
  }

  return {
    args,
    toolDisallowlist: normalizeCliToolRuleList(values),
  };
};

const isCliOptionToken = (value: string): boolean => value === "--" || /^-[^-]?|^--/.test(value);

const normalizeCliToolRuleList = (values: readonly string[]): readonly string[] | undefined => {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    for (const part of splitCliToolRules(value)) {
      const rule = normalizeCliToolRule(part);
      if (!rule || seen.has(rule)) continue;
      seen.add(rule);
      normalized.push(rule);
    }
  }
  return normalized.length > 0 ? normalized : undefined;
};

const splitCliToolRules = (value: string): readonly string[] => {
  const rules: string[] = [];
  let current = "";
  let inToolArgs = false;
  const flush = () => {
    const rule = current.trim();
    if (rule) rules.push(rule);
    current = "";
  };

  for (const char of value) {
    switch (char) {
      case "(":
        inToolArgs = true;
        current += char;
        break;
      case ")":
        inToolArgs = false;
        current += char;
        break;
      case ",":
        if (inToolArgs) {
          current += char;
        } else {
          flush();
        }
        break;
      case " ":
        if (inToolArgs) {
          current += char;
        } else {
          flush();
        }
        break;
      default:
        current += char;
        break;
    }
  }
  flush();
  return rules;
};

const normalizeCliToolRule = (rule: string): string => {
  if (!rule) return "";
  if (rule === "web_search") return "WebSearch";
  if (rule.startsWith("web_search(")) return `WebSearch${rule.slice("web_search".length)}`;
  return rule;
};
