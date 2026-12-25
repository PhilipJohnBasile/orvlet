// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/agentManagerGrouping.row3076.test.ts
// Row 3076 (specs/agent-manager.md, "Group by"): project, environment and provider groups.
import assert from "node:assert/strict";
import test from "node:test";
import {
  loadAgentManagerGroupBy,
  parseAgentManagerGroupBy,
  regroupAgentManagerGroups,
  saveAgentManagerGroupBy,
  visibleAgentManagerEntries,
} from "../src/agent-manager/agentManagerGrouping.js";
import { agentManagerMetaParts } from "../src/agent-manager/agentManagerText.js";
import type { AgentManagerEntry, AgentManagerGroup } from "../src/agent-manager/agentManagerModel.js";

const labels = { thisMac: "This Mac", remoteHost: "Remote host", noProvider: "No model yet" };
function entry(taskId: string, over: Partial<AgentManagerEntry>): AgentManagerEntry {
  return {
    key: `k-${taskId}`, projectKey: "p", taskId, workspacePath: "/p", title: taskId, status: "running", since: 0,
    lastActivityAt: 1, subagents: [], subagentsRunning: 0, subagentsEnded: 0, workflowRuns: [], ...over,
  };
}
const groups: AgentManagerGroup[] = [
  {
    key: "base\u0000/a", hostKey: "__base__", label: "alpha", isRemote: false, isNoProject: false,
    entries: [
      entry("a1", { providerId: "anthropic", providerLabel: "Anthropic", model: "anthropic/opus", modelLabel: "Anthropic/opus", modelShortLabel: "opus" }),
      entry("a2", { providerId: "openai", providerLabel: "OpenAI", model: "openai/gpt", modelLabel: "OpenAI/gpt", modelShortLabel: "gpt", status: "failed", lastActivityAt: 5 }),
    ],
  },
  {
    key: "ssh\u0000/a", hostKey: "ssh-1", hostLabel: "build-box", label: "alpha", isRemote: true, isNoProject: false,
    entries: [entry("b1", { providerId: "anthropic", providerLabel: "Anthropic", model: "anthropic/opus", modelLabel: "Anthropic/opus", modelShortLabel: "opus" }), entry("b2", {})],
  },
];

test("project keeps the groups as they are; the same path on two hosts stays two groups", () => {
  const same = regroupAgentManagerGroups(groups, "project", labels);
  assert.deepEqual(same.map((g) => g.key), ["base\u0000/a", "ssh\u0000/a"]);
});

test("environment groups by host with a count per header and the project name on each entry", () => {
  const byHost = regroupAgentManagerGroups(groups, "environment", labels);
  assert.deepEqual(byHost.map((g) => [g.label, g.entries.length, g.isRemote]), [["This Mac", 2, false], ["build-box", 2, true]]);
  assert.deepEqual(byHost[0]!.entries.map((e) => e.projectLabel), ["alpha", "alpha"]);
});

test("provider groups collect across projects and hosts; entries with no model go last; severity orders entries", () => {
  const byProvider = regroupAgentManagerGroups(groups, "provider", labels);
  assert.deepEqual(byProvider.map((g) => [g.label, g.entries.map((e) => e.taskId)]), [
    ["Anthropic", ["a1", "b1"]],
    ["OpenAI", ["a2"]],
    ["No model yet", ["b2"]],
  ]);
});

test("rows in a provider group show the model without its provider", () => {
  const fake = (id: string) => id;
  const a1 = groups[0]!.entries[0]!;
  assert.ok(agentManagerMetaParts(fake, a1, 10, {}).includes("Anthropic/opus"));
  const hidden = agentManagerMetaParts(fake, a1, 10, { hideProvider: true });
  assert.ok(hidden.includes("opus"));
  assert.ok(!hidden.includes("Anthropic/opus"));
});

test("collapsed groups drop out of keyboard navigation", () => {
  const byProvider = regroupAgentManagerGroups(groups, "provider", labels);
  const visible = visibleAgentManagerEntries(byProvider, new Set([byProvider[0]!.key]));
  assert.deepEqual(visible.map((e) => e.taskId), ["a2", "b2"]);
});

test("the choice is per window (session) with the last choice as the default for a new window", () => {
  const make = () => {
    const data = new Map<string, string>();
    return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
  };
  const session = make();
  const local = make();
  assert.equal(loadAgentManagerGroupBy(session, local), "project");
  saveAgentManagerGroupBy(session, local, "provider");
  assert.equal(loadAgentManagerGroupBy(session, local), "provider");
  assert.equal(loadAgentManagerGroupBy(make(), local), "provider");
  assert.equal(loadAgentManagerGroupBy(null, null), "project");
  assert.equal(parseAgentManagerGroupBy("nonsense"), "project");
});
