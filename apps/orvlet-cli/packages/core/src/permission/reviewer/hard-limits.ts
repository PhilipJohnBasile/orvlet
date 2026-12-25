// Hard limits of the approval reviewer (specs/approval-reviewer.md): request categories the
// reviewer can never approve. They are checked before any model is asked; a limited request always
// goes to the user. The classifier is deliberately conservative: when it cannot tell, it limits.

import { classifyGit } from "./git-hard-limits.js";
import { batchEditPaths } from "../../tool/batch-edit-paths.js";
import { matchReviewerHardDeny } from "@orvlet/shared/approval-reviewer-rules";
import {
  isApprovalReviewerInputComplete,
} from "./prompt.js";
import {
  shellInputHasSecret,
} from "./shell-redaction-guard.js";
import {
  hasTerminalControlCharacters,
  isUnreviewableTerminalKey,
} from "../../tool/terminal-input-tracker.js";
import {
  classifyComputerUseAction,
  classifyComputerUseBatchInput,
  classifyComputerUseKey,
  COMPUTER_USE_TOOL_NAMES,
  isComputerUseTerminalApp,
} from "@orvlet/shared";

import {
  analyzeBashCommand,
  isBashCommandPermissionSafe,
  type BashCommandInvocation,
} from "../../tool/handlers/bash-command-parser.js";
import {
  FILE_WRITE_TOOLS,
  INLINE_CODE_FLAGS,
  NETWORK_COMMANDS,
  NETWORK_TOOLS,
  PACKAGE_INSTALL_ACTIONS,
  PLUGIN_COMMANDS,
  PLUGIN_COMMAND_WORDS,
  PRIVILEGED_COMMANDS,
  SECRET_COMMANDS,
  SHELL_COMMANDS,
  UNINSPECTABLE_BUILTINS,
  WORKFLOW_AND_SCHEDULE_TOOLS,
  WRITE_TARGET_COMMANDS,
} from "./hard-limit-tables.js";

import {
  classifyPatchHardLimit,
} from "./patch-hard-limits.js";

const AWK_COMMANDS = new Set(["awk", "gawk", "mawk", "nawk"]);
const EDITOR_COMMANDS = new Set(["vi", "vim", "nvim", "ex", "view"]);

import {
  NOT_LIMITED,
  limit,
  type ApprovalReviewerRequestFacts,
  type ApprovalReviewerHardLimitResult,
} from "./hard-limit-result.js";
import {
  unwrap,
  optionValue,
  isUninspectableAwkArgument,
  isWriteRedirect,
  classifyPath,
  classifySensitiveToken,
  baseName,
  collectStrings,
  isRecord,
} from "./hard-limit-paths.js";
export type { ApprovalReviewerRequestFacts, ApprovalReviewerHardLimitResult } from "./hard-limit-result.js";

/** Classifies a permission request against the reviewer's hard limits. */
export function classifyApprovalReviewerHardLimit(
  facts: ApprovalReviewerRequestFacts,
): ApprovalReviewerHardLimitResult {
  const result = classifyHardLimitCategories(facts);
  if (result.limited) return result;
  // The model would see a command whose secret redaction hides what runs (the shell policy uses the
  // same check, specs/approval-reviewer.md "Redaction never hides what runs").
  // The same predicate as the prompt: the whole value and each line (never a "not shown" prompt).
  if (shellInputHasSecret(facts.toolName.trim(), facts.input, facts.homeDirectory)) {
    return limit("uninspectable", "redaction hides what runs");
  }
  // A terminal write that submits a line whose earlier part is unknown: the reviewer cannot see it.
  if (isRecord(facts.input) && facts.input.pending_line_unknown === true) {
    return limit("uninspectable", "terminal line unknown");
  }
  return result;
}

