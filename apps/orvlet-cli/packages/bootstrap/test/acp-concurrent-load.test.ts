// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/acp-concurrent-load.test.ts
// specs/acp.md: two session/load requests for the same stored session at once leave exactly one
// open runtime; the one replaced is closed, and shutdown closes the rest.
import assert from "node:assert/strict";
import test from "node:test";
import { runOrvletAcpAgent } from "../src/acp/entrypoint.ts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { createAcpHome, FakeAcpClient, startFakeModel } from "./acp-harness.ts";

test("concurrent loads of one session leave no runtime unclosed", { timeout: 120_000 }, async () => {
  const model = await startFakeModel([]);
  const home = await createAcpHome(model.port);
  const client = new FakeAcpClient();
  let created = 0;
  const closed = new Set<number>();
  const server = runOrvletAcpAgent({
    env: home.env,
    input: client.input,
    output: client.output,
    stderr: { write: () => true } as never,
    version: "test",
    createApp: async (options) => {
      const app = await createOrvletApp(options);
      const index = ++created;
      const close = app.close?.bind(app);
      app.close = async () => {
        closed.add(index);
        await close?.();
      };
      return app as never;
    },
  });
  try {
    await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const made = await client.call("session/new", { cwd: home.workspace, mcpServers: [] });
    const sessionId = (made.result as { sessionId: string }).sessionId;
    model.script.push({ text: ["stored"] });
    await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] });
    await client.call("session/close", { sessionId });
    const loads = await Promise.all([
      client.call("session/load", { sessionId, cwd: home.workspace, mcpServers: [] }),
      client.call("session/load", { sessionId, cwd: home.workspace, mcpServers: [] }),
    ]);
    for (const load of loads) assert.equal(load.error, undefined, JSON.stringify(load.error));
    // The first session and the first load are closed; only the second load stays open.
    assert.equal(created, 3);
    assert.deepEqual([...closed].sort(), [1, 2]);
  } finally {
    client.input.end();
    await server;
    await model.close();
    await home.cleanup();
  }
  assert.equal(closed.size, created, "a runtime was never closed");
});
