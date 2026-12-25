// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/agent-data-key.test.ts
// Agent data keys name the profile's source (specs/agent-data.md): user by name, project by project
// identity and name, plugin by the installed plugin id (with its marketplace) and name.
import assert from "node:assert/strict";
import test from "node:test";
import { agentDataKeyForProfile, resolveAgentDataKey } from "../src/tool/handlers/agent-data.ts";

test("agent data keys separate user, project and plugin agents of the same name", () => {
  assert.equal(agentDataKeyForProfile({ name: "tools:helper", source: "user" }, "/p"), "custom:tools:helper");
  assert.equal(agentDataKeyForProfile({ name: "tools:helper", source: "project" }, "/p"), "project:/p#tools:helper");
  const a = agentDataKeyForProfile({ name: "tools:helper", source: "user", pluginId: "tools@market-a" }, "/p");
  const b = agentDataKeyForProfile({ name: "tools:helper", source: "user", pluginId: "tools@market-b" }, "/p");
  assert.equal(a, "plugin:tools@market-a#tools:helper");
  assert.notEqual(a, b, "same plugin name from another marketplace");
  assert.equal(
    resolveAgentDataKey({ agentProfile: { id: "custom:tools:helper", source: "user", pluginId: "tools@market-a" } }, "/p"),
    a,
    "the main agent uses the same key as the subagent",
  );
});
