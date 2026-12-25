// Run with: pnpm exec tsx --test packages/ui/test/modelPickerHarnesses.row2582.test.ts
// External harnesses in the model picker (specs/external-agents.md): installed entries become one
// picker group; a missing entry stays out; a harness value decodes to its catalog entry.
import assert from "node:assert/strict";
import test from "node:test";
import type { ExternalAgentListItem } from "@orvlet/shared/external-agents";
import {
  buildHarnessModelSelectGroup,
  decodeHarnessPickerValue,
  harnessForPickerValue,
  harnessPickerValue,
  harnessUnavailableReason,
} from "../src/lib/modelPickerHarnesses.ts";

const agents: ExternalAgentListItem[] = [
  { id: "claude-code", title: "Claude Code", source: "builtIn", installed: true, commandLine: "/bin/claude", installHint: "Install it", env: [] },
  { id: "pi", title: "Pi", source: "custom", installed: false, installHint: "Install it", env: [] },
  { id: "review", title: "Review harness", source: "custom", installed: true, commandLine: "/bin/review", installHint: "Install it", env: [] },
];

test("every harness is listed; unavailable ones carry the reason and installed ones their capabilities (row 3226)", () => {
  const group = buildHarnessModelSelectGroup(agents);
  assert.ok(group);
  assert.equal(group.key, "external-harnesses");
  assert.deepEqual(group.items.map((item) => item.name), ["Claude Code", "Pi", "Review harness"]);
  assert.equal(group.items[0]?.badgeLabel, "Agent");
  assert.equal(group.items[0]?.unavailableReason, undefined);
  assert.match(group.items[0]?.optionsLabel ?? "", /Asks for approval/u, "options come from the capability description");
  assert.equal(group.items[1]?.unavailableReason, "Not installed. Install it");
  assert.equal(group.items[1]?.optionsLabel, undefined);
  assert.equal(buildHarnessModelSelectGroup([]), null, "no agents, no group");
  const offline = buildHarnessModelSelectGroup(agents, { workOffline: true });
  assert.match(offline?.items[0]?.unavailableReason ?? "", /Work offline/u);
  assert.equal(harnessUnavailableReason({ ...agents[0]!, disabled: true }), "Turned off in Settings → Coding agents.");
  assert.equal(harnessUnavailableReason({ ...agents[0]!, blockedReason: "Blocked by your administrator." }), "Blocked by your administrator.");
  assert.equal(harnessUnavailableReason({ ...agents[0]!, endpoint: "http://127.0.0.1:9" }, true), null, "a loopback endpoint stays available offline");
});

test("harness values round-trip and never look like a model id", () => {
  assert.equal(decodeHarnessPickerValue(harnessPickerValue("review")), "review");
  assert.equal(decodeHarnessPickerValue("custom:fixture/review"), null);
  assert.equal(harnessForPickerValue("harness:review", agents)?.title, "Review harness");
  assert.equal(harnessForPickerValue("harness:gone", agents), null);
});
