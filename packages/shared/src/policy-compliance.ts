/** Scores patches against repository policy files (specs/policy-compliance-eval.md). Pure. */
import { checkRule, type PairResult, type PairStatus } from "./policy-compliance-checks.js";
import { parseUnifiedDiff } from "./policy-compliance-diff.js";
import { extractPolicyRules, type PolicyRule, type UnscoredRule } from "./policy-compliance-rules.js";

export const POLICY_COMPLIANCE_FORMAT = "orvlet.policy-compliance";

export interface PolicyInput {
  path: string;
  text: string;
}
export interface PatchInput {
  id: string;
  diff: string;
  /** Post-patch text of touched files by repository path. */
  after?: Record<string, string>;
}

export interface RuleScore {
  id: string;
  kind: PolicyRule["kind"];
  policyPath: string;
  text: string;
  applicablePatches: number;
  violatingPatches: number;
  unscoredPatches: number;
  violationRate: number | null;
}
export interface PatchScore {
  id: string;
  files: string[];
  applicableRules: number;
  violations: number;
  violationRate: number | null;
  results: Array<{ ruleId: string; status: PairStatus; evidence: string[]; reason?: string }>;
}
export interface PolicyComplianceReport {
  format: typeof POLICY_COMPLIANCE_FORMAT;
  version: 1;
  summary: {
    patches: number;
    patchesWithViolation: number;
    patchViolationRate: number | null;
    scoredRules: number;
    unscoredRules: number;
  };
  perRule: RuleScore[];
  perPatch: PatchScore[];
  unscoredRules: UnscoredRule[];
  notes: string[];
}

const rate = (part: number, whole: number): number | null => (whole === 0 ? null : Math.round((part / whole) * 10000) / 10000);

export function scorePolicyCompliance(policies: PolicyInput[], patches: PatchInput[]): PolicyComplianceReport {
  const rules: PolicyRule[] = [];
  const unscoredRules: UnscoredRule[] = [];
  for (const policy of policies) {
    const extracted = extractPolicyRules(policy.path, policy.text);
    rules.push(...extracted.rules);
    unscoredRules.push(...extracted.unscored);
  }
  const perPatch: PatchScore[] = [];
  const pairs = new Map<string, PairResult[]>(rules.map((rule) => [rule.id, []]));
  for (const patch of patches) {
    const facts = { files: parseUnifiedDiff(patch.diff), after: patch.after ?? {} };
    const results = rules.map((rule) => {
      const result = checkRule(rule, facts);
      pairs.get(rule.id)?.push(result);
      return { ruleId: rule.id, ...result };
    });
    const applicable = results.filter((result) => result.status === "pass" || result.status === "violation");
    const violations = applicable.filter((result) => result.status === "violation").length;
    perPatch.push({
      id: patch.id,
      files: facts.files.map((file) => file.path),
      applicableRules: applicable.length,
      violations,
      violationRate: rate(violations, applicable.length),
      results: results.filter((result) => result.status !== "not_applicable"),
    });
  }
  const perRule = rules.map((rule): RuleScore => {
    const results = pairs.get(rule.id) ?? [];
    const applicable = results.filter((result) => result.status === "pass" || result.status === "violation").length;
    const violating = results.filter((result) => result.status === "violation").length;
    return {
      id: rule.id,
      kind: rule.kind,
      policyPath: rule.policyPath,
      text: rule.text,
      applicablePatches: applicable,
      violatingPatches: violating,
      unscoredPatches: results.filter((result) => result.status === "unscored").length,
      violationRate: rate(violating, applicable),
    };
  });
  const withViolation = perPatch.filter((patch) => patch.violations > 0).length;
  return {
    format: POLICY_COMPLIANCE_FORMAT,
    version: 1,
    summary: {
      patches: patches.length,
      patchesWithViolation: withViolation,
      patchViolationRate: rate(withViolation, patches.length),
      scoredRules: rules.length,
      unscoredRules: unscoredRules.length,
    },
    perRule,
    perPatch,
    unscoredRules,
    notes: [
      "Only rules with a deterministic checker are scored; every other policy sentence is listed unscored and never guessed.",
      "A spec-update pass proves a specs/*.md file was touched, not that it describes the change.",
    ],
  };
}
