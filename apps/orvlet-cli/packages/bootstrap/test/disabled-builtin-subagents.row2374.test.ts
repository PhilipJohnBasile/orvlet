// Row 2374: the user's switched-off built-in subagents are read from agents-state.json and reach the runtime config.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadOrvletAgentProfiles } from "../src/subagents.ts";

function load(state: unknown) {
  const root = mkdtempSync(join(tmpdir(), "p8-agents-"));
  mkdirSync(join(root, "v2"), { recursive: true });
  if (state !== undefined) writeFileSync(join(root, "v2", "agents-state.json"), JSON.stringify(state));
  return loadOrvletAgentProfiles({ storageRoot: root, workingDirectory: root });
}

test("turned-off Explore, Research, Review and Debug are read and unknown names are ignored", async () => {
  const outcome = await load({ disabledBuiltInAgents: ["Review", "Debug", "general-purpose", 7, "Nope"] });
  assert.deepEqual(outcome.disabledBuiltInAgents, ["Review", "Debug"]);
});

test("no state file means nothing is disabled", async () => {
  assert.deepEqual((await load(undefined)).disabledBuiltInAgents, []);
});