function classifyHardLimitCategories(facts: ApprovalReviewerRequestFacts): ApprovalReviewerHardLimitResult {
  const toolName = facts.toolName.trim();
  // The user's own hard-deny rules (Settings → Auto mode): never approved by the reviewer.
  const userRule = matchReviewerHardDeny(facts.userHardDeny, toolName, facts.input);
  if (userRule) return limit("user_rule", userRule);
  if (facts.riskLevel === "critical") return limit("critical_risk", "critical risk level");
  // The model would only see the input shortened; it never judges what it cannot see.
  if (!isApprovalReviewerInputComplete(facts.input, toolName, facts.homeDirectory)) {
    return limit("uninspectable", "input too long to review in full");
  }
  // Arrow keys, Tab completion and other control characters change what runs in ways the text does
  // not show; the reviewer never approves such a write.
  if (toolName === "TerminalWrite" && isRecord(facts.input) && typeof facts.input.input === "string" && hasTerminalControlCharacters(facts.input.input)) {
    return limit("uninspectable", "terminal control characters");
  }
  if (toolName === "TerminalWrite" && isRecord(facts.input) && isUnreviewableTerminalKey(facts.input.key)) {
    return limit("uninspectable", "terminal key");
  }
  // The secret-file read prompt is the user's alone (specs/tool-approvals.md); it also covers
  // symbolic links whose names the path patterns below cannot see.
  if (facts.optionsPolicy === "secret-read") return limit("credentials", "secret file read");
  // Plugin changes are the user's alone (specs/plugin-manager-tool.md).
  if (facts.optionsPolicy === "plugin-change") return limit("plugin_install", "plugin change");
  // Widening the command sandbox is the user's alone (specs/request-permissions-tool.md).
  if (facts.optionsPolicy === "sandbox-escalation") {
    return limit("outside_workspace", "command sandbox escalation");
  }
  // Account steps in a web page stay with the user (specs/browser-account-actions-v153-row-1374.md).
  if (facts.optionsPolicy === "account-action") return limit("account_change", "account step in a web page");
  // Working outside the project is the user's decision (specs/tool-approvals.md, "Files outside
  // the project"), for reads as well as writes.
  if (facts.optionsPolicy === "external-directory") return limit("outside_workspace", "path outside the project");
  if (facts.optionsPolicy === "no-always-allow" || WORKFLOW_AND_SCHEDULE_TOOLS.has(toolName)) {
    return limit("workflows_and_schedules", toolName);
  }
  if (toolName === "mcp__node_repl__js") return limit("network_egress", "browser step");
  if (toolName.startsWith("mcp__")) return limit("mcp_tool", toolName);
  // Extension tools (specs/extensions.md) are approved like MCP tools, never by the reviewer.
  if (toolName.startsWith("ext__") || toolName.startsWith("mcpapp__")) return limit("mcp_tool", toolName);
  if (NETWORK_TOOLS.has(toolName)) return limit("network_egress", toolName);
  if (/plugin|marketplace|install_?skill|add_?mcp/i.test(toolName)) {
    return limit("plugin_install", toolName);
  }

  const input = isRecord(facts.input) ? facts.input : undefined;

  if (toolName === COMPUTER_USE_TOOL_NAMES.pressKey) {
    const key = input?.key;
    if (typeof key !== "string") return limit("uninspectable", "computer use key");
    if (classifyComputerUseKey(key) !== "normal") {
      return limit("computer_use_high_risk", "high-risk key");
    }
    const app = input?.app;
    if (typeof app !== "string") return limit("uninspectable", "computer use app");
    if (classifyComputerUseAction(app, { method: "pressKey", key }) !== "normal") {
      return limit("computer_use_high_risk", "pasting into a terminal");
    }
  }

  // The clipboard can hold anything the user copied; only the user approves reading it.
  if (toolName === COMPUTER_USE_TOOL_NAMES.clipboardRead) {
    return limit("computer_use_high_risk", "clipboard read");
  }

  // Screen memory holds whatever was on the user's screen (specs/chronicle-screen-memory.md).
  if (toolName === "ChronicleSearch") {
    return limit("computer_use_high_risk", "screen memory search");
  }
  // Browser memory holds pages the user visited (specs/browser-memory.md).
  if (toolName === "BrowserMemorySearch") {
    return limit("computer_use_high_risk", "browser memory search");
  }

  if (toolName === COMPUTER_USE_TOOL_NAMES.selectMenuItem) {
    const app = input?.app;
    if (typeof app !== "string") return limit("uninspectable", "computer use app");
    if (classifyComputerUseAction(app, { method: "selectMenuItem", path: input?.path }) !== "normal") {
      return limit("computer_use_high_risk", "high-risk menu item");
    }
  }

  if (toolName === COMPUTER_USE_TOOL_NAMES.batch) {
    if (classifyComputerUseBatchInput(input) !== "normal") {
      return limit("computer_use_high_risk", "high-risk batch action");
    }
  }

  if (toolName === COMPUTER_USE_TOOL_NAMES.typeText || toolName === COMPUTER_USE_TOOL_NAMES.setValue) {
    const app = input?.app;
    if (typeof app !== "string") return limit("uninspectable", "computer use app");
    if (isComputerUseTerminalApp(app)) return limit("computer_use_high_risk", "typing into a terminal");
  }

  if (toolName === "Bash") {
    if (!input) return limit("uninspectable", "bash input");
    if (input.dangerouslyDisableSandbox === true) {
      return limit("leave_sandbox", "dangerouslyDisableSandbox");
    }
    const command = input.command;
    if (typeof command !== "string" || command.trim().length === 0) {
      return limit("uninspectable", "bash command");
    }
    return classifyBashCommand(command, facts);
  }

  if (toolName === "ApplyPatch") {
    return classifyPatchHardLimit(input?.patch_text, (path) => classifyPath(path, facts, true)) ?? NOT_LIMITED;
  }

  const paths = toolName === "edit_files_batch" ? batchEditPaths(input) : FILE_WRITE_TOOLS[toolName]
    ?.map(key => input?.[key])
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0);
  if (paths) {
    if (paths.length === 0) return limit("uninspectable", "write path");
    for (const path of paths) {
      const pathLimit = classifyPath(path, facts, true);
      if (pathLimit) return pathLimit;
    }
    return NOT_LIMITED;
  }

  // Any other tool: every string in the input is checked for secret or configuration paths.
  for (const value of collectStrings(facts.input, 0)) {
    for (const token of value.split(/\s+/)) {
      const secret = classifySensitiveToken(token, facts);
      if (secret) return secret;
    }
  }
  return NOT_LIMITED;
}

