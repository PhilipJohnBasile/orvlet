// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/multiAgentSurfaces.test.ts
// Row 3496 (specs/multi-agent-surface-consolidation-row3496.md): six legacy
// multi-agent surfaces map to three destinations, preserving commands and
// evidence request kinds.
import assert from "node:assert/strict";
import test from "node:test";
import {
  destinationForSlashCommand,
  MULTI_AGENT_DESTINATIONS,
  MULTI_AGENT_SURFACE_MAPPINGS,
  multiAgentSurfacesForDestination,
  PRESERVED_MULTI_AGENT_COMMANDS,
  resolveMultiAgentDestination,
} from "../src/multi-agent/multiAgentSurfaces.ts";

test("six legacy surfaces map to exactly three destinations", () => {
  assert.equal(MULTI_AGENT_SURFACE_MAPPINGS.length, 6);
  assert.deepEqual([...MULTI_AGENT_DESTINATIONS], ["review", "council", "fleet"]);
  assert.deepEqual(multiAgentSurfacesForDestination("review"), ["boost", "review", "multi-agent-slash-commands"]);
  assert.deepEqual(multiAgentSurfacesForDestination("council"), ["workbench-council", "subagents"]);
  assert.deepEqual(multiAgentSurfacesForDestination("fleet"), ["fleet-capacity"]);
});

test("resolveMultiAgentDestination resolves known surfaces and rejects unknown ones", () => {
  assert.equal(resolveMultiAgentDestination("boost"), "review");
  assert.equal(resolveMultiAgentDestination("review"), "review");
  assert.equal(resolveMultiAgentDestination("workbench-council"), "council");
  assert.equal(resolveMultiAgentDestination("subagents"), "council");
  assert.equal(resolveMultiAgentDestination("fleet-capacity"), "fleet");
  assert.equal(resolveMultiAgentDestination("no-such-surface"), null);
});

test("evidence request kinds are preserved for the Review surfaces", () => {
  const bySurface = new Map(MULTI_AGENT_SURFACE_MAPPINGS.map((mapping) => [mapping.surface, mapping]));
  assert.equal(bySurface.get("boost")?.evidenceKind, "run-attempts");
  assert.equal(bySurface.get("review")?.evidenceKind, "review-revision");
  assert.equal(bySurface.get("boost")?.command, "/boost");
  assert.equal(bySurface.get("review")?.command, "/review");
});

test("all slash commands are preserved and route to a destination", () => {
  assert.deepEqual(PRESERVED_MULTI_AGENT_COMMANDS, ["/boost", "/review", "/moa", "/teamwork", "/research"]);
  assert.equal(destinationForSlashCommand("/boost"), "review");
  assert.equal(destinationForSlashCommand("/review"), "review");
  assert.equal(destinationForSlashCommand("/moa"), "review");
  assert.equal(destinationForSlashCommand("/teamwork"), "council");
  assert.equal(destinationForSlashCommand("/research"), "council");
  assert.equal(destinationForSlashCommand("boost"), "review");
  assert.equal(destinationForSlashCommand("/unknown"), null);
});
