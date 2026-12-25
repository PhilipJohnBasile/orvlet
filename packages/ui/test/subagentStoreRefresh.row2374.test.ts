// Row 2374: a Settings change in the user scope has no target workspace, but built-in enablement is
// user-global, so refreshing with no workspace must still reload every loaded composer directory —
// otherwise the /-menu keeps offering a built-in the user just switched off.
import assert from "node:assert/strict";
import test from "node:test";
import { ORVLET_AGENT_PROVIDER, type AgentSummary } from "@orvlet/shared";
import { getSubagentsContextKey, useSubagentsContextStore } from "../src/store/subagentsContextStore.js";
import { refreshLoadedSubagentsStoreForWorkspace } from "../src/store/subagentsStore.js";

const agent = (name: string, enabled: boolean): AgentSummary =>
  ({
    id: `built-in:built-in:${name.toLowerCase()}`,
    name,
    description: `${name} specialist`,
    systemPrompt: "",
    path: `built-in:${name}`,
    scope: "built-in",
    source: "built-in",
    enabled,
  }) as AgentSummary;

const serviceReturning = (agents: AgentSummary[]) =>
  ({
    list: async () => ({ agents, userAgents: [], pluginAgents: [], capability: null, diagnostics: [] }),
  }) as never;

test("refreshing with no workspace reloads a loaded workspace context", async () => {
  const workspacePath = "/tmp/row2374-workspace";
  await useSubagentsContextStore
    .getState()
    .initialize(workspacePath, ORVLET_AGENT_PROVIDER, serviceReturning([agent("Research", true)]));
  const key = getSubagentsContextKey(workspacePath, ORVLET_AGENT_PROVIDER);
  assert.equal(useSubagentsContextStore.getState().contexts[key]?.agents[0]?.enabled, true);

  await refreshLoadedSubagentsStoreForWorkspace({
    workspacePath: "",
    subagentsService: serviceReturning([agent("Research", false)]),
  });

  assert.equal(
    useSubagentsContextStore.getState().contexts[key]?.agents[0]?.enabled,
    false,
    "the loaded context picked up the switched-off state without a target workspace",
  );
});
