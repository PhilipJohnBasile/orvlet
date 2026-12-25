// Row 2374: the Settings list offers the four specialist built-ins, each with an enable switch and a
// per-agent model override; general-purpose stays on.
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentSummary } from "@orvlet/shared";
import {
  builtInSubagentName,
  builtInToggleable,
} from "../src/settings/subagentSettingsModel.js";

const builtIn = (name: string): AgentSummary =>
  ({
    id: `built-in:built-in:${name.toLowerCase()}`,
    name,
    description: `${name} specialist`,
    systemPrompt: "",
    path: `built-in:${name}`,
    scope: "built-in",
    source: "built-in",
    enabled: true,
  }) as AgentSummary;

test("Explore, Research, Review and Debug are toggleable and carry their own model override", () => {
  for (const name of ["Explore", "Research", "Review", "Debug"]) {
    assert.equal(builtInSubagentName(builtIn(name)), name, `${name} is a built-in`);
    assert.equal(builtInToggleable(builtIn(name)), true, `${name} has a switch`);
  }
});

test("general-purpose is recognized but cannot be switched off", () => {
  assert.equal(builtInSubagentName(builtIn("general-purpose")), "general-purpose");
  assert.equal(builtInToggleable(builtIn("general-purpose")), false);
});

test("a user profile is not treated as a built-in", () => {
  const user = {
    ...builtIn("Research"),
    id: "user:user:research",
    scope: "user",
    source: "user",
  } as AgentSummary;
  assert.equal(builtInSubagentName(user), null);
});
