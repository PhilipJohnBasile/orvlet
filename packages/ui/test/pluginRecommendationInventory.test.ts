import assert from "node:assert/strict";
import test from "node:test";
import type { IPluginManagementService } from "@orvlet/services";
import type { PluginManagementState } from "../src/store/pluginManagementStore.js";
import { loadInto, runWorkspaceOperation } from "../src/store/pluginManagementStoreLoading.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const empty = {
  marketplaces: [],
  availablePlugins: [],
  installedPlugins: [],
  restorableBuiltins: [],
  diagnostics: [],
  capability: { supported: true },
};
const stale = {
  ...empty,
  marketplaces: [
    {
      id: "removed",
      name: "Removed",
      source: { source: "directory", path: "/fixture" },
      pluginCount: 1,
    },
  ],
};

function owner(workspacePath: string) {
  let state = {
    workspacePath,
    workspaceIdentity: "host-a",
    configScope: "user",
    operationVersion: 0,
    operationId: null,
    loading: true,
    marketplaceAvailabilityKnown: false,
  } as PluginManagementState;
  return {
    get: () => state,
    set: (partial: Partial<PluginManagementState>) => {
      state = { ...state, ...partial };
    },
  };
}

test("source removal loads a new overview and rejects a later pre-removal reply", async () => {
  const state = owner("/removal-test");
  const before = deferred<typeof stale>();
  let requests = 0;
  const pluginService = {
    listPlugins: async () => ({ plugins: [], diagnostics: [] }),
    getPluginsOverview: async () => (++requests === 1 ? before.promise : empty),
  } as unknown as IPluginManagementService;
  const params = {
    workspacePath: state.get().workspacePath!,
    workspaceIdentity: "host-a",
    configScope: "user" as const,
    pluginService,
  };
  const oldLoad = loadInto(state.set, state.get, params);
  await runWorkspaceOperation(
    state.set,
    state.get,
    pluginService,
    "marketplace:remove:removed",
    async () => {},
  );
  assert.equal(requests, 2);
  assert.deepEqual(state.get().marketplaces, []);
  assert.equal(state.get().operationId, null);
  before.resolve(stale);
  await oldLoad;
  assert.deepEqual(state.get().marketplaces, []);
  assert.equal(state.get().marketplaceAvailabilityKnown, true);
});

test("a refresh started during a mutation is not reused after mutation completion", async () => {
  const state = owner("/during-removal-test");
  const mutation = deferred<void>();
  const before = deferred<typeof stale>();
  let requests = 0;
  const pluginService = {
    listPlugins: async () => ({ plugins: [], diagnostics: [] }),
    getPluginsOverview: async () => (++requests === 1 ? before.promise : empty),
  } as unknown as IPluginManagementService;
  const operation = runWorkspaceOperation(
    state.set,
    state.get,
    pluginService,
    "marketplace:remove:removed",
    () => mutation.promise,
  );
  const refresh = loadInto(state.set, state.get, {
    workspacePath: state.get().workspacePath!,
    workspaceIdentity: "host-a",
    configScope: "user",
    pluginService,
  });
  mutation.resolve();
  await operation;
  assert.equal(requests, 2);
  before.resolve(stale);
  await refresh;
  assert.deepEqual(state.get().marketplaces, []);
});

test("stale failure and fallback cannot overwrite newer availability, error or loading state", async () => {
  const state = owner("/failure-test");
  const old = deferred<typeof stale>();
  let failList = false;
  const pluginService = {
    listPlugins: async () => {
      if (failList) throw new Error("Old fallback failure");
      return { plugins: [], diagnostics: [] };
    },
    getPluginsOverview: () => old.promise,
  } as unknown as IPluginManagementService;
  const pending = loadInto(state.set, state.get, {
    workspacePath: state.get().workspacePath!,
    workspaceIdentity: "host-a",
    configScope: "user",
    pluginService,
  });
  await Promise.resolve();
  state.set({
    operationVersion: 1,
    loading: true,
    marketplaceAvailabilityKnown: true,
    error: "New error",
  });
  failList = true;
  old.reject(new Error("Old overview failure"));
  await pending;
  assert.equal(state.get().loading, true);
  assert.equal(state.get().marketplaceAvailabilityKnown, true);
  assert.equal(state.get().error, "New error");
});

test("synchronous service failures publish a completed unavailable state without an ownership TDZ", async () => {
  const state = owner("/sync-failure-test");
  const pluginService = {
    listPlugins: () => {
      throw new Error("Synchronous list failure");
    },
    getPluginsOverview: () => {
      throw new Error("Synchronous overview failure");
    },
  } as unknown as IPluginManagementService;
  await loadInto(state.set, state.get, {
    workspacePath: state.get().workspacePath!,
    workspaceIdentity: "host-a",
    configScope: "user",
    pluginService,
  });
  assert.equal(state.get().loading, false);
  assert.equal(state.get().marketplaceAvailabilityKnown, false);
  assert.equal(state.get().error, "Synchronous list failure");
});

test("inventory from a different remote identity cannot write back at the same path", async () => {
  const state = owner("/identity-test");
  const response = deferred<typeof stale>();
  const pluginService = {
    listPlugins: async () => ({ plugins: [], diagnostics: [] }),
    getPluginsOverview: () => response.promise,
  } as unknown as IPluginManagementService;
  const pending = loadInto(state.set, state.get, {
    workspacePath: state.get().workspacePath!,
    workspaceIdentity: "host-a",
    configScope: "user",
    pluginService,
  });
  state.set({ workspaceIdentity: "host-b" });
  response.resolve(stale);
  await pending;
  assert.equal(state.get().marketplaces, undefined);
  assert.equal(state.get().loading, true);
});
