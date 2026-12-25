// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/skills-section-orvlet-guide-row1682.test.ts
// specs/orvlet-guide-skill.md (row 1682): when the official bundled guide skill is available, a
// system-prompt rule tells the model to load it for questions about Orvlet itself; a project or
// user skill that only borrows the name gets no such rule.
import assert from "node:assert/strict";
import test from "node:test";
import type { SkillMetadata } from "@orvlet/contracts";
import { buildOrvletGuideRuleSection, buildSkillsSection } from "../src/context/sections/skills.ts";

function skill(overrides: Partial<SkillMetadata>): SkillMetadata {
  return {
    name: "orvlet-guide",
    description: "Answers questions about Orvlet.",
    path: "/plugins/orvlet-guide/skills/orvlet-guide/SKILL.md",
    directory: "/plugins/orvlet-guide/skills/orvlet-guide",
    rootPath: "/plugins/orvlet-guide/skills",
    scope: "system",
    source: "plugin",
    safeToAutoLoad: false,
    frontmatterKeys: ["name", "description"],
    ...overrides,
  } as SkillMetadata;
}
const OFFICIAL = { qualifiedName: "orvlet-guide:orvlet-guide", pluginName: "orvlet-guide", pluginId: "orvlet-guide@orvlet-plugins-official" };
const RULE = /When the user asks about Orvlet itself .* call the Skill tool with skill "orvlet-guide:orvlet-guide"/u;
const outcome = (skills: SkillMetadata[]) => ({ skills, diagnostics: [] }) as never;

test("the official guide skill adds a system-prompt routing rule", () => {
  const section = buildOrvletGuideRuleSection(outcome([skill(OFFICIAL)]));
  assert.ok(section);
  assert.equal(section.injectionTarget, "system");
  assert.match(section.content, RULE);
  assert.match(section.content, /Never answer those questions from memory/u);
  // The listing itself is unchanged.
  assert.doesNotMatch(buildSkillsSection({ outcome: outcome([skill(OFFICIAL)]) })!.content, RULE);
});

test("a project skill or another plugin's skill of the same name gets no rule", () => {
  assert.equal(buildOrvletGuideRuleSection(outcome([skill({ scope: "project", source: "orvlet" })])), null);
  assert.equal(buildOrvletGuideRuleSection(outcome([skill({ ...OFFICIAL, pluginId: "orvlet-guide@someone-else" })])), null);
  assert.equal(buildOrvletGuideRuleSection(outcome([])), null);
});
