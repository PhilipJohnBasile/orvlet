// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/pluginComponentInventoryCost.test.ts
// Row 1772 (specs/plugin-component-inventory.md): a plugin's page lists the commands, agents, skills,
// hooks and MCP/language servers it adds and an estimated per-task token cost, before it is installed
// (from plugins/describe) and once installed (from the plugin's own components).
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { estimatePluginContextCost } from "@orvlet/shared/plugin-context-cost";
import { settingsHarness } from "./settingsUiHarness.js";

const groups = [
  { kind: "skill", items: [{ name: "deploy", description: "Ship a release to production safely." }, { name: "triage" }] },
  { kind: "agent", items: [{ name: "reviewer", description: "Reviews a pull request for risk." }] },
  { kind: "command", items: [{ name: "ship", description: "Run the release checklist." }, { name: "rollback" }] },
  { kind: "hook", items: [{ name: "PreToolUse" }] },
  { kind: "mcp", items: [{ name: "tracker" }] },
  { kind: "lsp", items: [{ name: "rustlang", description: "rust-analyzer" }] },
] as const;

test("the estimate counts skills and agents, names the rest and reports servers as counted on connect", () => {
  const cost = estimatePluginContextCost(groups);
  assert.equal(cost.skillTokens, Math.ceil("deploy: Ship a release to production safely.".length / 4) + Math.ceil("triage: ".length / 4));
  assert.equal(cost.agentTokens, Math.ceil("reviewer: Reviews a pull request for risk.".length / 4));
  assert.equal(cost.perTaskTokens, cost.skillTokens + cost.agentTokens, "commands and hooks add nothing to the model's context");
  assert.deepEqual(cost.counts, { agent: 1, command: 2, skill: 2, hook: 1, mcp: 1, lsp: 1, function: 0 });
  assert.equal(cost.connectedServers, 2);
  assert.equal(estimatePluginContextCost([]).perTaskTokens, 0);
});

const COMPONENT_GROUPS = groups.map((group) => ({ kind: group.kind, items: [...group.items] }));

test("the page's groups include language servers before and after install, in a fixed order", async () => {
  const { describeResultToDisplayGroups, buildInstalledPluginDisplayGroups } = await import("../src/settings/pluginManagedResourceGroups.js");
  const before = describeResultToDisplayGroups({ components: COMPONENT_GROUPS, metadata: {} } as never);
  assert.deepEqual(before.map((group) => group.kind), ["agent", "command", "skill", "hook", "mcp", "lsp"]);
  assert.deepEqual(before.find((group) => group.kind === "lsp")!.items, [{ name: "rustlang", description: "rust-analyzer" }]);
  const after = buildInstalledPluginDisplayGroups({ components: COMPONENT_GROUPS } as never);
  assert.deepEqual(after, before, "installed plugins show the same breakdown");
});

test("the cost summary names what the plugin adds and the estimated tokens per task", async () => {
  const { describeResultToDisplayGroups } = await import("../src/settings/pluginManagedResourceGroups.js");
  const display = describeResultToDisplayGroups({ components: COMPONENT_GROUPS, metadata: {} } as never);
  const env = await settingsHarness(async () => {
    const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
    const { PluginContextCostSummary } = await import("../src/settings/PluginContextCostSummary.js");
    return function Wrapped() {
      return createElement(OrvletIntlProvider, null, createElement(PluginContextCostSummary, { groups: display }));
    };
  });
  try {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    const summary = document.querySelector('[data-testid="plugin-store-context-cost"]')!;
    const expected = estimatePluginContextCost(groups);
    assert.equal(summary.getAttribute("data-per-task-tokens"), String(expected.perTaskTokens));
    assert.match(summary.textContent ?? "", /Adds agents: 1, commands: 2, skills: 2, hooks: 1, MCP servers: 1, language servers: 1/u);
    assert.match(summary.textContent ?? "", new RegExp(`about ${expected.perTaskTokens} tokens in every task`, "u"));
    assert.match(summary.textContent ?? "", /tool definitions of 2 MCP or language servers are counted once the plugin connects them/u);
  } finally {
    await env.dispose();
  }
});
