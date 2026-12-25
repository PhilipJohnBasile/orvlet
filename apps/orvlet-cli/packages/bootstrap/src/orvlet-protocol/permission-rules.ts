// Project permission rules in Settings (specs/tool-approvals.md, "Rule reasons and the rule
// tester"): the rules live in this agent's session store under the workspace's project id, exactly
// where "Always allow in this project" stores them. Updates are refused when the rules changed since
// they were read; the tester evaluates a command with the runtime's own Bash rule policy.

import { createHash } from "node:crypto";
import type { PermissionRuleValue, PermissionRuleset } from "@orvlet/contracts";
import {
  builtInTools,
  inputSchemaFieldNames,
  parameterRuleProblem,
  previewApprovalScope,
  testCommandAgainstPermissionRules,
} from "@orvlet/core";
import {
  orvletApprovalScopePreviewParamsSchema,
  parseArtifactReviewPolicy,
  type ArtifactReviewPolicy,
  type OrvletApprovalScopePreviewResult,
  orvletPermissionRulesGetParamsSchema,
  orvletPermissionRulesTestParamsSchema,
  orvletPermissionRulesUpdateParamsSchema,
  type OrvletEditablePermissionRule,
  type OrvletPermissionRulesGetResult,
  type OrvletPermissionRulesTestResult,
  type OrvletPermissionRulesUpdateResult,
  type OrvletProjectPermissionRules,
} from "@orvlet/shared";
import { projectIdFromDirectory } from "../app/paths.js";
import { ProtocolRequestError, parseParams, type OrvletProtocolAgentServerContext } from "./server-types.js";

const BEHAVIORS = ["allow", "ask", "deny"] as const;

/** The ruleset field that holds the artifact review policy (specs/review-feedback.md). */
export const ARTIFACT_REVIEW_RULESET_KEY = "artifactReview";

function artifactReviewOf(ruleset: PermissionRuleset | null): ArtifactReviewPolicy {
  return parseArtifactReviewPolicy(ruleset?.[ARTIFACT_REVIEW_RULESET_KEY]);
}

function editableRule(rule: PermissionRuleValue): OrvletEditablePermissionRule {
  const reason = rule.reason?.trim();
  return {
    toolName: rule.toolName,
    ...(rule.ruleContent !== undefined && rule.ruleContent !== "" ? { ruleContent: rule.ruleContent } : {}),
    ...(reason ? { reason } : {}),
  };
}

/** The editable view of a stored ruleset; entries without a tool name are left out. */
export function toEditablePermissionRules(ruleset: PermissionRuleset | null): OrvletProjectPermissionRules {
  const read = (behavior: (typeof BEHAVIORS)[number]) =>
    (Array.isArray(ruleset?.[behavior]) ? ruleset[behavior] : [])
      .filter((rule): rule is PermissionRuleValue => typeof rule?.toolName === "string" && rule.toolName.trim().length > 0)
      .map(editableRule);
  return { allow: read("allow"), ask: read("ask"), deny: read("deny") };
}

/**
 * Settings edits tool, pattern and reason only. A kept rule keeps the MCP tool definition it was
 * made for (specs/tool-approvals.md, "When an always-allowed MCP tool changes"), so editing other
 * rules never makes an old approval cover a changed tool.
 */
export function keepToolDefinitions(
  next: OrvletProjectPermissionRules,
  current: PermissionRuleset | null,
): Record<(typeof BEHAVIORS)[number], PermissionRuleValue[]> {
  const pick = (behavior: (typeof BEHAVIORS)[number]): PermissionRuleValue[] => {
    const stored = Array.isArray(current?.[behavior]) ? current[behavior] : [];
    return next[behavior].map((rule) => {
      const match = stored.find(
        (candidate) =>
          candidate?.toolDefinition &&
          candidate.toolName === rule.toolName &&
          (candidate.ruleContent ?? "") === (rule.ruleContent ?? ""),
      );
      return match?.toolDefinition ? { ...rule, toolDefinition: match.toolDefinition } : rule;
    });
  };
  return { allow: pick("allow"), ask: pick("ask"), deny: pick("deny") };
}

export function permissionRulesDigest(rules: OrvletProjectPermissionRules): string {
  return createHash("sha256").update(JSON.stringify(rules)).digest("hex");
}

