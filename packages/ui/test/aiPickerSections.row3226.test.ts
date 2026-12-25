// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/aiPickerSections.row3226.test.ts
// Row 3226: the AI picker groups AIs as Local, Cloud and Installed agents, and a model chosen for the next turn only
// answers one message without becoming the task's model.
import assert from "node:assert/strict";
import test from "node:test";
import { orderModelGroupsByPlacement, MODEL_SELECT_PLACEMENT_LABELS } from "../src/lib/modelSelectPlacement.js";
import { nextTurnSubmissionFields, useNextTurnAiStore } from "../src/store/nextTurnAiStore.js";

test("groups are ordered local, cloud, agents and keep their order inside a placement", () => {
  const ordered = orderModelGroupsByPlacement([
    { key: "agents", placement: "agent" as const },
    { key: "cloud-a", placement: "cloud" as const },
    { key: "plain" },
    { key: "local-a", placement: "local" as const },
    { key: "cloud-b", placement: "cloud" as const },
  ]);
  assert.deepEqual(ordered.map((group) => group.key), ["local-a", "cloud-a", "cloud-b", "agents", "plain"]);
  assert.deepEqual(Object.values(MODEL_SELECT_PLACEMENT_LABELS), ["Local", "Cloud", "Installed agents"]);
});

test("a one-turn model carries the execution scope and the send consumes it", () => {
  const store = useNextTurnAiStore;
  store.getState().setArmed(true);
  assert.equal(store.getState().armed, true);
  store.getState().choose("task-1", { providerId: "p", modelId: "m", label: "M", reasoningLevel: "low" });
  assert.equal(store.getState().armed, false, "choosing disarms the toggle");
  const fields = nextTurnSubmissionFields(store.getState().bySessionId["task-1"]);
  assert.deepEqual(fields, { modelSelection: { providerId: "p", modelId: "m", options: { reasoningLevel: "low" } }, modelExecution: { selectionScope: "execution" } });
  assert.equal(nextTurnSubmissionFields(store.getState().bySessionId["task-2"]), null, "another task is unaffected");
  store.getState().clear("task-1");
  assert.equal(nextTurnSubmissionFields(store.getState().bySessionId["task-1"]), null);
});

test("a provider on this Mac is Local and a remote one is Cloud (row 3226 sections)", async () => {
  const { buildRegistryModelSelectGroups } = await import("../src/lib/modelSelectionGroups.js");
  const provider = (providerId: string, baseUrl: string) => ({
    providerId,
    providerName: providerId,
    config: { api: { type: "openai-chat-completions", baseUrl }, access: { type: "api-key" } },
    models: [{ modelId: "m", config: {} }],
  });
  const view = { providers: [provider("mac", "http://127.0.0.1:8080/v1"), provider("remote", "https://api.example.com/v1")] };
  const groups = buildRegistryModelSelectGroups("orvlet" as never, view as never);
  assert.deepEqual(groups.map((group) => [group.key, group.placement]), [["registry-provider:mac", "local"], ["registry-provider:remote", "cloud"]]);
});
