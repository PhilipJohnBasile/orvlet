import assert from "node:assert/strict";
import test from "node:test";
import { startupWithGracePeriod } from "../src/runtime/methods/mcp-optional-startup.js";
import type { McpPort, McpServerConfig } from "@orvlet/contracts";
const server = (extra = {}) => ({ type: "stdio", command: "fixture", ...extra }) as McpServerConfig;
const pending = new Promise<never>(() => {});
test("settled optional server's long grace does not delay another optional server", async () => {
  const keepAlive = setTimeout(() => {}, 3000);
  const started = Date.now();
  try {
    const snapshot = await startupWithGracePeriod({
      port: { status: async () => ({ long: { status: "connected" }, short: { status: "connecting" } }), listTools: async () => [] } as unknown as McpPort,
      servers: { long: server({optional: true, startupGraceMs: 60000}), short: server({optional: true, startupGraceMs: 0}) }, graceMs: 60000, fullStartup: pending,
    });
    assert.deepEqual(snapshot.tools, []);
    assert.ok(Date.now() - started < 1000);
  } finally { clearTimeout(keepAlive); }
});
test("required server still gates startup after optional grace expires", async () => {
  const keepAlive = setTimeout(() => {}, 3000);
  let polls = 0;
  try {
    await startupWithGracePeriod({ port: { status: async () => ({ required: { status: ++polls < 3 ? "connecting" : "connected" } }), listTools: async () => [] } as unknown as McpPort, servers: { required: server(), optional: server({optional: true, startupGraceMs: 0}) }, graceMs: 0, fullStartup: pending });
    assert.ok(polls >= 3);
  } finally { clearTimeout(keepAlive); }
});
test("startup rejection is propagated without an orphan rejection", async () => {
  await assert.rejects(startupWithGracePeriod({port: {status: async () => ({}), listTools: async () => []} as unknown as McpPort, servers: {optional: server({optional: true})}, graceMs: 3000, fullStartup: Promise.reject(new Error("fixture failure"))}), /fixture failure/);
});
