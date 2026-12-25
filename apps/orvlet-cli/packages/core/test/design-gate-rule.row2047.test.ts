// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/design-gate-rule.row2047.test.ts
// specs/design-gate.md (row 2047): with the official bundled workflow skills listed, a system-prompt rule
// sends feature, behavior and bug-fix work through the router first; it is on by default, off when the
// user turned the gate off, and never added for look-alike skills, compact prompts or workflow actors.
import assert from "node:assert/strict";
import test from "node:test";
import type { SkillLoadOutcome, SkillMetadata } from "@orvlet/contracts";
import { ContextBuilder } from "../src/context/builder.ts";
import { askUserQuestionToolEntry } from "../src/tool/handlers/ask-user-question.ts";
import { buildDesignGateRuleSection } from "../src/context/sections/skills.ts";

const OFFICIAL = { pluginName: "orvlet-guide", pluginId: "orvlet-guide@orvlet-plugins-official" };
function skill(name: string, overrides: Partial<SkillMetadata> = {}): SkillMetadata {
  return {
    name,
    qualifiedName: `orvlet-guide:${name}`,
    description: `${name} skill`,
    path: `/plugins/orvlet-guide/skills/${name}/SKILL.md`,
    directory: `/plugins/orvlet-guide/skills/${name}`,
    rootPath: "/plugins/orvlet-guide/skills",
    scope: "system",
    source: "plugin",
    safeToAutoLoad: false,
    frontmatterKeys: ["name", "description"],
    ...OFFICIAL,
    ...overrides,
  } as SkillMetadata;
}
const outcome = (skills: SkillMetadata[]): SkillLoadOutcome => ({ skills, diagnostics: [], totalDiscovered: skills.length });
const BOTH = outcome([skill("choosing-a-workflow"), skill("brainstorming")]);
const envInfo = { cwd: "/work", platform: "darwin", shell: "zsh", osVersion: "x", nodeVersion: "v24" };
const base = { workingDirectory: "/work", envInfo, skills: BOTH, guidanceToolNames: ["Skill"] };
const prompt = (extra: Record<string, unknown> = {}) =>
  new ContextBuilder({ ...base, ...extra } as never).build().sections.map((section) => section.content).join("\n");

test("the rule names the router skill and the gate's promises", () => {
  const section = buildDesignGateRuleSection(BOTH);
  assert.ok(section);
  assert.equal(section.injectionTarget, "system");
  assert.match(section.content, /call the Skill tool with skill "orvlet-guide:choosing-a-workflow"/u);
  assert.match(section.content, /you edit no source files until the user accepts the design/u);
  assert.match(section.content, /showing the alternatives you rejected and why/u);
  assert.match(section.content, /undocumented, documented wrongly, wrong only in the code, or really a feature/u);
  assert.match(section.content, /raw project idea in an empty folder/u);
  assert.match(section.content, /Typo, documentation-only, configuration-only and rename requests/u);
});

test("it needs both official skills; a project skill or another plugin's skill of the same name gets nothing", () => {
  assert.equal(buildDesignGateRuleSection(outcome([skill("brainstorming")])), null);
  assert.equal(buildDesignGateRuleSection(outcome([skill("choosing-a-workflow")])), null);
  assert.equal(buildDesignGateRuleSection(outcome([skill("choosing-a-workflow", { pluginId: "x@someone-else" }), skill("brainstorming")])), null);
  assert.equal(
    buildDesignGateRuleSection(outcome([skill("choosing-a-workflow", { scope: "project", source: "orvlet", pluginId: undefined, qualifiedName: undefined }), skill("brainstorming")])),
    null,
  );
  assert.equal(buildDesignGateRuleSection(outcome([])), null);
});

test("the gate is on by default and off only when the setting says false", () => {
  assert.match(prompt(), /# Design gate/u);
  assert.match(prompt({ designGateEnabled: true }), /# Design gate/u);
  assert.doesNotMatch(prompt({ designGateEnabled: false }), /# Design gate/u);
});

test("compact prompts, a turned-off skill catalog and workflow actors carry no gate", () => {
  assert.doesNotMatch(prompt({ promptProfile: "compact" }), /# Design gate/u);
  assert.doesNotMatch(prompt({ skillInstructionsEnabled: false }), /# Design gate/u);
  assert.doesNotMatch(prompt({ workflowActor: { id: "actor" } }), /# Design gate/u);
});

// Row 2098: exercise production prompt assembly, including official identity and availability.
test("new-project routing loads the available official interview and keeps its save/review ordering", () => {
  const skills = outcome([...BOTH.skills, skill("starting-a-new-project")]);
  const text = prompt({ skills });
  assert.match(text, /after the router call the Skill tool with skill "orvlet-guide:starting-a-new-project" before drafting or writing/u);
  assert.match(text, /confirm or correct it with AskUserQuestion/u);
  assert.match(text, /Save settled sections incrementally/u);
  assert.match(text, /keeping status draft until the user reviews and approves/u);
  assert.match(text, /actual task workspace/u);
  assert.match(text, /Loading writing-specs alone does not run this interview/u);
  assert.match(text, /For an existing product, the brainstorming workflow/u);
  for (const settings of [{ designGateEnabled: false }, { promptProfile: "compact" }, { skillInstructionsEnabled: false }, { workflowActor: { id: "actor" } }]) {
    assert.doesNotMatch(prompt({ skills, ...settings }), /after the router call the Skill tool/u);
  }
});

test("missing and look-alike interviews do not receive an official routing instruction", () => {
  for (const skills of [BOTH, outcome([...BOTH.skills, skill("starting-a-new-project", { pluginId: "other@source" })])]) {
    const section = buildDesignGateRuleSection(skills);
    assert.ok(section);
    assert.doesNotMatch(section.content, /orvlet-guide:starting-a-new-project/u);
  }
});

test("the production question tool permits required interview confirmations and reserves answers for the user", () => {
  assert.match(askUserQuestionToolEntry.metadata.description, /A plausible default does not replace required user confirmation/u);
  assert.match(askUserQuestionToolEntry.metadata.description, /review of the complete document before activation/u);
  assert.doesNotMatch(askUserQuestionToolEntry.metadata.description, /only when you are blocked/u);
  const properties = (askUserQuestionToolEntry.inputSchema as { properties: Record<string, { description?: string }> }).properties;
  for (const field of ["answers", "annotations", "metadata"]) assert.match(properties[field]!.description!, /Omit this field/u);
});

test("the advertised question counts agree with runtime admission", () => {
  const properties = (askUserQuestionToolEntry.inputSchema as { properties: Record<string, { minItems: number; maxItems: number; items: { properties: { options: { minItems: number; maxItems: number } } } }> }).properties;
  assert.equal(properties.questions.minItems, 1);
  assert.equal(properties.questions.maxItems, 4);
  assert.equal(properties.questions.items.properties.options.minItems, 0);
  assert.ok(askUserQuestionToolEntry.validateInput, "choice minimum and freeText combinations must be checked before approval");
  assert.equal(properties.questions.items.properties.options.maxItems, 4);
});
