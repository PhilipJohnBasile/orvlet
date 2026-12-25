import assert from "node:assert/strict";
import test from "node:test";
test("actual desktop factory forwards remote MCP listing and revoke, preserving older preload absence", async (t) => {
  const before = Object.getOwnPropertyDescriptor(globalThis, "window");
  t.after(() => { if (before) Object.defineProperty(globalThis, "window", before); else Reflect.deleteProperty(globalThis, "window"); });
  const calls: unknown[][] = []; const clients = [{ grantId: "fixture-grant" }];
  Object.defineProperty(globalThis, "window", { configurable: true, value: { orvlet: {
    listRemoteMcpClients: async () => { calls.push(["list"]); return clients; },
    revokeRemoteMcpClient: async (id: string) => { calls.push(["revoke", id]); return []; },
  } } });
  const { createDesktopPlatform } = await import("../src/renderer/src/desktopPlatform.js");
  type Port = { listRemoteMcpClients?: () => Promise<unknown[]>; revokeRemoteMcpClient?: (id: string) => Promise<unknown[]> };
  const platform = createDesktopPlatform({ isLocalDevelopmentRuntime: true }) as Port;
  assert.equal(typeof platform.listRemoteMcpClients, "function"); assert.equal(typeof platform.revokeRemoteMcpClient, "function");
  assert.equal(await platform.listRemoteMcpClients!(), clients);
  assert.deepEqual(await platform.revokeRemoteMcpClient!("fixture-grant"), []);
  assert.deepEqual(calls, [["list"], ["revoke", "fixture-grant"]]);
  Object.defineProperty(globalThis, "window", { configurable: true, value: { orvlet: {} } });
  const older = createDesktopPlatform({ isLocalDevelopmentRuntime: false }) as Port;
  assert.equal(older.listRemoteMcpClients, undefined); assert.equal(older.revokeRemoteMcpClient, undefined);
});
