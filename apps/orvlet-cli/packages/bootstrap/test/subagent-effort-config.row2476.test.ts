// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/subagent-effort-config.row2476.test.ts
// Row 2476 (specs/subagent-delegation-controls.md, "Pinned subagent effort"): subagents.effort from the config file or the host.
import assert from "node:assert/strict";
import test from "node:test";
import { subagentControlsFromConfig } from "../src/app/subagent-controls-config.ts";

test("the file's subagents.effort reaches the runtime config; the host's value wins; unset stays unset", () => {
  assert.equal(subagentControlsFromConfig({ effort: "low" }, undefined).effort, "low");
  assert.equal(subagentControlsFromConfig({ effort: "low" }, { effort: "max" }).effort, "max");
  assert.equal("effort" in subagentControlsFromConfig({ maxDepth: 2 }, undefined), false);
});
