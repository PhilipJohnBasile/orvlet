/**
 * Shell command editor, inspector and completion models and algorithms.
 * See specs/shell-command-editor.md for specification details.
 */

export type ShellTokenType =
  | "program"
  | "subcommand"
  | "flag"
  | "argument"
  | "operator"
  | "variable"
  | "redirect";

export type SecurityRiskLevel = "low" | "medium" | "high";

export interface ShellCommandToken {
  type: ShellTokenType;
  raw: string;
  start: number;
  end: number;
  description?: string;
  securityRisk?: SecurityRiskLevel;
}

export interface ParsedShellCommand {
  raw: string;
  executable: string;
  tokens: ShellCommandToken[];
  subcommands: string[];
  flags: string[];
  arguments: string[];
  hasPipes: boolean;
  hasSudo: boolean;
  overallRisk: SecurityRiskLevel;
  explanation: string;
}

export interface ShellCompletionItem {
  label: string;
  kind: "command" | "subcommand" | "flag" | "history" | "path";
  insertText: string;
  detail?: string;
}

const COMMON_FLAGS: Record<string, Record<string, string>> = {
  git: {
    "-m": "Message for commit",
    "--message": "Message for commit",
    "-a": "Stage all modified and deleted files",
    "-b": "Create and checkout a new branch",
    "--amend": "Amend previous commit",
    "--hard": "Reset working directory and index discard changes",
    "--force": "Force push or operation",
  },
  pnpm: {
    "--filter": "Filter execution to matching workspace packages",
    "-r": "Run command recursively across all packages",
    "-D": "Save package as development dependency",
  },
  docker: {
    "-d": "Run container in background (detached)",
    "-p": "Publish a container port to the host",
    "-v": "Bind mount a volume",
    "--rm": "Automatically remove container when it exits",
  },
};

/**
 * Tokenizes and inspects a shell command string.
 */
export function parseAndInspectShellCommand(command: string): ParsedShellCommand {
  const trimmed = command.trim();
  if (!trimmed) {
    return {
      raw: command,
      executable: "",
      tokens: [],
      subcommands: [],
      flags: [],
      arguments: [],
      hasPipes: false,
      hasSudo: false,
      overallRisk: "low",
      explanation: "Empty command string.",
    };
  }

  // Tokenize preserving quotes and operators
  const tokens: ShellCommandToken[] = [];
  const regex = /("[^"]*"|'[^']*'|\|\||&&|>>|>|<|\||\$[A-Za-z0-9_]+|-[A-Za-z0-9_-]+|[^\s"'>|<&]+)/g;
  let match: RegExpExecArray | null;

  let isFirst = true;
  let hasPipes = false;
  let hasSudo = false;
  let executable = "";
  const subcommands: string[] = [];
  const flags: string[] = [];
  const args: string[] = [];
  let overallRisk: SecurityRiskLevel = "low";

  while ((match = regex.exec(command)) !== null) {
    const raw = match[0];
    const start = match.index;
    const end = start + raw.length;

    let type: ShellTokenType = "argument";
    let desc: string | undefined;
    let risk: SecurityRiskLevel | undefined;

    if (raw === "|" || raw === "||" || raw === "&&") {
      type = "operator";
      if (raw === "|") hasPipes = true;
      isFirst = true; // next word is a new program in pipeline
    } else if (raw === ">" || raw === ">>" || raw === "<") {
      type = "redirect";
    } else if (raw.startsWith("$")) {
      type = "variable";
      desc = `Environment variable ${raw}`;
    } else if (raw.startsWith("-")) {
      type = "flag";
      flags.push(raw);
      if (raw === "--hard" || raw === "--force" || raw === "-f") {
        risk = "medium";
        desc = "Forced execution without confirmation";
      } else {
        const flagMap = executable ? COMMON_FLAGS[executable] : undefined;
        if (flagMap && flagMap[raw]) {
          desc = flagMap[raw];
        }
      }
    } else if (isFirst) {
      type = "program";
      isFirst = false;
      if (!executable) executable = raw;
      if (raw === "sudo") {
        hasSudo = true;
        risk = "high";
        desc = "Executes with elevated root privileges";
      } else if (raw === "rm") {
        desc = "Remove files or directories";
      } else if (raw === "git") {
        desc = "Git version control system";
      }
    } else if (tokens.length > 0 && tokens[tokens.length - 1]?.type === "program" && !raw.startsWith("-")) {
      type = "subcommand";
      subcommands.push(raw);
      desc = `Subcommand ${raw}`;
    } else {
      type = "argument";
      args.push(raw);
    }

    if (type === "program" && raw === "rm" && command.includes("-rf")) {
      risk = "high";
      overallRisk = "high";
    }

    if (risk === "high") overallRisk = "high";
    else if (risk === "medium" && overallRisk !== "high") overallRisk = "medium";

    tokens.push({
      type,
      raw,
      start,
      end,
      description: desc,
      securityRisk: risk,
    });
  }

  let explanation = `Executes ${executable || "command"}`;
  if (subcommands.length) explanation += ` ${subcommands.join(" ")}`;
  if (hasSudo) explanation += " (with elevated privileges)";
  if (hasPipes) explanation += " with piped output";

  return {
    raw: command,
    executable,
    tokens,
    subcommands,
    flags,
    arguments: args,
    hasPipes,
    hasSudo,
    overallRisk,
    explanation,
  };
}

/**
 * Computes completion suggestions for the token at the cursor position.
 */
export function getShellCompletions(
  command: string,
  cursorPos: number,
  history: readonly string[] = [],
): ShellCompletionItem[] {
  const textBeforeCursor = command.slice(0, cursorPos);
  const words = textBeforeCursor.trimStart().split(/\s+/);
  const currentToken = words[words.length - 1] || "";

  const items: ShellCompletionItem[] = [];

  // If typing a flag for a known program
  const firstWord = words[0] || "";
  if (currentToken.startsWith("-") && COMMON_FLAGS[firstWord]) {
    for (const [flag, desc] of Object.entries(COMMON_FLAGS[firstWord])) {
      if (flag.startsWith(currentToken)) {
        items.push({
          label: flag,
          kind: "flag",
          insertText: flag,
          detail: desc,
        });
      }
    }
  }

  // History suggestions
  if (currentToken.length >= 2) {
    for (const hist of history) {
      if (hist.startsWith(textBeforeCursor.trim())) {
        items.push({
          label: hist,
          kind: "history",
          insertText: hist,
          detail: "From recent commands",
        });
      }
    }
  }

  return items.slice(0, 10);
}
