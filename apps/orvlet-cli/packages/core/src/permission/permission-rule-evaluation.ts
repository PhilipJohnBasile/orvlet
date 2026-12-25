import {
  AMEND_WORKFLOW_TOOL_NAME,
  type PermissionRuleValue,
  type PermissionRuleset,
} from "@orvlet/contracts";
import type { ToolPermissionRulePolicy } from "../tool/types.js";
import { isWebFetchPreapprovedUrl } from "../tool/webfetch-preapproved.js";
import { webFetchRuleSubjects, wildcardToRegExp } from "./rule-matching.js";
import {
  FILE_PATH_RULE_FIELDS,
  filePathRuleSubjects,
  pathRuleMatches,
} from "./path-rule-matching.js";
import { pickReportedRule } from "./rule-reasons.js";
import { isParameterRuleFor, parameterRuleMatches } from "./parameter-rules.js";
import type {
  PermissionContext,
  PermissionBehavior,
  PermissionEvaluationState,
} from "./permission-evaluation-contract.js";

export function matchesProjectRules(state: PermissionEvaluationState,
    ruleset: PermissionRuleset | null | undefined,
    behavior: PermissionBehavior,
    context: PermissionContext,
    rulePolicy?: ToolPermissionRulePolicy,
    ruleKey?: string,
  ): boolean {
    const rules = ruleset?.[behavior];
    if (!Array.isArray(rules)) return false;
    const toolRules = rules.filter(
      (rule) =>
        matchesRuleToolName(state, rule.toolName, context.toolName) ||
        (ruleKey !== undefined && rule.toolName === ruleKey),
    );
    if (toolRules.length === 0) return false;
    // `Tool(field:value)` rules match the call's input field (parameter-rules.ts); the others keep
    // the tool's own matching.
    const fieldRules = toolRules.filter((rule) => isParameterRuleFor(rule, context.input));
    if (fieldRules.some((rule) => parameterRuleMatches(rule, context.input))) return true;
    const otherRules = fieldRules.length > 0 ? toolRules.filter((rule) => !fieldRules.includes(rule)) : toolRules;
    if (otherRules.length === 0) return false;
    if (rulePolicy) return rulePolicy.evaluateRules(behavior, otherRules, pathRuleOptions(state, context));
    return otherRules.some((rule) => matchesRule(state, rule, context, behavior));
  }

  /** The matching rule whose reason is reported (specs/tool-approvals.md, "Rule reasons"). */
export function reportedProjectRule(state: PermissionEvaluationState,
    ruleset: PermissionRuleset | null | undefined,
    behavior: PermissionBehavior,
    context: PermissionContext,
    rulePolicy?: ToolPermissionRulePolicy,
    ruleKey?: string,
  ): PermissionRuleValue | undefined {
    const rules = ruleset?.[behavior];
    if (!Array.isArray(rules)) return undefined;
    const matching = rules.filter(
      (rule) =>
        (matchesRuleToolName(state, rule.toolName, context.toolName) ||
          (ruleKey !== undefined && rule.toolName === ruleKey)) &&
        (isParameterRuleFor(rule, context.input)
          ? parameterRuleMatches(rule, context.input)
          : rulePolicy
            ? rulePolicy.evaluateRules(behavior, [rule], pathRuleOptions(state, context))
            : matchesRule(state, rule, context, behavior)),
    );
    return pickReportedRule(matching);
  }

function pathRuleOptions(_state: PermissionEvaluationState, context: PermissionContext): { caseInsensitivePaths?: boolean } {
    return context.caseInsensitivePaths ? { caseInsensitivePaths: true } : {};
  }

