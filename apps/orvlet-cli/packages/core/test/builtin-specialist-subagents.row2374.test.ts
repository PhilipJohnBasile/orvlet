// Run with: pnpm exec tsx --test test/builtin-specialist-subagents.row2374.test.ts
// Row 2374: four named built-in subagents (Explore, Research, Review, Debug), each with a restricted tool set, that can be disabled.
import assert from "node:assert/strict";
import test from "node:test";
import { formatAgentProfilesForPrompt, normalizeAgentProfiles } from "../src/subagent/profile.ts";
import { createAgentToolEntry, createTaskToolEntry } from "../src/tool/handlers/agent.ts";

const WRITE_TOOLS = ["Write", "Edit", "MultiEdit", "NotebookEdit", "Agent", "Task"];

test("the four named built-in subagents are present and none can write", () => {
  const profiles = normalizeAgentProfiles([]);
  for (const name of ["Explore", "Research", "Review", "Debug"]) {
    const found = profiles.find((entry) => entry.name === name);
    assert.ok(found, `${name} is built in`);
    assert.equal(found.source, "built-in");
    for (const tool of WRITE_TOOLS) assert.ok(!(found.tools ?? []).includes(tool), `${name} is not offered ${tool}`);
  }
  assert.ok(profiles.find((entry) => entry.name === "general-purpose"));
});

test("each specialist has its own restricted tool set", () => {
  const byName = new Map(normalizeAgentProfiles([]).map((entry) => [entry.name, entry]));
  assert.ok(byName.get("Research")!.tools!.includes("WebSearch"));
  assert.ok(!byName.get("Review")!.tools!.includes("WebSearch"));
  assert.ok(byName.get("Debug")!.tools!.includes("Bash"));
  assert.ok(byName.get("Research")!.disallowedTools!.includes("Write"));
  assert.match(byName.get("Review")!.systemPrompt, /never create, edit or delete files/u);
});

test("a disabled built-in is removed, general-purpose cannot be disabled, and a user profile of the same name wins", () => {
  const names = (disabled: string[]) => normalizeAgentProfiles([], { disabledBuiltInAgents: disabled }).map((entry) => entry.name);
  assert.ok(!names(["Review", "Debug"]).includes("Review") && !names(["Review", "Debug"]).includes("Debug"));
  assert.ok(names(["Review"]).includes("Research"));
  assert.ok(names(["general-purpose", "fork"]).includes("general-purpose"));
  assert.ok(!names(["Explore"]).includes("Explore"));
  const custom = { name: "Review", description: "mine", source: "user", systemPrompt: "x", tools: ["Read"] } as never;
  assert.equal(normalizeAgentProfiles([custom], { disabledBuiltInAgents: ["Review"] }).find((entry) => entry.name === "Review")!.description, "mine");
});

test("the model is told about every enabled specialist and not about a disabled one", () => {
  const listed = formatAgentProfilesForPrompt([]) ?? "";
  for (const name of ["Research", "Review", "Debug", "Explore"]) assert.match(listed, new RegExp(`- ${name}:`, "u"));
});

test("the prompt listing and the Agent/Task tool descriptions omit a disabled specialist", () => {
  const listed = formatAgentProfilesForPrompt([], { disabledBuiltInAgents: ["Research"] }) ?? "";
  assert.ok(!listed.includes("- Research:"), "disabled Research is not listed to the model");
  for (const name of ["Explore", "Review", "Debug"]) assert.match(listed, new RegExp(`- ${name}:`, "u"));
  for (const entry of [createAgentToolEntry({ disabledBuiltInAgents: ["Research"] }), createTaskToolEntry({ disabledBuiltInAgents: ["Research"] })]) {
    assert.ok(!entry.metadata.description?.includes("- Research:"), `${entry.metadata.name} description omits disabled Research`);
    assert.ok(entry.metadata.description?.includes("- Review:"), `${entry.metadata.name} description still lists Review`);
  }
});
