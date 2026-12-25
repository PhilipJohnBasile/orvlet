import assert from "node:assert/strict";
import test from "node:test";
import { useMcpStore, setMcpStorePlatform, setMcpStoreDirectoryService } from "../src/store/mcpStore.js";
import type { McpDirectoryService } from "../src/store/mcpStoreDesktop.js";

const config = { type: "stdio" as const, command: "node", args: ["server path.js"] };
function reset() {
  setMcpStorePlatform(null); setMcpStoreDirectoryService(null);
  useMcpStore.setState({ nativeServers: [], servers: [], enabledStates: {}, statusSnapshots: {},
    currentProjectPath: "/same", currentWorkspaceIdentity: undefined, deletedPreloadMcpServers: new Set() });
}
function deferred() { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r; }); return { promise, resolve }; }

test("failed and unavailable persistence never publishes add/update/delete/enable", async () => {
  reset();
  await assert.rejects(useMcpStore.getState().addMcpServer("sample", config), /cannot be saved/);
  setMcpStorePlatform({ saveMcpToUserDirectory: async () => ({ success: true }) });
  await useMcpStore.getState().addMcpServer("sample", config);
  const saved = useMcpStore.getState();
  assert.equal(saved.nativeServers.length, 1);
  setMcpStorePlatform({ saveMcpToUserDirectory: async () => ({ success: false, error: "Disk write refused" }) });
  await assert.rejects(saved.updateMcpServer("sample", { ...config, command: "changed" }), /Disk write refused/);
  await assert.rejects(saved.deleteMcpServer("sample"), /Disk write refused/);
  await assert.rejects(saved.toggleServer(saved.servers[0]!.id, false), /Disk write refused/);
  assert.equal(useMcpStore.getState().nativeServers, saved.nativeServers);
  assert.equal(useMcpStore.getState().servers, saved.servers);
});

test("delete waits for durable acknowledgment and overlapping clicks are refused", async () => {
  reset();
  setMcpStorePlatform({ saveMcpToUserDirectory: async () => ({ success: true }) });
  await useMcpStore.getState().addMcpServer("sample", config);
  const gate = deferred(); let writes = 0;
  setMcpStorePlatform({ saveMcpToUserDirectory: async () => { writes++; await gate.promise; return { success: true }; } });
  const deleting = useMcpStore.getState().deleteMcpServer("sample");
  assert.equal(useMcpStore.getState().nativeServers.length, 1);
  await assert.rejects(useMcpStore.getState().addMcpServer("other", config), /Another MCP change/);
  gate.resolve(); await deleting;
  assert.equal(writes, 1); assert.equal(useMcpStore.getState().nativeServers.length, 0);
});

test("same-path remote Host switch cannot publish old acknowledgment or fall back locally", async () => {
  reset();
  const gate = deferred(); let localWrites = 0;
  setMcpStorePlatform({ saveMcpToUserDirectory: async () => { localWrites++; return { success: true }; } });
  useMcpStore.setState({ currentWorkspaceIdentity: "remote:ssh:first:/same" });
  await assert.rejects(useMcpStore.getState().addMcpServer("sample", config), /remote MCP/);
  const remote = { saveMcpToUserDirectory: async () => gate.promise } as unknown as McpDirectoryService;
  setMcpStoreDirectoryService(remote);
  const pending = useMcpStore.getState().addMcpServer("sample", config);
  useMcpStore.setState({ currentWorkspaceIdentity: "remote:ssh:second:/same" });
  gate.resolve(); await assert.rejects(pending, /previous workspace/);
  assert.equal(localWrites, 0); assert.equal(useMcpStore.getState().nativeServers.length, 0);
});

test("preload merge reports partial persistence and failed preload deletion retains projection", async () => {
  reset(); let calls = 0;
  setMcpStorePlatform({ saveMcpToUserDirectory: async () => ({ success: ++calls === 1, error: "write failed" }) });
  await assert.rejects(useMcpStore.getState().mergePreloadedMcpServers({ first: config, second: config }), /write failed/);
  assert.deepEqual(useMcpStore.getState().nativeServers.map((s) => s.name), ["first"]);
  await assert.rejects(useMcpStore.getState().deletePreloadedMcpServer("orvletagentmcp", "first"), /write failed/);
  assert.equal(useMcpStore.getState().nativeServers.length, 1);
  assert.equal(useMcpStore.getState().deletedPreloadMcpServers.size, 0);
  reset();
});

test("acknowledged disabled configuration remains disabled in the projection", async () => {
  reset();
  setMcpStorePlatform({ saveMcpToUserDirectory: async () => ({ success: true }) });
  await useMcpStore.getState().addMcpServer("sample", { ...config, enabled: false });
  assert.equal(useMcpStore.getState().servers[0]!.enabled, false);
  await useMcpStore.getState().updateMcpServer("sample", { ...config, enabled: true });
  assert.equal(useMcpStore.getState().servers[0]!.enabled, true);
  await useMcpStore.getState().updateMcpServer("sample", { ...config, enable: false });
  assert.equal(useMcpStore.getState().servers[0]!.enabled, false);
  await useMcpStore.getState().updateMcpServer("sample", { ...config, enabled: false, enable: true });
  assert.equal(useMcpStore.getState().servers[0]!.enabled, false);
  await useMcpStore.getState().updateMcpServer("sample", { ...config, enabled: true, enable: false });
  assert.equal(useMcpStore.getState().servers[0]!.enabled, false);
  reset();
});
