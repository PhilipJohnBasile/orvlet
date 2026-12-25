// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/explicit-profile-tools.test.ts
// specs/agent-profiles.md: a tool the main-agent profile names explicitly in `tools` survives the
// prompt size's narrowing. Root cause it fixes: Auto resolves to Compact for local providers,
// Compact's set has no TeamChannel, so a Work chat bot on a local model could never publish to its
// room even with `tools: TeamChannel, …` in its profile.
import assert from "node:assert/strict";
import test from "node:test";
import type { ModelToolContract } from "@orvlet/contracts";
import {
  COMPACT_PROFILE_TOOL_NAMES,
  MINIMAL_PROFILE_TOOL_NAMES,
  selectPromptProfileTools,
} from "../src/tool/prompt-profile-tools.ts";

const OBJECT_SCHEMA = { type: "object", properties: {}, additionalProperties: true } as const;
const tool = (name: string): ModelToolContract =>
  ({ name, description: `${name} tool`, inputSchema: OBJECT_SCHEMA }) as unknown as ModelToolContract;
// The bot profile's allowlist as the runtime registers it: TeamChannel among core tools.
const BOT_TOOLS = ["Bash", "Read", "TeamChannel", "Edit"].map(tool);

test("the narrowing sets themselves do not carry TeamChannel (the regression this guards)", () => {
  assert.equal(COMPACT_PROFILE_TOOL_NAMES.has("TeamChannel"), false);
  assert.equal(MINIMAL_PROFILE_TOOL_NAMES.has("TeamChannel"), false);
  const compact = selectPromptProfileTools(BOT_TOOLS, { profile: "compact", planEnabled: false });
  assert.deepEqual(compact.map((entry) => entry.name), ["Bash", "Read", "Edit"]);
});

test("Compact and Minimal keep an explicitly named tool, in the input order", () => {
  const explicitTools = new Set(["Bash", "Read", "TeamChannel", "Edit"]);
  for (const profile of ["compact", "minimal"] as const) {
    const selected = selectPromptProfileTools(BOT_TOOLS, { profile, planEnabled: false, explicitTools });
    assert.deepEqual(selected.map((entry) => entry.name), ["Bash", "Read", "TeamChannel", "Edit"], profile);
  }
  const coding = selectPromptProfileTools(BOT_TOOLS, {
    profile: "compact",
    planEnabled: false,
    codingAgentToolProfile: true,
    explicitTools,
  });
  assert.ok(coding.some((entry) => entry.name === "TeamChannel"), "the coding-agent profile keeps it too");
});

test("only named tools come back: an unnamed tool outside the set stays narrowed away", () => {
  const tools = [...BOT_TOOLS, tool("TeamBoard")];
  const selected = selectPromptProfileTools(tools, {
    profile: "compact",
    planEnabled: false,
    explicitTools: new Set(["TeamChannel"]),
  });
  assert.equal(selected.some((entry) => entry.name === "TeamBoard"), false);
  assert.equal(selected.some((entry) => entry.name === "TeamChannel"), true);
});
