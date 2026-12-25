// Settings → Git → "Allow the agent to force-push" (specs/git-agent-policy.md). With the setting
// off, a command that force-pushes is refused before it runs and before any approval is asked.
// The check reads the shell syntax with the same parser the permission rules use; what it cannot
// read is judged by a conservative text check, so an unparseable force push is refused too.
import { TERMINAL_START_TOOL_NAME, TERMINAL_WRITE_TOOL_NAME } from "@orvlet/contracts";
import type { GitAgentPolicy } from "@orvlet/shared/git-agent-policy";
import { analyzeBashCommand } from "./handlers/bash-command-parser.js";

const WRAPPERS = new Set(["command", "builtin", "noglob", "exec", "time", "nohup", "nice", "env", "sudo", "doas"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
/** Global git options that take the next word as their value. */
const GIT_OPTIONS_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env"]);
const LONG_FORCE_FLAGS = ["--force", "--force-with-lease", "--force-if-includes", "--mirror"];
const MAX_DEPTH = 4;

export const GIT_FORCE_PUSH_REFUSAL =
  "Force-pushing is turned off for the agent. Turn on Settings > Git > Allow the agent to force-push to permit it, or push without --force.";

function baseName(word: string): string {
  const slash = word.lastIndexOf("/");
  return slash >= 0 ? word.slice(slash + 1) : word;
}

function stripWrappers(argv: readonly string[]): string[] {
  let words = [...argv];
  for (let guard = 0; guard < 8 && words.length > 0; guard += 1) {
    const name = baseName(words[0]!);
    if (!WRAPPERS.has(name)) break;
    let index = 1;
    // Wrapper options and VAR=value words precede the wrapped command; numbers belong to timeout-like wrappers.
    while (index < words.length && (words[index]!.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!))) index += 1;
    words = words.slice(index);
  }
  return words;
}

function isForcePushArgument(arg: string): boolean {
  if (arg === "-f") return true;
  if (LONG_FORCE_FLAGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`))) return true;
  // A cluster of short options such as -fu or -uf.
  if (/^-[A-Za-z]+$/.test(arg) && !arg.startsWith("--") && arg.includes("f")) return true;
  // A refspec with a leading plus forces that update.
  if (arg.startsWith("+") && arg.length > 1) return true;
  return false;
}

function gitArgumentsForcePush(args: readonly string[]): boolean {
  let index = 0;
  while (index < args.length && args[index]!.startsWith("-")) {
    const option = args[index]!;
    index += GIT_OPTIONS_WITH_VALUE.has(option) ? 2 : 1;
  }
  if (args[index] !== "push") return false;
  return args.slice(index + 1).some(isForcePushArgument);
}

/** The text-level fallback for commands the parser cannot read. */
function textLooksLikeForcePush(command: string): boolean {
  return /\bgit\b[^\n;&|]*\bpush\b[^\n;&|]*(?:\s-[A-Za-z]*f[A-Za-z]*(?=\s|$)|\s--force|\s--mirror|\s\+\S)/.test(command);
}

/** True when the shell command force-pushes with git. */
export function commandForcePushes(command: string, depth = 0): boolean {
  if (depth > MAX_DEPTH || command.trim().length === 0) return false;
  const analysis = analyzeBashCommand(command);
  if (analysis.hasParseErrors || analysis.hasUnsupportedSyntax || analysis.hasDynamicWords) {
    if (textLooksLikeForcePush(command)) return true;
  }
  for (const invocation of analysis.commands) {
    const words = stripWrappers(invocation.argv);
    if (words.length === 0) continue;
    const name = baseName(words[0]!);
    if (name === "git" && gitArgumentsForcePush(words.slice(1))) return true;
    // `sh -c '...'`, `eval '...'` and `xargs git push -f` carry another command line.
    if (SHELLS.has(name)) {
      const flag = words.findIndex((word, index) => index > 0 && /^-[A-Za-z]*c$/.test(word));
      if (flag > 0 && words[flag + 1] !== undefined && commandForcePushes(words[flag + 1]!, depth + 1)) return true;
    }
    if (name === "eval" && commandForcePushes(words.slice(1).join(" "), depth + 1)) return true;
    if (name === "xargs") {
      const gitAt = words.findIndex((word) => baseName(word) === "git");
      if (gitAt > 0 && gitArgumentsForcePush(words.slice(gitAt + 1))) return true;
    }
  }
  return false;
}

/**
 * The refusal for a tool call, or undefined to let it continue. Bash and terminal starts carry a
 * command; text typed into a terminal is read line by line.
 */
export function gitForcePushRefusal(
  policy: GitAgentPolicy | undefined,
  toolName: string,
  input: unknown,
): string | undefined {
  if (!policy || policy.allowForcePush) return undefined;
  if (typeof input !== "object" || input === null) return undefined;
  const record = input as Record<string, unknown>;
  if (toolName === "Bash" || toolName === TERMINAL_START_TOOL_NAME) {
    return typeof record.command === "string" && commandForcePushes(record.command) ? GIT_FORCE_PUSH_REFUSAL : undefined;
  }
  if (toolName === TERMINAL_WRITE_TOOL_NAME) {
    const text = typeof record.input === "string" ? record.input : "";
    return text.split(/\r?\n/).some((line) => commandForcePushes(line)) ? GIT_FORCE_PUSH_REFUSAL : undefined;
  }
  return undefined;
}