function matchesRule(state: PermissionEvaluationState,
    rule: PermissionRuleValue,
    context: PermissionContext,
    behavior: PermissionBehavior,
  ): boolean {
    if (!matchesRuleToolName(state, rule.toolName, context.toolName)) return false;
    if (!rule.ruleContent) return true;

    // File tools: the path as written, normalized inside the working folder and absolute
    // (specs/tool-approvals.md, "Path rules for file tools").
    const pathField = FILE_PATH_RULE_FIELDS.get(context.toolName);
    const record =
      context.input && typeof context.input === "object" ? (context.input as Record<string, unknown>) : undefined;
    const path = pathField ? record?.[pathField] : undefined;
    if (typeof path === "string" && path.length > 0) {
      return pathRuleMatches(
        filePathRuleSubjects(path, context.workingDirectory),
        rule.ruleContent,
        behavior,
        pathRuleOptions(state, context),
      );
    }

    const subjects = ruleSubjects(state, context.input, context.toolName);
    if (subjects.length === 0) return false;

    return subjects.some((subject) => matchesRuleContent(state, subject, rule.ruleContent!));
  }

function matchesRuleToolName(_state: PermissionEvaluationState, ruleToolName: string, contextToolName: string): boolean {
    if (ruleToolName === contextToolName) return true;
    // Edit rules also cover Write, HashlineEdit (specs/hashline-edits.md) and GenerateImage (a PNG in
    // the workspace, specs/orvlet-engine-images.md).
    return (
      (contextToolName === "Write" || contextToolName === "HashlineEdit" || contextToolName === "GenerateImage") &&
      ruleToolName === "Edit"
    );
  }

function ruleSubjects(_state: PermissionEvaluationState, input: unknown, toolName: string): string[] {
    if (typeof input === "string") return [input];
    if (!input || typeof input !== "object") return [];

    const record = input as Record<string, unknown>;
    if (toolName === "WebFetch" && typeof record.url === "string") {
      return webFetchRuleSubjects(record.url);
    }

    for (const key of ["command", "url", "file_path", "notebook_path", "path", "pattern", "patch_text"]) {
      const value = record[key];
      if (typeof value === "string") return [value];
    }

    return [];
  }

export function isPreapprovedWebFetchRequest(_state: PermissionEvaluationState, context: PermissionContext): boolean {
    if (context.toolName !== "WebFetch") return false;
    if (!context.input || typeof context.input !== "object") return false;
    const url = (context.input as Record<string, unknown>).url;
    return typeof url === "string" && isWebFetchPreapprovedUrl(url);
  }

function matchesRuleContent(_state: PermissionEvaluationState, subject: string, ruleContent: string): boolean {
    if (ruleContent.endsWith(":*")) {
      const prefix = ruleContent.slice(0, -2);
      return (
        subject === prefix || subject.startsWith(`${prefix} `) || subject.startsWith(`${prefix}\t`)
      );
    }

    if (ruleContent.includes("*")) {
      return wildcardToRegExp(ruleContent).test(subject);
    }

    return subject === ruleContent;
  }

  /**
   * alwaysAsk overrides mode-based allow paths, including yolo and plan read-only,
   * but never overrides a hard deny. Check those denies before returning ask.
   * disallowedTools is an explicit user prohibition; project deny follows the
   * beforeAsk policy, and auto mode remains blocked because it is unimplemented.
   * Otherwise a disabled tool could become executable after a single approval.
   * This special ordering applies only to alwaysAsk tools; it does not reorder
   * ordinary checks, including the existing yolo/disallowedTools relationship.
   */
  /** AmendWorkflow with journal-backed ownership and no explicit user stop. */
export function isOwnedWorkflowAmend(_state: PermissionEvaluationState, context: PermissionContext): boolean {
    if (context.toolName !== AMEND_WORKFLOW_TOOL_NAME) return false;
    if (!context.input || typeof context.input !== "object") return false;
    const predecessor = (context.input as Record<string, unknown>).predecessor;
    if (!predecessor || typeof predecessor !== "object") return false;
    const facts = predecessor as Record<string, unknown>;
    return facts.owned_by_this_session === true && facts.stop_reason !== "user";
  }