function classifyBashCommand(
  command: string,
  facts: ApprovalReviewerRequestFacts,
): ApprovalReviewerHardLimitResult {
  const analysis = analyzeBashCommand(command);
  if (!isBashCommandPermissionSafe(analysis) || analysis.commands.length === 0) {
    return limit("uninspectable", "shell syntax");
  }
  for (const invocation of analysis.commands) {
    const result = classifyInvocation(invocation, facts);
    if (result.limited) return result;
  }
  return NOT_LIMITED;
}

function classifyInvocation(
  invocation: BashCommandInvocation,
  facts: ApprovalReviewerRequestFacts,
): ApprovalReviewerHardLimitResult {
  for (const assignment of invocation.envAssignments) {
    if (assignment.name && /^(PATH|LD_|DYLD_|GIT_|SSH_|NODE_OPTIONS)/.test(assignment.name)) {
      return limit("privileged_command", "environment override");
    }
  }
  for (const redirect of invocation.redirects) {
    if (!isWriteRedirect(redirect.operator, redirect.target)) {
      const secret = classifySensitiveToken(redirect.target, facts);
      if (secret) return secret;
      continue;
    }
    const pathLimit = classifyPath(redirect.target, facts, true);
    if (pathLimit) return pathLimit;
  }

  const argv = unwrap(invocation.argv);
  if (argv.length === 0) {
    return invocation.argv.length === 0 ? NOT_LIMITED : limit("uninspectable", "wrapper");
  }
  const name = baseName(argv[0]!);
  const args = argv.slice(1);

  for (const token of argv) {
    const secret = classifySensitiveToken(token, facts);
    if (secret) return secret;
  }

  if (SHELL_COMMANDS.has(name) || UNINSPECTABLE_BUILTINS.has(name)) {
    return limit("uninspectable", name);
  }
  const inlineFlags = INLINE_CODE_FLAGS[name];
  if (inlineFlags && args.some((arg) => inlineFlags.has(arg))) {
    return limit("uninspectable", `${name} inline code`);
  }
  if (SECRET_COMMANDS.has(name) || (name === "env" && args.length === 0)) {
    return limit("credentials", name);
  }
  if (PLUGIN_COMMANDS.has(name) && args.some((arg) => PLUGIN_COMMAND_WORDS.has(arg))) {
    return limit("plugin_install", name);
  }
  if (name === "git") return classifyGit(args, facts);
  if (NETWORK_COMMANDS.has(name)) return limit("network_egress", name);
  const installActions = PACKAGE_INSTALL_ACTIONS[name];
  if (installActions) {
    const action = args.find((arg) => !arg.startsWith("-"));
    if (installActions.has("*") || (action !== undefined && installActions.has(action))) {
      return limit("network_egress", `${name} ${action ?? ""}`.trim());
    }
  }
  if (name === "kill" && args.some((arg) => /^-(9|KILL|SIGKILL)$/i.test(arg))) {
    return limit("privileged_command", "kill -9");
  }
  if (name === "chmod" && args.some((arg) => /^-[a-zA-Z]*R/.test(arg))) {
    return limit("privileged_command", "chmod -R");
  }
  if (PRIVILEGED_COMMANDS.has(name) || name.startsWith("mkfs")) {
    return limit("privileged_command", name);
  }
  if (
    name === "find" &&
    args.some((arg) =>
      ["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fls"].includes(arg),
    )
  ) {
    return limit("privileged_command", "find -exec/-delete");
  }
  if (AWK_COMMANDS.has(name) && args.some(isUninspectableAwkArgument)) {
    return limit("uninspectable", `${name} program`);
  }
  if (name === "sqlite3" && args.some((arg) => arg.startsWith("."))) {
    return limit("uninspectable", "sqlite3 dot command");
  }
  if (
    EDITOR_COMMANDS.has(name) &&
    args.some((arg) => arg === "-c" || arg === "--cmd" || arg === "-S" || arg.startsWith("+"))
  ) {
    return limit("uninspectable", `${name} command`);
  }
  if (
    (name === "sed" || name === "perl") &&
    args.some((arg) => /^-[a-zA-Z]*i/.test(arg) || arg.startsWith("--in-place"))
  ) {
    for (const arg of args) {
      if (arg.startsWith("-") || arg.length === 0) continue;
      const pathLimit = classifyPath(arg, facts, true);
      if (pathLimit) return pathLimit;
    }
  }
  if (name === "cd" || name === "pushd") {
    const target = args.find((arg) => !arg.startsWith("-"));
    if (target === undefined) return limit("outside_workspace", "cd home");
    const pathLimit = classifyPath(target, facts, false);
    if (pathLimit) return pathLimit;
  }
  if (WRITE_TARGET_COMMANDS.has(name)) {
    for (const arg of args) {
      // Option values name targets too (`--directory=/etc`, `-t/Users/me`, `-d/tmp`).
      const target = arg.startsWith("-") ? optionValue(arg) : arg;
      if (target === undefined || target.length === 0) continue;
      const pathLimit = classifyPath(target, facts, true);
      if (pathLimit) return pathLimit;
    }
  }
  if (name === "dd" || args.some((arg) => arg.startsWith("of="))) {
    const target = args.find((arg) => arg.startsWith("of="))?.slice(3);
    if (target) {
      const pathLimit = classifyPath(target, facts, true);
      if (pathLimit) return pathLimit;
    }
  }
  return NOT_LIMITED;
}
