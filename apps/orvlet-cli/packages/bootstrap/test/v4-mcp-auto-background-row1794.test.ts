// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-mcp-auto-background-row1794.test.ts
// (loads the built @orvlet/core and @orvlet/adapters: build them first after changes).
// specs/background-tasks.md "Long MCP calls" (ledger row 1794), end to end through the real
// protocol agent with a fake desktop Host, a scripted model on 127.0.0.1 and a real stdio MCP server
// whose tool takes several seconds:
// - mcp.autoBackgroundMs in the user's config file moves a call that runs longer than the threshold
//   to the Background tasks panel as task mcp_… while the turn continues, and the result reaches the
//   agent as a task notification when the call finishes;
// - a call shorter than the threshold stays in the foreground;
// - 0 turns the move off, so the same long call finishes in the foreground.
import assert from "node:assert/strict";
import { access, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { connectMcp } from "./connect-mcp.ts";
import { requestText, startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "./v4-host-harness.ts";

const SLOW_MCP = resolve(import.meta.dirname, "fixtures/mcp-slow-tool-row1661.mjs");

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

async function waitUntil(check: () => Promise<boolean>, what: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const harnesses: ProtocolAgentHarness[] = [];
after(async () => {
  for (const harness of harnesses) await harness.close();
});

async function start(autoBackgroundMs: number | undefined, script: ModelStep[], respond: { current?: (body: Record<string, unknown>) => ModelStep | undefined }) {
  const harness = await startProtocolAgent((body) => respond.current?.(body) ?? script.shift() ?? { text: "Done." }, {
    modelProperties: { promptProfile: "full" },
    prepareHome: async (home) => {
      await writeFile(
        join(home.home, ".orvlet", "cli", "config.json"),
        JSON.stringify({
          mcp: {
            servers: { slow: { type: "stdio", command: process.execPath, args: [SLOW_MCP] } },
            ...(autoBackgroundMs === undefined ? {} : { autoBackgroundMs }),
          },
        }),
      );
    },
  });
  harnesses.push(harness);
  const ack = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  await connectMcp(harness.host, harness.home.workspace, "slow");
  return { harness, sessionId };
}

test("a call longer than mcp.autoBackgroundMs moves to the background and its result arrives later", { timeout: 180_000 }, async () => {
  const script: ModelStep[] = [];
  const respond: { current?: (body: Record<string, unknown>) => ModelStep | undefined } = {};
  const { harness, sessionId } = await start(1_000, script, respond);
  const dir = harness.home.workspace;
  const done = join(dir, "auto-done.txt");
  let moved = "";
  respond.current = (body) => {
    const text = requestText(body);
    if (text.includes("ran longer than 1 seconds, so it was moved to the background") && !text.includes("slow lookup auto finished")) {
      moved = text;
      return { text: "The lookup runs in the background." };
    }
    if (text.includes("slow lookup auto finished")) return { text: "The lookup finished: auto." };
    return undefined;
  };
  script.push({ toolCall: { name: "mcp__slow__slow_lookup", arguments: { marker: "auto", dir, seconds: 5 } } });
  await harness.host.command("sendText", sessionId, { text: "Look up the record." });
  await harness.host.waitForAnswer(sessionId, "The lookup runs in the background.", 60_000);
  assert.equal(await exists(done), false, "the turn continued before the MCP call finished");
  const taskId = /background task (mcp_[0-9a-f]+)/u.exec(moved)?.[1];
  assert.ok(taskId, "the tool result names the background task");
  assert.ok(JSON.stringify(harness.host.frames).includes(taskId), "the Background tasks projection lists the moved call");
  await waitUntil(() => exists(done), "the MCP call to finish in the background");
  await harness.host.waitForAnswer(sessionId, "The lookup finished: auto.", 30_000);
});

test("a call shorter than the threshold stays in the foreground", { timeout: 120_000 }, async () => {
  const script: ModelStep[] = [];
  const respond: { current?: (body: Record<string, unknown>) => ModelStep | undefined } = {};
  const { harness, sessionId } = await start(20_000, script, respond);
  const dir = harness.home.workspace;
  let sawBackgrounded = false;
  respond.current = (body) => {
    const text = requestText(body);
    if (text.includes("moved to the background")) sawBackgrounded = true;
    if (text.includes("slow lookup quick finished")) return { text: "Quick lookup done in the foreground." };
    return undefined;
  };
  script.push({ toolCall: { name: "mcp__slow__slow_lookup", arguments: { marker: "quick", dir, seconds: 1 } } });
  await harness.host.command("sendText", sessionId, { text: "Look up the quick record." });
  await harness.host.waitForAnswer(sessionId, "Quick lookup done in the foreground.", 60_000);
  assert.equal(sawBackgrounded, false);
});

test("0 turns the automatic move off", { timeout: 120_000 }, async () => {
  const script: ModelStep[] = [];
  const respond: { current?: (body: Record<string, unknown>) => ModelStep | undefined } = {};
  const { harness, sessionId } = await start(0, script, respond);
  const dir = harness.home.workspace;
  let sawBackgrounded = false;
  respond.current = (body) => {
    const text = requestText(body);
    if (text.includes("moved to the background")) sawBackgrounded = true;
    if (text.includes("slow lookup off finished")) return { text: "Long lookup finished in the foreground." };
    return undefined;
  };
  script.push({ toolCall: { name: "mcp__slow__slow_lookup", arguments: { marker: "off", dir, seconds: 3 } } });
  await harness.host.command("sendText", sessionId, { text: "Look up the long record." });
  await harness.host.waitForAnswer(sessionId, "Long lookup finished in the foreground.", 60_000);
  assert.equal(sawBackgrounded, false);
  assert.equal(await exists(join(dir, "off-done.txt")), true);
});
