// Proposed permission rules and approval reviewer notes from the user's own local history
// (specs/tool-approvals.md, "Suggested rules from your history"; ledger row 1645). Pure: the
// caller supplies the approved calls it read from local transcripts and the workspace facts.
// Only read-only shell commands are ever proposed as allow rules, and only as the exact command
// (a prefix rule would also match `cmd a && something-else`). Commands that write, reach the
// network or cannot be shown to only read are listed as not proposed, with the reason.
import { analyzeBashCommand } from "../tool/handlers/bash-command-parser.js";
import { isRuntimeReadOnlyBashCommand } from "../tool/handlers/bash-semantics.js";

export interface ApprovedToolCallRecord {
  toolName: string;
  input: Record<string, unknown>;
}

export interface PermissionRuleProposal {
  toolName: "Bash";
  ruleContent: string;
  count: number;
  reason: string;
}

export type NotProposedReason = "writes_or_unknown" | "network" | "already_allowed" | "not_a_command_tool";

export interface NotProposedCall {
  toolName: string;
  summary: string;
  count: number;
  why: NotProposedReason;
}

export interface PermissionRuleProposals {
  rules: PermissionRuleProposal[];
  notProposed: NotProposedCall[];
  /** Approved calls read. */
  scanned: number;
}

/** Commands that reach the network even when they only read. */
const NETWORK_COMMANDS = new Set([
  "curl", "wget", "http", "https", "httpie", "nc", "ncat", "netcat", "telnet", "ssh", "scp", "sftp", "ftp",
  "rsync", "ping", "dig", "nslookup", "host", "traceroute", "gh", "aws", "gcloud", "az", "kubectl", "docker",
  "npm", "pnpm", "yarn", "pip", "pip3", "brew", "cargo", "go",
]);
const NETWORK_GIT_SUBCOMMANDS = new Set(["fetch", "pull", "push", "clone", "ls-remote", "remote", "submodule"]);
const MAX_COMMAND_CHARS = 300;
export const DEFAULT_MIN_PROPOSAL_COUNT = 2;
export const MAX_RULE_PROPOSALS = 20;

function commandOf(record: ApprovedToolCallRecord): string | undefined {
  const command = record.input.command;
  return typeof command === "string" ? command.trim() : undefined;
}

function reachesNetwork(command: string): boolean {
  const analysis = analyzeBashCommand(command);
  return analysis.commands.some((part) => {
    const name = part.argv[0] ?? part.name ?? "";
    if (NETWORK_COMMANDS.has(name)) return true;
    return name === "git" && NETWORK_GIT_SUBCOMMANDS.has(part.argv[1] ?? "");
  });
}

/** Ranks the user's repeated, approved, read-only shell commands as exact-command allow rules. */
export function proposePermissionRules(
  records: readonly ApprovedToolCallRecord[],
  existingAllow: readonly { toolName: string; ruleContent?: string }[],
  options: { minCount?: number; max?: number } = {},
): PermissionRuleProposals {
  const minCount = options.minCount ?? DEFAULT_MIN_PROPOSAL_COUNT;
  const max = options.max ?? MAX_RULE_PROPOSALS;
  const commands = new Map<string, number>();
  const others = new Map<string, number>();
  for (const record of records) {
    const command = record.toolName === "Bash" ? commandOf(record) : undefined;
    if (command) commands.set(command, (commands.get(command) ?? 0) + 1);
    else others.set(record.toolName, (others.get(record.toolName) ?? 0) + 1);
  }
  const allowed = new Set(
    existingAllow.filter((rule) => rule.toolName === "Bash" && rule.ruleContent).map((rule) => rule.ruleContent!),
  );
  const rules: PermissionRuleProposal[] = [];
  const notProposed: NotProposedCall[] = [];
  for (const [command, count] of [...commands.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
    const summary = command.length > MAX_COMMAND_CHARS ? `${command.slice(0, MAX_COMMAND_CHARS)}…` : command;
    if (allowed.has(command)) {
      notProposed.push({ toolName: "Bash", summary, count, why: "already_allowed" });
      continue;
    }
    if (reachesNetwork(command)) {
      notProposed.push({ toolName: "Bash", summary, count, why: "network" });
      continue;
    }
    if (!isRuntimeReadOnlyBashCommand(command)) {
      notProposed.push({ toolName: "Bash", summary, count, why: "writes_or_unknown" });
      continue;
    }
    if (count < minCount || command.length > MAX_COMMAND_CHARS || rules.length >= max) continue;
    rules.push({
      toolName: "Bash",
      ruleContent: command,
      count,
      reason: `Read-only; you approved it ${count} times`,
    });
  }
  for (const [toolName, count] of others) {
    notProposed.push({ toolName, summary: toolName, count, why: "not_a_command_tool" });
  }
  return { rules, notProposed, scanned: records.length };
}

/**
 * Environment notes for the approval reviewer: facts about this setup the reviewer may treat as
 * known (never as a reason to approve on their own). One line each; the user edits them first.
 */
export function proposeReviewerEnvironmentNotes(input: {
  repositories: readonly string[];
  approvedHosts: readonly { host: string; count: number }[];
  readOnlyCommands: readonly { command: string; count: number }[];
}): string[] {
  const notes: string[] = [];
  for (const repository of [...new Set(input.repositories)].slice(0, 5)) {
    notes.push(`This project's repository is ${repository}.`);
  }
  const hosts = [...input.approvedHosts].sort((a, b) => b.count - a.count).slice(0, 8);
  if (hosts.length > 0) {
    notes.push(`I often let the agent fetch from: ${hosts.map((entry) => entry.host).join(", ")}.`);
  }
  const commands = [...input.readOnlyCommands].sort((a, b) => b.count - a.count).slice(0, 5);
  if (commands.length > 0) {
    notes.push(`Routine read-only commands here: ${commands.map((entry) => `\`${entry.command}\``).join(", ")}.`);
  }
  return notes;
}
