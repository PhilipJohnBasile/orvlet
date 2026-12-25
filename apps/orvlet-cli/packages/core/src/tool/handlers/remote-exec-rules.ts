// RemoteExec permission rules (specs/remote-exec-environments.md, "Permission"): content is
// `<environment>:<command>` or `<environment>:<prefix>*`. Commands are read with the Bash parser:
// an allow rule covers only a single simple command; a deny or ask rule covers every command the line
// can run (bash-command-reach.ts) and fails closed when the line cannot be followed.

import type { PermissionRuleBehavior } from "@orvlet/contracts";
import { analyzeBashCommand, type BashCommandInvocation } from "./bash-command-parser.js";
import { anyReachableCommand, reachableCommands } from "./bash-command-reach.js";

/** `<environment>:<command>`: the rule content an "always allow" stores. */
export function remoteExecRuleContent(input: unknown): string | undefined {
  const record = input as { environment?: unknown; command?: unknown } | null;
  if (typeof record?.environment !== "string" || typeof record.command !== "string") return undefined;
  return `${record.environment}:${record.command.trim()}`;
}

function commandText(invocation: BashCommandInvocation): string {
  return invocation.argv.join(" ");
}

/**
 * Whether a rule applies to the call. Without content a rule covers the whole tool. `behavior`
 * decides how compound and unreadable commands are treated (see the file header).
 */
export function remoteExecRuleMatches(
  ruleContent: string | undefined,
  input: unknown,
  behavior: PermissionRuleBehavior = "allow",
): boolean {
  if (!ruleContent?.trim()) return true;
  const record = input as { environment?: unknown; command?: unknown } | null;
  if (typeof record?.environment !== "string" || typeof record.command !== "string") return false;
  const rule = ruleContent.trim();
  const separator = rule.indexOf(":");
  // The environment part must be complete, so "build*" never covers "build-2:…".
  if (separator <= 0 || rule.slice(0, separator) !== record.environment) return false;
  const pattern = rule.slice(separator + 1);
  const isPrefix = pattern.endsWith("*");
  const expected = (isPrefix ? pattern.slice(0, -1) : pattern).trim();
  const raw = record.command.trim();
  // The exact text the user approved once.
  if (!isPrefix && raw === expected) return true;
  if (!expected) return isPrefix && behavior !== "allow";
  const matches = (text: string) => (isPrefix ? text === expected || text.startsWith(`${expected} `) : text === expected);
  const analysis = analyzeBashCommand(raw);
  const readable = !analysis.hasParseErrors && !analysis.hasUnsupportedSyntax && !analysis.hasDynamicWords;
  if (behavior === "allow") {
    const [only] = analysis.commands;
    return (
      readable &&
      analysis.commands.length === 1 &&
      only !== undefined &&
      !analysis.hasRedirects &&
      !only.hasAssignmentPrefix &&
      matches(commandText(only))
    );
  }
  // Deny and ask: every command the line can run (the helper Bash rules use); a line that cannot be
  // followed fails closed.
  const reach = reachableCommands(raw);
  return reach.failClosed || anyReachableCommand(reach, matches);
}
