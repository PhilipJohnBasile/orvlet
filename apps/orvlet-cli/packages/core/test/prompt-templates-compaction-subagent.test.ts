// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/prompt-templates-compaction-subagent.test.ts
// specs/prompt-templates.md: the "Compaction summary" and "General-purpose subagent" templates
// replace the default text of the compaction request and of the built-in general-purpose
// subagent; the no-tools rule is always sent, an empty override uses the default, and Markdown
// profiles keep their own text.
import assert from "node:assert/strict";
import test from "node:test";
import { promptTemplateDefault, parsePromptTemplatesFile } from "@orvlet/shared/prompt-templates";
import { buildCompactPrompt } from "../src/compact/prompt.ts";
import { normalizeAgentProfiles, type AgentProfile } from "../src/subagent/profile.ts";

test("the compaction template replaces the instructions and keeps the no-tools rule", () => {
  const prompt = buildCompactPrompt("Focus on test output.", "Summarize only the decisions and the open questions.");
  assert.match(prompt, /^CRITICAL: Respond with TEXT ONLY/u);
  assert.match(prompt, /Summarize only the decisions and the open questions\./u);
  assert.doesNotMatch(prompt, /Goal and Intent/u);
  assert.match(prompt, /Additional Instructions:\nFocus on test output\./u);
  assert.match(prompt, /REMINDER: Do NOT call any tools/u);
  // An empty override, or none, uses the default, which is the text the settings page shows.
  for (const template of [undefined, "", "   "]) {
    const fallback = buildCompactPrompt(undefined, template);
    assert.ok(fallback.includes(promptTemplateDefault("compaction")));
    assert.match(fallback, /Goal and Intent/u);
  }
});

test("the general-purpose subagent template replaces its system prompt only", () => {
  const markdownProfile = {
    name: "reviewer",
    description: "Reviews",
    source: "project",
    systemPrompt: "Review carefully.",
  } as AgentProfile;
  const profiles = normalizeAgentProfiles([markdownProfile], { generalPurposeSystemPrompt: "You are a careful helper. Report in three bullets." });
  const general = profiles.find((profile) => profile.name === "general-purpose")!;
  assert.equal(general.systemPrompt, "You are a careful helper. Report in three bullets.");
  assert.equal(profiles.find((profile) => profile.name === "reviewer")!.systemPrompt, "Review carefully.");
  const defaults = normalizeAgentProfiles([]);
  assert.equal(defaults.find((profile) => profile.name === "general-purpose")!.systemPrompt, promptTemplateDefault("subagent_general_purpose"));
  // A user profile named general-purpose still wins over the built-in one.
  const replaced = normalizeAgentProfiles([{ ...markdownProfile, name: "general-purpose" }], { generalPurposeSystemPrompt: "x" });
  assert.equal(replaced.find((profile) => profile.name === "general-purpose")!.systemPrompt, "Review carefully.");
});

test("both sections are editable in the templates file", () => {
  const { file, dropped } = parsePromptTemplatesFile({
    version: 1,
    global: { compaction: "Short summary.", subagent_general_purpose: "Be brief." },
    profiles: {},
  });
  assert.deepEqual(dropped, []);
  assert.deepEqual(file.global, { compaction: "Short summary.", subagent_general_purpose: "Be brief." });
});
