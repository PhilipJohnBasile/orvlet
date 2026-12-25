// Run: pnpm exec tsx --test packages/shared/test/skillLoading.row2423.test.ts
// specs/skill-on-demand-loading.md (row 2423): the loading config and the plan of which skills go in the request.
import assert from "node:assert/strict";
import test from "node:test";
import {
  INLINE_SKILL_MAX_TOKENS,
  INLINE_SKILLS_MAX_TOKENS,
  formatInlineSkills,
  isSkillOnDemand,
  normalizeSkillLoading,
  planSkillLoading,
} from "../src/skill-loading.ts";

test("the config defaults to on demand and ignores bad values", () => {
  assert.deepEqual(normalizeSkillLoading(undefined), { mode: "on_demand", onDemand: [] });
  assert.deepEqual(normalizeSkillLoading({ mode: "everything", onDemand: "x" }), { mode: "on_demand", onDemand: [] });
  assert.deepEqual(normalizeSkillLoading({ mode: "inline", onDemand: [" a ", "A", 3, "", "b"] }), { mode: "inline", onDemand: ["a", "b"] });
});

test("a selected skill is on demand in both modes; others only in on_demand mode", () => {
  const inline = normalizeSkillLoading({ mode: "inline", onDemand: ["Beta"] });
  assert.equal(isSkillOnDemand({ name: "beta" }, inline), true, "case-insensitive");
  assert.equal(isSkillOnDemand({ name: "alpha" }, inline), false);
  assert.equal(isSkillOnDemand({ name: "alpha", qualifiedName: "pack:alpha" }, normalizeSkillLoading({ mode: "inline", onDemand: ["pack:alpha"] })), true, "qualified name");
  assert.equal(isSkillOnDemand({ name: "alpha" }, normalizeSkillLoading({ mode: "on_demand" })), true);
});

test("the plan puts unselected skills inline within the budget and reports what stays out", () => {
  const config = normalizeSkillLoading({ mode: "inline", onDemand: ["beta"] });
  const plan = planSkillLoading(
    [
      { name: "alpha", path: "/a", sizeBytes: 4000 },
      { name: "beta", path: "/b", sizeBytes: 8000 },
      { name: "huge", path: "/h", sizeBytes: INLINE_SKILL_MAX_TOKENS * 4 * 3 },
    ],
    config,
  );
  assert.deepEqual(plan.inline.map((entry) => [entry.name, entry.tokens, entry.truncated]), [["alpha", 1000, false], ["huge", INLINE_SKILL_MAX_TOKENS, true]]);
  assert.deepEqual(plan.selected, [{ name: "beta", path: "/b", tokens: 2000 }]);
  assert.equal(plan.savedTokens, 2000 + INLINE_SKILL_MAX_TOKENS * 2, "the selected skill plus the cut part of the huge one");
});

test("a skill that no longer fits the total budget stays on demand", () => {
  const config = normalizeSkillLoading({ mode: "inline" });
  const each = INLINE_SKILL_MAX_TOKENS * 4;
  const count = INLINE_SKILLS_MAX_TOKENS / INLINE_SKILL_MAX_TOKENS + 2;
  const plan = planSkillLoading(Array.from({ length: count }, (_, index) => ({ name: `s${index}`, path: `/s${index}`, sizeBytes: each })), config);
  assert.equal(plan.inline.length, 5);
  assert.deepEqual(plan.overBudget, ["s5", "s6"]);
  assert.equal(plan.savedTokens, 2 * INLINE_SKILL_MAX_TOKENS);
});

test("on_demand mode puts nothing inline but still reports the selected skills", () => {
  const plan = planSkillLoading([{ name: "a", path: "/a", sizeBytes: 400 }, { name: "b", path: "/b", sizeBytes: 800 }], normalizeSkillLoading({ onDemand: ["b"] }));
  assert.deepEqual(plan.inline, []);
  assert.deepEqual(plan.selected.map((entry) => entry.name), ["b"]);
  assert.equal(plan.savedTokens, 200);
});

test("inline text wraps each skill and cuts an oversized body with a pointer to the file", () => {
  const text = formatInlineSkills([
    { name: "a", path: "/skills/a/SKILL.md", content: "small body" },
    { name: "big", path: "/skills/big/SKILL.md", content: "x".repeat(INLINE_SKILL_MAX_TOKENS * 4 + 100) },
  ]);
  assert.match(text, /<skill name="a">\nsmall body\n<\/skill>/u);
  assert.match(text, /\[Skill truncated to fit the budget; full file: \/skills\/big\/SKILL\.md\]/u);
});
