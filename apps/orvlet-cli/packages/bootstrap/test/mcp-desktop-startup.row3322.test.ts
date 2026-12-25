// Real desktop protocol, isolated SQLite store, scripted loopback provider and gated stdio servers.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startProtocolAgent } from "./v4-host-harness.ts";

function offered(body: Record<string, unknown>) {
  return (body.tools as { function: { name: string } }[]).map((tool) => tool.function.name);
}

function indexed(body: Record<string, unknown>, name: string) {
  const entries = body.tools as { function: { name: string; description: string } }[];
  return entries.some((tool) => tool.function.name === "ToolSearch" && tool.function.description.includes(name));
}

async function events(gate: string): Promise<string[]> {
  try {
    return (await readFile(gate + ".log", "utf8")).split("\n").filter(Boolean);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return [];
  }
}

async function waitForEvent(gate: string, event: string) {
  const deadline = Date.now() + 5_000;
  while (!(await events(gate)).includes(event)) {
    assert.ok(Date.now() < deadline, "Expected MCP event " + event);
    await delay(20);
  }
}

test("desktop answers during initialization and can use one ready server while another is pending", { timeout: 60_000 }, async () => {
  const name = "mcp__early__lookup";
  const harness = await startProtocolAgent((body, index) => {
    if (index === 0) return { text: "First answer." };
    if (index === 1 && offered(body).includes("ToolSearch")) {
      return { toolCall: { name: "ToolSearch", arguments: { query: "select:" + name } } };
    }
    if (index <= 2 && offered(body).includes(name) && !JSON.stringify(body.messages).includes("Gated server result")) {
      return { toolCall: { name, arguments: {} } };
    }
    return { text: "Second answer." };
  }, {
    modelProperties: { promptProfile: "full", contextWindow: 32_768 },
    prepareHome: async ({ home }) => {
      const peer = (gate: string) => ({
        type: "stdio", enabled: true, command: process.execPath,
        args: [join(import.meta.dirname, "fixtures", "mcp-gated-stdio.mjs"), join(home, gate)],
      });
      await writeFile(join(home, ".orvlet", "cli", "config.json"), JSON.stringify({
        mcp: { servers: {
          early: peer("early"), late: peer("late"),
          broken: { type: "stdio", enabled: true, command: process.execPath, args: ["-e", "process.exit(3)"] },
        } },
      }));
    },
  });
  const { host, home, model } = harness;
  const early = join(home.home, "early");
  const late = join(home.home, "late");
  // Settings owns another stdio process. The Local Host test exercises that process pair.
  try {
    const created = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" } });
    assert.equal(created.status, "accepted");
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await host.subscribe(sessionId);
    assert.equal((await host.command("sendText", sessionId, { text: "First request" })).status, "accepted");
    await Promise.all([waitForEvent(early, "pending"), waitForEvent(late, "pending")]);
    await host.waitForAnswer(sessionId, "First answer.", 7_000);
    assert.deepEqual(await events(early), ["pending"]);
    assert.doesNotMatch(JSON.stringify(model.turnRequests[0]!.tools), /mcp__(early|late|broken)__/u);

    await writeFile(early, "go");
    await waitForEvent(early, "tools/list");
    assert.equal((await host.command("sendText", sessionId, { text: "Use the ready server" })).status, "accepted");
    await host.waitForAnswer(sessionId, "Second answer.", 7_000);
    const next = model.turnRequests[1]!;
    assert.ok(!offered(next).includes(name) && indexed(next, name), "the ready tool must be deferred and indexed");
    const selected = model.turnRequests[2]!;
    assert.ok(offered(selected).includes(name), "ToolSearch must load the schema before invocation");
    assert.match(JSON.stringify(selected.messages), /select:mcp__early__lookup/u);
    for (const request of model.turnRequests.slice(1)) {
      assert.doesNotMatch(JSON.stringify(request.tools), /mcp__(late|broken)__/u);
    }
    const messages = model.turnRequests.at(-1)?.messages as { role: string; content: unknown }[];
    assert.ok(messages.some((m) => m.role === "tool" && JSON.stringify(m.content).includes("Gated server result")));
    assert.deepEqual((await events(early)).filter((e) => e === "tools/call"), ["tools/call"]);
    assert.deepEqual(await events(late), ["pending"]);
  } finally {
    await Promise.all([writeFile(early, "go"), writeFile(late, "go")]);
    await harness.close();
  }
});
