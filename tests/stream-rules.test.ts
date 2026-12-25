// Run with: pnpm exec tsx --test tests/stream-rules.test.ts
// specs/stream-rules.md: file validation, refused regex forms, matching, the look-behind window,
// rule order and project rules gated by folder trust.
import assert from "node:assert/strict";
import test from "node:test";
import {
  STREAM_RULE_LOOKBEHIND_CHARS,
  buildStreamRuleCorrection,
  checkStreamRuleRegex,
  createStreamRuleMatcher,
  parseStreamRulesFile,
  parseStreamRulesText,
  resolveStreamRules,
} from "../packages/shared/src/stream-rules.ts";

const todo = { id: "no-todos", name: "No TODOs", match: "phrase" as const, pattern: "TODO: implement", correction: "Don't leave TODOs; implement it." };

test("a valid file keeps its rules; bad rules are dropped with a reason", () => {
  const { file, issues } = parseStreamRulesFile({
    version: 1,
    maxRetriesPerTurn: 3,
    rules: [
      todo,
      { ...todo, id: "no-todos" },
      { id: "Bad Id", match: "phrase", pattern: "x", correction: "y" },
      { id: "nested", match: "regex", pattern: "(a+)+b", correction: "y" },
      { id: "backref", match: "regex", pattern: "(a)\\1", correction: "y" },
      { id: "broken", match: "regex", pattern: "(", correction: "y" },
      { id: "perm", match: "phrase", pattern: "x", correction: "y", permissionMode: "yolo" },
    ],
  });
  assert.deepEqual(file.rules.map((rule) => rule.id), ["no-todos"]);
  assert.equal(file.maxRetriesPerTurn, 3);
  assert.deepEqual(issues.map((issue) => issue.id ?? issue.index), ["no-todos", "Bad Id", "nested", "backref", "broken", "perm"]);
  assert.deepEqual(parseStreamRulesFile({ version: 2, rules: [todo] }).file.rules, []);
  assert.deepEqual(parseStreamRulesText("{not json").file.rules, []);
  assert.equal(parseStreamRulesFile({ version: 1, rules: [], maxRetriesPerTurn: 9 }).file.maxRetriesPerTurn, undefined);
});

test("refused regular expressions", () => {
  assert.equal(checkStreamRuleRegex("TODO:\\s*implement"), null);
  assert.match(checkStreamRuleRegex("(a*)*") ?? "", /Nested/u);
  assert.match(checkStreamRuleRegex("(.{1,9})+") ?? "", /Nested/u);
  assert.match(checkStreamRuleRegex("(?<x>a)\\k<x>") ?? "", /Backreferences/u);
  assert.match(checkStreamRuleRegex("x".repeat(201)) ?? "", /longer/u);
});

test("phrases match literally and ignore case; regexes use i and u", () => {
  const matcher = createStreamRuleMatcher([
    { ...todo, source: "user" },
    { id: "stub", match: "regex", pattern: "not\\s+implemented", correction: "Implement it.", source: "user" },
  ]);
  assert.equal(matcher.push("Here is the code. "), null);
  const match = matcher.push("// todo: IMPLEMENT this");
  assert.deepEqual(match, {
    ruleId: "no-todos",
    ruleName: "No TODOs",
    source: "user",
    correction: "Don't leave TODOs; implement it.",
    excerpt: "todo: IMPLEMENT",
  });
  assert.equal(createStreamRuleMatcher([{ ...todo, pattern: "a.b", source: "user" }]).push("axb"), null, "a phrase is literal");
  assert.equal(createStreamRuleMatcher([{ id: "r", match: "regex", pattern: "a.b", correction: "c", source: "user" }]).push("axb")?.ruleId, "r");
});

test("a match may span deltas within the look-behind window", () => {
  const matcher = createStreamRuleMatcher([{ ...todo, source: "user" }]);
  assert.equal(matcher.push("text TODO"), null);
  assert.equal(matcher.push(": impl"), null);
  assert.equal(matcher.push("ement")?.ruleId, "no-todos");
  const spanning = createStreamRuleMatcher([{ ...todo, source: "user" }]);
  spanning.push("x TODO: imp");
  assert.equal(spanning.push("lement")?.ruleId, "no-todos");
  const far = createStreamRuleMatcher([{ ...todo, source: "user" }]);
  far.push("TODO: ");
  far.push("y".repeat(STREAM_RULE_LOOKBEHIND_CHARS + 10));
  assert.equal(far.push("implement"), null, "earlier text beyond the window is not seen");
  assert.equal(far.push(" TODO: implement")?.ruleId, "no-todos");
});

test("user rules come first; project rules apply only in a trusted folder and cannot raise retries", () => {
  const user = parseStreamRulesFile({ version: 1, rules: [{ ...todo, id: "user-rule" }] }).file;
  const project = parseStreamRulesFile({
    version: 1,
    maxRetriesPerTurn: 5,
    rules: [{ ...todo, id: "project-rule" }, { ...todo, id: "off", enabled: false }],
  }).file;
  const trusted = resolveStreamRules({ user, project, projectTrusted: true });
  assert.deepEqual(trusted.rules.map((rule) => [rule.id, rule.source]), [["user-rule", "user"], ["project-rule", "project"]]);
  assert.equal(trusted.maxRetriesPerTurn, 2);
  assert.equal(createStreamRuleMatcher(trusted.rules).push("TODO: implement")?.ruleId, "user-rule");
  const untrusted = resolveStreamRules({ user, project, projectTrusted: false });
  assert.deepEqual(untrusted.rules.map((rule) => rule.id), ["user-rule"]);
  assert.equal(buildStreamRuleCorrection({ ruleName: "No TODOs", correction: "Implement it." }), 'Stream rule "No TODOs": Implement it.');
});
