// Run with: pnpm exec tsx --test packages/ui/src/lib/__tests__/skillToolOutput.test.ts
// Row 2183 — the collapsed skill card's fields come from the Skill tool result the handler
// already returns: the name from <skill_content>, the description from the loaded frontmatter,
// and the skill file path from the base-directory line. The body is never surfaced.
import assert from "node:assert/strict";
import test from "node:test";
import { parseSkillToolInfo } from "../skillToolOutput.js";

const LOADED = [
  '<skill_content name="deep-research">',
  "# Skill: deep-research",
  "",
  "---",
  "name: deep-research",
  'description: "Research a question across web sources and synthesize a cited report."',
  "---",
  "",
  "Run the research workflow below.",
  "",
  "Base directory for this skill: /Users/testuser/.orvlet/plugins/guide/skills/deep-research",
  "</skill_content>",
].join("\n");

test("reads name, description and skill file path from the loaded output", () => {
  assert.deepEqual(parseSkillToolInfo({ skill: "deep-research" }, LOADED), {
    name: "deep-research",
    description: "Research a question across web sources and synthesize a cited report.",
    baseDirectory: "/Users/testuser/.orvlet/plugins/guide/skills/deep-research",
    filePath: "/Users/testuser/.orvlet/plugins/guide/skills/deep-research/SKILL.md",
  });
});

test("an in-code skill has no file to open", () => {
  const output = ['<skill_content name="inline-helper">', "# Skill: inline-helper", "", "Do the thing.", "</skill_content>"].join("\n");
  assert.deepEqual(parseSkillToolInfo({ skill: "inline-helper" }, output), { name: "inline-helper" });
});

test("before the result arrives, the input name is all there is", () => {
  assert.deepEqual(parseSkillToolInfo({ skill: "teamwork" }, undefined), { name: "teamwork" });
  assert.deepEqual(parseSkillToolInfo(undefined, undefined), { name: "" });
});

test("an unquoted description and trailing slash on the base directory survive", () => {
  const output = [
    '<skill_content name="x">',
    "---",
    "description: Plain words here.",
    "---",
    "Base directory for this skill: /tmp/skills/x/",
    "</skill_content>",
  ].join("\n");
  assert.deepEqual(parseSkillToolInfo({ skill: "x" }, output), {
    name: "x",
    description: "Plain words here.",
    baseDirectory: "/tmp/skills/x/",
    filePath: "/tmp/skills/x/SKILL.md",
  });
});
