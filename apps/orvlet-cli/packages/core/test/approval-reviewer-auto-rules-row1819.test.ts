// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/approval-reviewer-auto-rules-row1819.test.ts
// Row 1819 (specs/approval-reviewer.md, "Auto mode rules"): defaults, editable lists, the hard-deny
// matcher, the reviewer prompt and the hard limit a user rule creates (no model call).
import assert from "node:assert/strict";
import test from "node:test";
import {
  BUILT_IN_REVIEWER_HARD_DENY,
  DEFAULT_REVIEWER_ALLOW_RULES,
  DEFAULT_REVIEWER_SOFT_DENY_RULES,
  appendReviewerDenial,
  approvalReviewerRulesSchema,
  effectiveReviewerRules,
  matchReviewerHardDeny,
  parseReviewerDenialLog,
  serializeReviewerDenialLog,
} from "@orvlet/shared/approval-reviewer-rules";
import { approvalReviewerSettingsSchema } from "@orvlet/shared/approval-reviewer";
import { classifyApprovalReviewerHardLimit } from "../src/permission/reviewer/hard-limits.ts";
import { buildApprovalReviewerMessages } from "../src/permission/reviewer/prompt.ts";
import { runApprovalReview } from "../src/permission/reviewer/review.ts";

test("lists default until edited; reset (an absent list) restores the defaults", () => {
  const defaults = effectiveReviewerRules(undefined);
  assert.deepEqual(defaults.allow, DEFAULT_REVIEWER_ALLOW_RULES);
  assert.deepEqual(defaults.softDeny, DEFAULT_REVIEWER_SOFT_DENY_RULES);
  assert.deepEqual(defaults.hardDeny, []);
  assert.deepEqual(defaults.customized, { allow: false, softDeny: false, hardDeny: false });
  const edited = effectiveReviewerRules({ allow: ["Running make"], hardDeny: ["Bash(git push*)"] });
  assert.deepEqual(edited.allow, ["Running make"]);
  assert.deepEqual(edited.softDeny, DEFAULT_REVIEWER_SOFT_DENY_RULES, "an unedited list keeps its default");
  assert.deepEqual(edited.customized, { allow: true, softDeny: false, hardDeny: true });
  assert.ok(BUILT_IN_REVIEWER_HARD_DENY.length >= 10);
  assert.equal(approvalReviewerSettingsSchema.safeParse({ version: 1, mode: "auto_review", rules: { allow: ["x"] } }).success, true);
  assert.equal(approvalReviewerRulesSchema.safeParse({ hardDeny: ["not a rule ((("] }).success, false);
  assert.equal(approvalReviewerRulesSchema.safeParse({ allow: Array.from({ length: 33 }, (_, index) => `rule ${index}`) }).success, false);
});

test("hard-deny patterns match the tool and any text of its input; chaining does not dodge them", () => {
  const rules = ["Bash(npm publish*)", "WebFetch(*.internal.example*)", "mcp__github__*"];
  assert.equal(matchReviewerHardDeny(rules, "Bash", { command: "npm publish --tag x" }), "Bash(npm publish*)");
  assert.equal(matchReviewerHardDeny(rules, "Bash", { command: "cd app && npm publish" }), "Bash(npm publish*)");
  assert.equal(matchReviewerHardDeny(rules, "Bash", { command: "npm test" }), undefined);
  assert.equal(matchReviewerHardDeny(rules, "WebFetch", { url: "https://wiki.internal.example/a" }), "WebFetch(*.internal.example*)");
  assert.equal(matchReviewerHardDeny(rules, "mcp__github__create_issue", {}), "mcp__github__*");
  assert.equal(matchReviewerHardDeny(["Bash(npm:*)"], "Bash", { command: "npm install" }), "Bash(npm:*)");
  assert.equal(matchReviewerHardDeny(["Read"], "Read", { file_path: "a" }), "Read");
  assert.equal(matchReviewerHardDeny(rules, "Read", { command: "npm publish" }), undefined, "another tool");
  assert.equal(matchReviewerHardDeny(undefined, "Bash", { command: "npm publish" }), undefined);
});

test("a user hard-deny rule is a hard limit: no model is asked", async () => {
  const facts = { toolName: "Bash", input: { command: "npm publish" }, riskLevel: "medium", workspaceRoot: "/work", userHardDeny: ["Bash(npm publish*)"] };
  assert.deepEqual(classifyApprovalReviewerHardLimit(facts), { limited: true, category: "user_rule", detail: "Bash(npm publish*)" });
  assert.equal(classifyApprovalReviewerHardLimit({ ...facts, input: { command: "ls" }, userHardDeny: ["Bash(npm publish*)"] }).limited, false, "a different command is not matched");
  let asked = 0;
  const outcome = await runApprovalReview({
    mode: "auto_review",
    timeoutMs: 1000,
    facts,
    generate: async () => {
      asked += 1;
      return '{"decision":"approve","risk":"low","reason":"ok"}';
    },
  });
  assert.deepEqual(outcome, { kind: "escalate", cause: "hard_limit", category: "user_rule" });
  assert.equal(asked, 0);
});

test("the reviewer prompt carries the allow and soft-deny lists: the defaults, or the user's edit", () => {
  const base = { mode: "auto_review" as const, toolName: "Bash", input: { command: "pnpm test" }, riskLevel: "medium" };
  const text = (rules?: Parameters<typeof buildApprovalReviewerMessages>[0]["rules"]) =>
    String(buildApprovalReviewerMessages({ ...base, ...(rules ? { rules } : {}) })[1]!.content);
  const defaults = text();
  assert.match(defaults, /Allow rules/u);
  assert.match(defaults, /- Running the project's own build, test, lint and type-check commands/u);
  assert.match(defaults, /Soft-deny rules/u);
  assert.match(defaults, /- Installing or updating software/u);
  const edited = text({ allow: ["Running make check"], softDeny: ["Touching the migrations folder"] });
  assert.match(edited, /- Running make check/u);
  assert.match(edited, /- Touching the migrations folder/u);
  assert.doesNotMatch(edited, /Installing or updating software/u);
  assert.doesNotMatch(edited, /Running the project's own build/u);
});

test("the denial log keeps the newest 50 and ignores a damaged file", () => {
  let log = parseReviewerDenialLog(undefined);
  for (let index = 0; index < 55; index += 1) {
    log = appendReviewerDenial(log, { at: new Date(2026, 9, 24, 0, index).toISOString(), toolName: "Bash", risk: "high", reason: `denied ${index}` });
  }
  assert.equal(log.length, 50);
  assert.equal(log[0]!.reason, "denied 54");
  assert.deepEqual(parseReviewerDenialLog(serializeReviewerDenialLog(log)), log);
  assert.deepEqual(parseReviewerDenialLog("{ not json"), []);
  assert.deepEqual(parseReviewerDenialLog('{"version":2,"denials":[]}'), []);
});