function requireSessionStore(context: OrvletProtocolAgentServerContext) {
  const store = context.deps.sessionStore;
  if (!store) throw new ProtocolRequestError(-32003, "Permission rules need the agent's session store");
  return store;
}

export async function getProjectPermissionRulesOp(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletPermissionRulesGetResult> {
  const params = parseParams(orvletPermissionRulesGetParamsSchema, rawParams);
  const store = requireSessionStore(context);
  const ruleset = await store.getProjectPermission(projectIdFromDirectory(params.workspace.workspacePath));
  const rules = toEditablePermissionRules(ruleset);
  return { rules, digest: permissionRulesDigest(rules), artifactReview: artifactReviewOf(ruleset) };
}

/** Input field names of a built-in tool, from its own input schema; undefined for other tools. */
export function builtInToolInputFields(toolName: string): readonly string[] | undefined {
  const entry = builtInTools.find((tool) => tool.metadata.name === toolName || tool.aliases?.includes(toolName));
  return entry ? inputSchemaFieldNames(entry.inputSchema) : undefined;
}

export async function updateProjectPermissionRulesOp(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletPermissionRulesUpdateResult> {
  const params = parseParams(orvletPermissionRulesUpdateParamsSchema, rawParams);
  const store = requireSessionStore(context);
  const projectID = projectIdFromDirectory(params.workspace.workspacePath);
  const current = await store.getProjectPermission(projectID);
  if (permissionRulesDigest(toEditablePermissionRules(current)) !== params.expectedDigest) {
    return {
      ok: false,
      reason: "changed",
      message: "The rules changed since you opened them. Reload to see the current rules.",
    };
  }
  // `Tool(field:value)` rules must name an input field of a built-in tool (specs/approval-controls.md).
  for (const behavior of ["deny", "ask", "allow"] as const) {
    for (const rule of params.rules[behavior]) {
      const problem = parameterRuleProblem(rule.toolName, rule.ruleContent, builtInToolInputFields);
      if (problem) return { ok: false, reason: "invalid", message: problem };
    }
  }
  const next = keepToolDefinitions(toEditablePermissionRules({ version: 1, ...params.rules }), current);
  // Keep every other field of the stored ruleset (its mode and any future keys).
  await store.saveProjectPermission({
    projectID,
    permission: {
      ...current,
      version: 1,
      ...next,
      ...(params.artifactReview ? { [ARTIFACT_REVIEW_RULESET_KEY]: params.artifactReview } : {}),
    },
  });
  const stored = await store.getProjectPermission(projectID);
  const saved = toEditablePermissionRules(stored);
  return { ok: true, rules: saved, digest: permissionRulesDigest(saved), artifactReview: artifactReviewOf(stored) };
}

export async function testProjectPermissionRulesOp(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletPermissionRulesTestResult> {
  const params = parseParams(orvletPermissionRulesTestParamsSchema, rawParams);
  const store = requireSessionStore(context);
  const ruleset = await store.getProjectPermission(projectIdFromDirectory(params.workspace.workspacePath));
  const result = testCommandAgainstPermissionRules(params.command, ruleset);
  return {
    behavior: result.behavior,
    ...(result.rule ? { rule: editableRule(result.rule) } : {}),
    matchingRules: result.matchingRules.map(editableRule),
    ...(result.failClosed ? { failClosed: true as const } : {}),
  };
}

/**
 * Live preview of an edited "Always allow" rule (specs/tool-approvals.md, "Editable approval
 * scope"): the runtime's own matcher against the current call and the task's recent calls. It never
 * stores anything; the answer is validated again by the core before a rule is saved.
 */
export function previewApprovalScopeOp(rawParams: unknown): OrvletApprovalScopePreviewResult {
  const params = parseParams(orvletApprovalScopePreviewParamsSchema, rawParams);
  return previewApprovalScope({
    toolName: params.toolName,
    input: params.input,
    ruleContent: params.ruleContent,
    workingDirectory: params.workspace.workspacePath,
    ...(params.riskLevel ? { riskLevel: params.riskLevel } : {}),
    ...(params.optionsPolicy ? { optionsPolicy: params.optionsPolicy } : {}),
    recentInputs: params.recentInputs ?? [],
  });
}
