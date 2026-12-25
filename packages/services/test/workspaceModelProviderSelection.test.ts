// Row 3182: the real model-selection service hides a provider turned off for the workspace, keeps it
// for another workspace and drops a preferred selection that points at it.
// Run with: pnpm exec tsx --test packages/services/test/workspaceModelProviderSelection.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { createModelSelectionService } from "../src/model-provider/providerFacadeServices.ts";
import type { WorkspaceProvidersFile } from "../../shared/src/workspace-model-providers.ts";

const providers = [
  {
    providerId: "local-a",
    providerName: "Local A",
    templateId: "local-openai-compatible",
    config: {},
    models: [{ modelId: "a-1", config: {} }],
  },
  {
    providerId: "local-b",
    providerName: "Local B",
    templateId: "local-openai-compatible",
    config: {},
    models: [{ modelId: "b-1", config: {} }],
  },
];

function fixture(policy: WorkspaceProvidersFile) {
  const views = [];
  const facade = {
    getView: (configuredDefault: unknown, revision: number, input: unknown) => {
      views.push({ configuredDefault, revision, input });
      return {
        revision: 3,
        providers,
        preferredSelection: { providerId: "local-a", modelId: "a-1" },
      };
    },
    getRoleDefaultsView: () => ({ roles: [] }),
    onDidChange: () => () => {},
  };
  const service = createModelSelectionService(
    facade as never,
    async () => {},
    undefined,
    async () => policy,
  );
  return { service, views };
}

test("a provider turned off for the workspace leaves the model picker view", async () => {
  const f = fixture({ version: 1, projects: { "/work/a": { disabledProviders: ["local-a"] } } });
  const view = await f.service.getView({
    selection: { providerId: "local-a", modelId: "a-1" },
    workspaceKey: "/work/a",
  });
  assert.deepEqual(view.providers.map((provider) => provider.providerId), ["local-b"]);
  assert.equal(view.preferredSelection, undefined);
  assert.deepEqual(f.views.at(-1), {
    configuredDefault: undefined,
    revision: 3,
    input: { selection: { providerId: "local-a", modelId: "a-1" }, workspaceKey: "/work/a" },
  });
});

test("the same provider stays in another workspace and without a workspace key", async () => {
  const f = fixture({ version: 1, projects: { "/work/a": { disabledProviders: ["local-a"] } } });
  const other = await f.service.getView({ selection: null, workspaceKey: "/work/b" });
  assert.deepEqual(other.providers.map((provider) => provider.providerId), ["local-a", "local-b"]);
  assert.deepEqual(other.preferredSelection, { providerId: "local-a", modelId: "a-1" });
  const global = await f.service.getView({ selection: null });
  assert.deepEqual(global.providers.map((provider) => provider.providerId), ["local-a", "local-b"]);
});

test("a project with no entry keeps every provider", async () => {
  const f = fixture({ version: 1, projects: {} });
  const view = await f.service.getView({ selection: null, workspaceKey: "/work/a" });
  assert.deepEqual(view.providers.map((provider) => provider.providerId), ["local-a", "local-b"]);
});
