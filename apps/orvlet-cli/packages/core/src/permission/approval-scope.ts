// Editable approval scope (specs/tool-approvals.md, "Editable approval scope"): before an "Always
// allow in this project" rule is saved, the user may widen or narrow its pattern. Everything here
// uses the permission service's own matchers, so the live preview and the saved rule mean exactly
// the same thing: `matchApprovalScope` is the single answer to "would this rule allow that call?".
import { isAbsolute, dirname, resolve, sep } from "node:path";
import type { PermissionOptionsPolicy, PermissionRuleValue } from "@orvlet/contracts";
import { analyzeBashCommand } from "../tool/handlers/bash-command-parser.js";
import { resolveBashPermissionRulePolicy } from "../tool/handlers/bash-command-permission-policy.js";
import { FILE_PATH_RULE_FIELDS, filePathRuleSubjects, pathRuleMatches } from "./path-rule-matching.js";
import { webFetchRuleSubjects, wildcardToRegExp } from "./rule-matching.js";

export const APPROVAL_SCOPE_MAX_LENGTH = 500;
const APPROVAL_SCOPE_MAX_PATH_LENGTH = 1_024;
const MAX_PRESETS = 6;
const MAX_FOLDER_PRESETS = 4;

/** A wildcard after one of these would allow arbitrary programs, deletions or privilege changes. */
const RISKY_BASH_COMMANDS = new Set([
  "bash", "sh", "zsh", "fish", "dash", "ksh", "csh", "tcsh", "pwsh", "powershell", "cmd",
  "sudo", "doas", "su", "env", "command", "builtin", "nohup", "time", "xargs", "eval", "exec",
  "source", ".", "rm", "rmdir", "dd", "mkfs", "mount", "umount", "chmod", "chown", "chgrp",
  "ssh", "scp", "osascript", "open",
]);
const SHELL_OPERATOR_RE = /[;&|<>`\n\r]|\$\(/;
const DOMAIN_RULE_RE = /^domain:(\*\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/i;

export interface ApprovalScopeRequest {
  toolName: string;
  input: unknown;
  /** The runtime's working folder for the call (path subjects are resolved against it). */
  workingDirectory?: string;
  optionsPolicy?: PermissionOptionsPolicy | string;
  riskLevel?: string;
  /** A subagent- or workflow-origin ask: never editable. */
  fromOtherAgent?: boolean;
}

export type ApprovalScopeSupport = { editable: true } | { editable: false; reason: string };

export type ApprovalScopeValidation = { ok: true; rule: PermissionRuleValue } | { ok: false; message: string };

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function stringField(input: unknown, key: string): string | undefined {
  const value = asRecord(input)[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function pathOf(request: Pick<ApprovalScopeRequest, "toolName" | "input">): string | undefined {
  const field = FILE_PATH_RULE_FIELDS.get(request.toolName);
  return field ? stringField(request.input, field) : undefined;
}

/** Whether the "Always allow" rule of this request may be edited (and so saved with another pattern). */
export function approvalScopeSupport(request: ApprovalScopeRequest): ApprovalScopeSupport {
  if (request.optionsPolicy) return { editable: false, reason: "This approval cannot be saved with another rule." };
  if (request.fromOtherAgent) return { editable: false, reason: "Approvals asked by another agent cannot be edited." };
  // Bash is always "high" by tool metadata; its risky commands are refused per pattern below.
  if (request.riskLevel === "critical" || (request.riskLevel === "high" && request.toolName !== "Bash")) {
    return { editable: false, reason: "High-risk approvals cannot be widened." };
  }
  if (request.toolName === "Bash") {
    if (asRecord(request.input).dangerouslyDisableSandbox === true) {
      return { editable: false, reason: "Commands that leave the sandbox cannot be saved as a wider rule." };
    }
    return stringField(request.input, "command")?.trim()
      ? { editable: true }
      : { editable: false, reason: "The command is empty." };
  }
  if (FILE_PATH_RULE_FIELDS.has(request.toolName)) {
    return pathOf(request) ? { editable: true } : { editable: false, reason: "The call names no file or folder." };
  }
  if (request.toolName === "WebFetch") {
    const url = stringField(request.input, "url");
    return url && webFetchRuleSubjects(url).length > 0
      ? { editable: true }
      : { editable: false, reason: "The address has no host." };
  }
  return { editable: false, reason: "Rules for this tool cannot be edited." };
}

function matchesPlainRuleContent(subject: string, ruleContent: string): boolean {
  if (ruleContent.endsWith(":*")) {
    const prefix = ruleContent.slice(0, -2);
    return subject === prefix || subject.startsWith(`${prefix} `) || subject.startsWith(`${prefix}\t`);
  }
  if (ruleContent.includes("*")) return wildcardToRegExp(ruleContent).test(subject);
  return subject === ruleContent;
}

/**
 * Whether an allow rule `{ toolName, ruleContent }` allows this call, with the permission service's
 * matching (the Bash rule policy, the file path subjects, the WebFetch domain subject).
 */
export function matchApprovalScope(params: {
  toolName: string;
  input: unknown;
  ruleContent: string;
  workingDirectory?: string;
}): boolean {
  const rule: PermissionRuleValue = { toolName: params.toolName, ruleContent: params.ruleContent };
  if (params.toolName === "Bash") {
    const policy = resolveBashPermissionRulePolicy(params.input);
    return policy ? policy.evaluateRules("allow", [rule]) : false;
  }
  if (FILE_PATH_RULE_FIELDS.has(params.toolName)) {
    const path = pathOf(params);
    return path ? pathRuleMatches(filePathRuleSubjects(path, params.workingDirectory), params.ruleContent, "allow", {}) : false;
  }
  if (params.toolName === "WebFetch") {
    const url = stringField(params.input, "url");
    return url ? webFetchRuleSubjects(url).some((subject) => matchesPlainRuleContent(subject, params.ruleContent)) : false;
  }
  return false;
}

function firstWord(text: string): string {
  return text.trim().split(/\s+/, 1)[0] ?? "";
}

function executableName(word: string): string {
  const normalized = word.replaceAll("\\", "/");
  return normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
}

function validateBashPattern(pattern: string, command: string): string | undefined {
  if (pattern === command.trim()) return undefined;
  if (SHELL_OPERATOR_RE.test(pattern)) return "A rule cannot contain shell operators such as ; & | < > or $(.";
  const body = pattern.endsWith(":*") ? pattern.slice(0, -2) : pattern;
  const head = firstWord(body);
  if (!head || head.includes("*")) return "The rule must start with the command name, without a wildcard.";
  const hasWildcard = pattern.includes("*");
  if (hasWildcard && RISKY_BASH_COMMANDS.has(executableName(head))) {
    return `A wildcard rule for ${executableName(head)} could run anything. Save the exact command instead.`;
  }
  return undefined;
}

function isInside(root: string, path: string): boolean {
  const normalizedRoot = resolve(root);
  const normalized = resolve(path);
  return normalized === normalizedRoot || normalized.startsWith(`${normalizedRoot.endsWith(sep) ? normalizedRoot : normalizedRoot + sep}`);
}

function hasParentSegment(path: string): boolean {
  return path.split(/[\\/]/).includes("..");
}

function validatePathPattern(pattern: string, workingDirectory: string | undefined): string | undefined {
  if (pattern.length > APPROVAL_SCOPE_MAX_PATH_LENGTH) return "The path is too long.";
  if (pattern.startsWith("~")) return "Write the full path instead of ~.";
  if (hasParentSegment(pattern)) return "A rule cannot contain .. segments.";
  if (!pattern.includes("*")) return undefined;
  if (!isAbsolute(pattern)) return "A folder rule must be a full path inside the project folder.";
  if (!workingDirectory) return "The project folder is unknown, so a folder rule cannot be checked.";
  const literal = pattern.slice(0, pattern.indexOf("*"));
  const folder = literal.endsWith("/") || literal.endsWith(sep) ? literal.slice(0, -1) : dirname(literal);
  if (!isInside(workingDirectory, folder || sep)) return "A folder rule must stay inside the project folder.";
  return undefined;
}

function validateDomainPattern(pattern: string): string | undefined {
  const match = DOMAIN_RULE_RE.exec(pattern);
  if (!match) return "Write domain:<host> or domain:*.<host>.";
  if (match[1] && !match[2]!.includes(".")) return "A wildcard domain needs at least two labels after *.";
  return undefined;
}

/**
 * Validates an edited pattern against the request it would be saved for. The server calls this
 * again when the answer arrives, so the saved rule is never wider than what passed here.
 */
export function validateApprovalScope(request: ApprovalScopeRequest & { ruleContent: string }): ApprovalScopeValidation {
  const support = approvalScopeSupport(request);
  if (!support.editable) return { ok: false, message: support.reason };
  const pattern = request.ruleContent;
  if (!pattern.trim()) return { ok: false, message: "The rule is empty." };
  if (pattern !== pattern.trim() || /[\r\n]/.test(pattern)) {
    return { ok: false, message: "The rule must be one line without leading or trailing spaces." };
  }
  if (pattern.length > APPROVAL_SCOPE_MAX_LENGTH && request.toolName === "Bash") {
    return { ok: false, message: `The rule is longer than ${APPROVAL_SCOPE_MAX_LENGTH} characters.` };
  }
  const problem =
    request.toolName === "Bash"
      ? validateBashPattern(pattern, stringField(request.input, "command") ?? "")
      : request.toolName === "WebFetch"
        ? validateDomainPattern(pattern)
        : validatePathPattern(pattern, request.workingDirectory);
  if (problem) return { ok: false, message: problem };
  if (!matchApprovalScope({ ...request, ruleContent: pattern })) {
    return { ok: false, message: "The rule does not match this request." };
  }
  return { ok: true, rule: { toolName: request.toolName, ruleContent: pattern } };
}

function bashPresets(command: string): string[] {
  const trimmed = command.trim();
  const presets = [trimmed];
  const policy = resolveBashPermissionRulePolicy({ command: trimmed });
  for (const update of policy?.suggestedPermissionUpdates ?? []) {
    for (const rule of update.rules) if (rule.ruleContent) presets.push(rule.ruleContent);
  }
  const analysis = analyzeBashCommand(trimmed);
  const only = analysis.commands.length === 1 ? analysis.commands[0] : undefined;
  if (only && !only.hasRedirects && !only.hasDynamicWords && only.envAssignments.length === 0) {
    const argv = only.argv;
    for (let length = Math.min(3, argv.length - 1); length >= 1; length -= 1) {
      presets.push(`${argv.slice(0, length).join(" ")} *`);
    }
  }
  return presets;
}

function pathPresets(path: string, workingDirectory: string | undefined): string[] {
  const absolute = workingDirectory ? resolve(workingDirectory, path) : path;
  const presets = [absolute];
  if (!workingDirectory || !isInside(workingDirectory, absolute)) return presets;
  let folder = dirname(absolute);
  for (let index = 0; index < MAX_FOLDER_PRESETS && isInside(workingDirectory, folder); index += 1) {
    presets.push(`${folder === sep ? "" : folder}${sep}*`);
    if (resolve(folder) === resolve(workingDirectory)) break;
    folder = dirname(folder);
  }
  return presets;
}

function domainPresets(url: string): string[] {
  const subject = webFetchRuleSubjects(url)[0];
  if (!subject) return [];
  const host = subject.slice("domain:".length);
  const labels = host.split(".");
  return labels.length >= 3 ? [subject, `domain:*.${labels.slice(1).join(".")}`] : [subject];
}

/** Valid pattern choices for the editor, narrowest first. */
export function suggestApprovalScopes(request: ApprovalScopeRequest): string[] {
  if (!approvalScopeSupport(request).editable) return [];
  const candidates =
    request.toolName === "Bash"
      ? bashPresets(stringField(request.input, "command") ?? "")
      : request.toolName === "WebFetch"
        ? domainPresets(stringField(request.input, "url") ?? "")
        : pathPresets(pathOf(request) ?? "", request.workingDirectory);
  const seen = new Set<string>();
  const presets: string[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (validateApprovalScope({ ...request, ruleContent: candidate }).ok) presets.push(candidate);
    if (presets.length >= MAX_PRESETS) break;
  }
  return presets;
}

export interface ApprovalScopePreview {
  editable: boolean;
  valid: boolean;
  message?: string;
  matchesCurrent: boolean;
  /** One entry per recent input, in the order given. */
  recentMatches: boolean[];
  presets: string[];
}

/** The live preview of one typed pattern: validity, the current call and the recent calls. */
export function previewApprovalScope(
  request: ApprovalScopeRequest & { ruleContent: string; recentInputs?: readonly unknown[] },
): ApprovalScopePreview {
  const support = approvalScopeSupport(request);
  if (!support.editable) {
    return { editable: false, valid: false, message: support.reason, matchesCurrent: false, recentMatches: [], presets: [] };
  }
  const validation = validateApprovalScope(request);
  const pattern = request.ruleContent;
  const matches = (input: unknown) =>
    pattern.trim().length > 0 &&
    matchApprovalScope({ toolName: request.toolName, input, ruleContent: pattern, workingDirectory: request.workingDirectory });
  return {
    editable: true,
    valid: validation.ok,
    ...(validation.ok ? {} : { message: validation.message }),
    matchesCurrent: matches(request.input),
    recentMatches: (request.recentInputs ?? []).map((input) => (validation.ok ? matches(input) : false)),
    presets: suggestApprovalScopes(request),
  };
}
