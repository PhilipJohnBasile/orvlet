// Project permission rules in Settings (specs/tool-approvals.md, "Rule reasons and the rule
// tester"): read and replace a project's rules on the host that runs the workspace, and test a
// shell command against them. Runtime-validated on both sides.

import { z } from "zod";
import { orvletWorkspaceRefSchema } from "../orvlet-protocol-legacy-types.js";
import { artifactReviewPolicySchema } from "../review-feedback.js";

export const orvletPermissionRulesMethods = {
  get: "permissions/rules/get",
  update: "permissions/rules/update",
  test: "permissions/rules/test",
  scopePreview: "permissions/scope/preview",
  /** Suggested rules and reviewer notes from local history (specs/tool-approvals.md). */
  propose: "permissions/rules/propose",
} as const;

export const orvletPermissionRulesProposeParamsSchema = z
  .object({ workspace: orvletWorkspaceRefSchema })
  .strict();

export const orvletPermissionRulesProposeResultSchema = z
  .object({
    rules: z
      .array(
        z
          .object({
            toolName: z.literal("Bash"),
            ruleContent: z.string().min(1).max(300),
            count: z.number().int().positive(),
            reason: z.string().max(300),
          })
          .strict(),
      )
      .max(50),
    notProposed: z
      .array(
        z
          .object({
            toolName: z.string().max(200),
            summary: z.string().max(400),
            count: z.number().int().positive(),
            why: z.enum(["writes_or_unknown", "network", "already_allowed", "not_a_command_tool"]),
          })
          .strict(),
      )
      .max(50),
    /** Lines for the approval reviewer's instructions; the user edits them before saving. */
    notes: z.array(z.string().max(500)).max(20),
    scannedSessions: z.number().int().nonnegative(),
    scannedCalls: z.number().int().nonnegative(),
  })
  .strict();
export type OrvletPermissionRulesProposeResult = z.infer<typeof orvletPermissionRulesProposeResultSchema>;

/**
 * Answer content key of an "Always allow in this project" answer with an edited rule pattern
 * (`{ approvalScope: { ruleContent } }`, specs/tool-approvals.md, "Editable approval scope").
 */
export const APPROVAL_SCOPE_CONTENT_KEY = "approvalScope";
export const APPROVAL_SCOPE_RECENT_CALLS_MAX = 20;

export const PERMISSION_RULE_REASON_MAX_CHARS = 300;
const MAX_RULES_PER_BEHAVIOR = 500;

export const orvletEditablePermissionRuleSchema = z
  .object({
    toolName: z.string().trim().min(1).max(200),
    ruleContent: z.string().max(4000).optional(),
    reason: z.string().max(PERMISSION_RULE_REASON_MAX_CHARS).optional(),
  })
  .strict();
export type OrvletEditablePermissionRule = z.infer<typeof orvletEditablePermissionRuleSchema>;

export const orvletProjectPermissionRulesSchema = z
  .object({
    allow: z.array(orvletEditablePermissionRuleSchema).max(MAX_RULES_PER_BEHAVIOR),
    ask: z.array(orvletEditablePermissionRuleSchema).max(MAX_RULES_PER_BEHAVIOR),
    deny: z.array(orvletEditablePermissionRuleSchema).max(MAX_RULES_PER_BEHAVIOR),
  })
  .strict();
export type OrvletProjectPermissionRules = z.infer<typeof orvletProjectPermissionRulesSchema>;

export const orvletPermissionRulesGetParamsSchema = z
  .object({ workspace: orvletWorkspaceRefSchema })
  .strict();
export type OrvletPermissionRulesGetParams = z.infer<typeof orvletPermissionRulesGetParamsSchema>;

export const orvletPermissionRulesGetResultSchema = z
  .object({
    rules: orvletProjectPermissionRulesSchema,
    /** Digest of the rules; an update must name the digest it was based on. */
    digest: z.string().min(1),
    /** The project's artifact review policy (specs/review-feedback.md); `never` when unset. */
    artifactReview: artifactReviewPolicySchema.optional(),
  })
  .strict();
export type OrvletPermissionRulesGetResult = z.infer<typeof orvletPermissionRulesGetResultSchema>;

export const orvletPermissionRulesUpdateParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    rules: orvletProjectPermissionRulesSchema,
    expectedDigest: z.string().min(1),
    /** Replaces the artifact review policy when present (specs/review-feedback.md). */
    artifactReview: artifactReviewPolicySchema.optional(),
  })
  .strict();
export type OrvletPermissionRulesUpdateParams = z.infer<
  typeof orvletPermissionRulesUpdateParamsSchema
>;

export const orvletPermissionRulesUpdateResultSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      rules: orvletProjectPermissionRulesSchema,
      digest: z.string().min(1),
      artifactReview: artifactReviewPolicySchema.optional(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      /** `invalid`: a rule names an input field the tool does not have (specs/approval-controls.md). */
      reason: z.enum(["changed", "unavailable", "invalid"]),
      message: z.string(),
    })
    .strict(),
]);
export type OrvletPermissionRulesUpdateResult = z.infer<
  typeof orvletPermissionRulesUpdateResultSchema
>;

export const orvletPermissionRulesTestParamsSchema = z
  .object({ workspace: orvletWorkspaceRefSchema, command: z.string().min(1).max(10_000) })
  .strict();
export type OrvletPermissionRulesTestParams = z.infer<typeof orvletPermissionRulesTestParamsSchema>;

export const orvletPermissionRulesTestResultSchema = z
  .object({
    behavior: z.enum(["allow", "ask", "deny", "none"]),
    rule: orvletEditablePermissionRuleSchema.optional(),
    matchingRules: z.array(orvletEditablePermissionRuleSchema),
    /** Deny/ask for a line the rules cannot follow, such as a shell script file. */
    failClosed: z.literal(true).optional(),
  })
  .strict();
export type OrvletPermissionRulesTestResult = z.infer<typeof orvletPermissionRulesTestResultSchema>;

/** Live preview of an edited "Always allow" rule against the current and recent calls. */
export const orvletApprovalScopePreviewParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    toolName: z.string().trim().min(1).max(200),
    input: z.unknown(),
    ruleContent: z.string().max(4000),
    riskLevel: z.enum(["low", "medium", "high", "critical"]).optional(),
    optionsPolicy: z.string().max(100).optional(),
    recentInputs: z.array(z.unknown()).max(APPROVAL_SCOPE_RECENT_CALLS_MAX).optional(),
  })
  .strict();
export type OrvletApprovalScopePreviewParams = z.infer<typeof orvletApprovalScopePreviewParamsSchema>;

export const orvletApprovalScopePreviewResultSchema = z
  .object({
    editable: z.boolean(),
    valid: z.boolean(),
    message: z.string().optional(),
    matchesCurrent: z.boolean(),
    recentMatches: z.array(z.boolean()).max(APPROVAL_SCOPE_RECENT_CALLS_MAX),
    presets: z.array(z.string()).max(10),
  })
  .strict();
export type OrvletApprovalScopePreviewResult = z.infer<typeof orvletApprovalScopePreviewResultSchema>;

/** One line for a rule, as the page and the tester show it: `Bash(npm:*)`. */
export function formatPermissionRuleLabel(rule: Pick<OrvletEditablePermissionRule, "toolName" | "ruleContent">): string {
  return rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName;
}
