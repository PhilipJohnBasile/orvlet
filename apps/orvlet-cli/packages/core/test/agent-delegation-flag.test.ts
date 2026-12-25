// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/agent-delegation-flag.test.ts
// Row 2592: `delegation: false` keeps a bundled agent out of the orchestrator's delegation list.
import assert from "node:assert/strict";
import test from "node:test";
import { formatAgentProfilesForPrompt, parseAgentProfileFromMarkdown } from "../src/subagent/profile.ts";

function parse(extra: string) {
  const { profile, diagnostic } = parseAgentProfileFromMarkdown({
    content: `---\nname: helper-bot\ndescription: Internal helper\n${extra}---\nDo things.\n`,
    source: "project",
  });
  assert.ok(profile, diagnostic?.message);
  return profile;
}

test("delegation: false hides the agent from the available-agent list", () => {
  const hidden = parse("delegation: false\n");
  assert.equal(hidden.delegation, false);
  const text = formatAgentProfilesForPrompt([hidden]) ?? "";
  assert.ok(!text.includes("helper-bot"));
  assert.ok(text.includes("general-purpose"), "other agents stay listed");
});

test("agents are listed by default and with delegation: true", () => {
  for (const extra of ["", "delegation: true\n"]) {
    assert.ok((formatAgentProfilesForPrompt([parse(extra)]) ?? "").includes("- helper-bot:"));
  }
});
