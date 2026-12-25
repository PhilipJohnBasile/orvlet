// Run with: pnpm exec tsx --test packages/services/test/agentGenerationDefaults.row2584.test.ts
// Rows 2584/2585 (specs/agent-profiles.md, "Generation defaults"): the profile file carries sampling
// and speculation defaults, inheritance is absent (not a sentinel value), and the measured
// acceptance resolver picks a concrete speculation mode.
import assert from "node:assert/strict";
import test from "node:test";
import { adaptiveSpeculationDefault } from "@orvlet/shared/agent-profiles";
import { parseSubagentMarkdown, serializeSubagentMarkdown } from "../src/subagents/subagentMarkdown.js";

const PROFILE = `---
name: defaults-agent
description: Uses its own generation defaults
temperature: 0.25
topP: 0.8
topK: 40
maxOutputTokens: 512
speculation: auto
---
You are the defaults agent.`;

test("a profile reads and writes its generation defaults", () => {
  const parsed = parseSubagentMarkdown({ content: PROFILE, path: "/tmp/defaults-agent.md", scope: "user" });
  assert.equal(parsed.diagnostic, undefined);
  assert.deepEqual(parsed.agent?.generationDefaults, {
    temperature: 0.25,
    topP: 0.8,
    topK: 40,
    maxOutputTokens: 512,
    speculation: "auto",
  });
  const written = serializeSubagentMarkdown({
    name: "defaults-agent",
    description: "Uses its own generation defaults",
    systemPrompt: "You are the defaults agent.",
    generationDefaults: parsed.agent?.generationDefaults,
  });
  assert.match(written, /temperature: 0\.25/u);
  assert.match(written, /topP: 0\.8/u);
  assert.match(written, /topK: 40/u);
  assert.match(written, /maxOutputTokens: 512/u);
  assert.match(written, /speculation: auto/u);
  const reread = parseSubagentMarkdown({ content: written, path: "/tmp/defaults-agent.md", scope: "user" });
  assert.deepEqual(reread.agent?.generationDefaults, parsed.agent?.generationDefaults);
});

test("an absent field inherits instead of storing a sentinel", () => {
  const parsed = parseSubagentMarkdown({
    content: "---\nname: inherit-agent\ndescription: Inherits\n---\nBody.",
    path: "/tmp/inherit-agent.md",
    scope: "user",
  });
  assert.equal(parsed.agent?.generationDefaults, undefined);
});

test("measured draft acceptance chooses a speculation mode", () => {
  assert.equal(adaptiveSpeculationDefault(null), "off");
  assert.equal(adaptiveSpeculationDefault(0.1), "off");
  assert.equal(adaptiveSpeculationDefault(0.3), "mtp");
  assert.equal(adaptiveSpeculationDefault(0.45), "dflash2");
  assert.equal(adaptiveSpeculationDefault(0.6), "dspark");
  assert.equal(adaptiveSpeculationDefault(0.82), "self");
});
