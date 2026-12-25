// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-send-now-join-row1661.test.ts
// (loads the built @orvlet/core and @orvlet/adapters: build them first after changes).
// specs/queued-prompts.md "Send now: Interrupt or Join" (ledger row 1661), end to end through the
// real protocol agent with a fake desktop Host and a scripted model on 127.0.0.1. A long Bash
// command is running when the user sends a message with Send now:
// - Join: the command keeps running in the background, the model's next request carries the new
//   message and the "manually backgrounded" result, the reply to the new message arrives first, and
//   the command's completion then arrives as a background-task notification;
// - Join with an in-flight MCP call (a real stdio MCP server whose tool takes 4 s): the call keeps
//   running as background task mcp_…, the reply arrives first, and the call's result arrives later
//   as a task notification;
// - Interrupt (the default): the turn is stopped and the command does not finish.
import assert from "node:assert/strict";
import { access, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { connectMcp } from "./connect-mcp.ts";
import { requestText, startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "./v4-host-harness.ts";

const SLOW_MCP = resolve(import.meta.dirname, "fixtures/mcp-slow-tool-row1661.mjs");
let harness: ProtocolAgentHarness;
const script: ModelStep[] = [];
let respond: ((body: Record<string, unknown>) => ModelStep | undefined) | undefined;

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

before(async () => {
  harness = await startProtocolAgent((body) => respond?.(body) ?? script.shift() ?? { text: "Done." }, {
    modelProperties: { promptProfile: "full" },
    // A real stdio MCP server with one slow tool (row 1661, MCP leg).
    prepareHome: async (home) => {
      await writeFile(
        join(home.home, ".orvlet", "cli", "config.json"),
        JSON.stringify({ mcp: { servers: { slow: { type: "stdio", command: process.execPath, args: [SLOW_MCP] } } } }),
      );
    },
  });
});

after(async () => {
  await harness.close();
});

function longCommand(name: string): ModelStep {
  const started = join(harness.home.workspace, `${name}-started.txt`);
  const done = join(harness.home.workspace, `${name}-done.txt`);
  return {
    toolCall: {
      name: "Bash",
      arguments: {
        command: `echo started > "${started}"; sleep 3; echo finished > "${done}"`,
        description: "Run the long job",
      },
    },
  };
}

async function newSession(): Promise<string> {
  const ack = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  return sessionId;
}

test("Join: the running command continues in the background and the new message joins the turn", { timeout: 120_000 }, async () => {
  const sessionId = await newSession();
  const start = harness.model.turnRequests.length;
  const done = join(harness.home.workspace, "join-done.txt");
  respond = (body) => {
    const text = requestText(body);
    if (text.includes("Command was manually backgrounded by user") && text.includes("Also, what is 2 + 2?")) {
      respond = undefined;
      return { text: "Four. The job keeps running." };
    }
    return undefined;
  };
  script.push(longCommand("join"));
  await harness.host.command("sendText", sessionId, { text: "Run the long job." });
  await waitUntil(() => exists(join(harness.home.workspace, "join-started.txt")), "the command to start");
  const sent = await harness.host.command("sendText", sessionId, {
    text: "Also, what is 2 + 2?",
    requestedDelivery: "startNow",
    sendNowMode: "join",
  });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await harness.host.waitForAnswer(sessionId, "Four. The job keeps running.", 30_000);
  assert.equal(await exists(done), false, "the reply arrived before the command finished");
  // The command was not stopped: it finishes in the background and its result is delivered.
  script.push({ text: "The job finished." });
  await waitUntil(() => exists(done), "the background command to finish");
  await harness.host.waitForAnswer(sessionId, "The job finished.", 30_000);
  const requests = harness.model.turnRequests.slice(start).map((body) => requestText(body));
  assert.ok(
    requests.some((text) => /join-done|finished|completed/u.test(text) && /background/iu.test(text)),
    "a later request carries the background completion",
  );
});

/** The id of the queued message with this text, from the conversation frames. */
function queueItemIdOf(text: string): string | undefined {
  let found: string | undefined;
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) return value.forEach(visit);
    const record = value as Record<string, unknown>;
    if (typeof record.queueItemId === "string" && record.text === text) found = record.queueItemId;
    Object.values(record).forEach(visit);
  };
  harness.host.frames.forEach(visit);
  return found;
}

test("Join from the queue: a queued message sent now joins the running turn", { timeout: 120_000 }, async () => {
  const sessionId = await newSession();
  const done = join(harness.home.workspace, "queued-done.txt");
  respond = (body) => {
    const text = requestText(body);
    if (text.includes("Command was manually backgrounded by user") && text.includes("Queued question: what is 3 + 3?")) {
      respond = undefined;
      return { text: "Six, while the job runs." };
    }
    return undefined;
  };
  script.push(longCommand("queued"));
  await harness.host.command("sendText", sessionId, { text: "Run the queued long job." });
  await waitUntil(() => exists(join(harness.home.workspace, "queued-started.txt")), "the command to start");
  const queued = await harness.host.command("sendText", sessionId, {
    text: "Queued question: what is 3 + 3?",
    requestedDelivery: "queue",
  });
  assert.equal(queued.status, "accepted", JSON.stringify(queued));
  let queueItemId: string | undefined;
  await waitUntil(async () => (queueItemId = queueItemIdOf("Queued question: what is 3 + 3?")) !== undefined, "the queue item");
  const sent = await harness.host.command("sendQueuedNow", sessionId, { queueItemId, sendNowMode: "join" }, harness.host.casBase(sessionId));
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await harness.host.waitForAnswer(sessionId, "Six, while the job runs.", 30_000);
  assert.equal(await exists(done), false, "the reply arrived before the command finished");
  script.push({ text: "Queued job finished." });
  await waitUntil(() => exists(done), "the background command to finish");
  await harness.host.waitForAnswer(sessionId, "Queued job finished.", 30_000);
});

test("Join: a foreground subagent continues in the background and reports later", { timeout: 120_000 }, async () => {
  const sessionId = await newSession();
  let releaseChild!: () => void;
  const childGate = new Promise<void>((done) => (releaseChild = done));
  let childWaiting = false;
  let childAnswered = false;
  respond = (body) => {
    const text = requestText(body);
    const messages = (body.messages as Array<{ role?: string; content?: unknown }>) ?? [];
    const isChild = messages.some((message) => message.role === "user" && String(message.content).startsWith("SLOW-CHILD-PROMPT"));
    if (isChild && !childAnswered) {
      childWaiting = true;
      return childGate.then(() => {
        childAnswered = true;
        return { text: "Child result: 42 widgets." };
      }) as never;
    }
    if (text.includes("Meanwhile, say hello")) return { text: "Hello while the agent works." };
    return undefined;
  };
  script.push({
    toolCall: { name: "Agent", arguments: { subagent_type: "general-purpose", description: "Slow count", prompt: "SLOW-CHILD-PROMPT count widgets" } },
  });
  await harness.host.command("sendText", sessionId, { text: "Delegate the slow count." });
  await waitUntil(async () => childWaiting, "the subagent's model request");
  const sent = await harness.host.command("sendText", sessionId, {
    text: "Meanwhile, say hello",
    requestedDelivery: "startNow",
    sendNowMode: "join",
  });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await harness.host.waitForAnswer(sessionId, "Hello while the agent works.", 30_000);
  assert.equal(childAnswered, false, "the reply arrived while the subagent was still running");
  respond = (body) => (requestText(body).includes("42 widgets") ? { text: "The agent counted 42 widgets." } : undefined);
  releaseChild();
  await harness.host.waitForAnswer(sessionId, "The agent counted 42 widgets.", 30_000);
  respond = undefined;
});

test("Join: an in-flight MCP call continues as a background task and its result arrives later", { timeout: 120_000 }, async () => {
  const sessionId = await newSession();
  const dir = harness.home.workspace;
  const done = join(dir, "mcpjoin-done.txt");
  await connectMcp(harness.host, harness.home.workspace, "slow");
  let backgroundedResult = "";
  respond = (body) => {
    const text = requestText(body);
    if (text.includes("moved to the background by the user's Send now (Join)") && text.includes("Meanwhile, what is 5 + 5?")) {
      backgroundedResult = text;
      respond = (later) =>
        requestText(later).includes("slow lookup mcpjoin finished") ? { text: "The lookup finished: mcpjoin." } : undefined;
      return { text: "Ten. The lookup keeps running." };
    }
    return undefined;
  };
  script.push({ toolCall: { name: "mcp__slow__slow_lookup", arguments: { marker: "mcpjoin", dir, seconds: 4 } } });
  await harness.host.command("sendText", sessionId, { text: "Look up the record slowly." });
  await waitUntil(() => exists(join(dir, "mcpjoin-started.txt")), "the MCP call to start", 60_000);
  const sent = await harness.host.command("sendText", sessionId, {
    text: "Meanwhile, what is 5 + 5?",
    requestedDelivery: "startNow",
    sendNowMode: "join",
  });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await harness.host.waitForAnswer(sessionId, "Ten. The lookup keeps running.", 30_000);
  assert.equal(await exists(done), false, "the reply arrived before the MCP call finished");
  const taskId = /background task (mcp_[0-9a-f]+)/u.exec(backgroundedResult)?.[1];
  assert.ok(taskId, "the tool result names the background task");
  // The Background tasks projection shows the moved call while it runs, owned by this task.
  const frames = JSON.stringify(harness.host.frames);
  assert.ok(frames.includes(taskId), "the background task appears in the session's frames");
  await waitUntil(() => exists(done), "the MCP call to finish in the background");
  await harness.host.waitForAnswer(sessionId, "The lookup finished: mcpjoin.", 30_000);
  respond = undefined;
});

test("Interrupt (default): Send now stops the turn and its command", { timeout: 120_000 }, async () => {
  const sessionId = await newSession();
  const done = join(harness.home.workspace, "interrupt-done.txt");
  script.push(longCommand("interrupt"));
  await harness.host.command("sendText", sessionId, { text: "Run the long job again." });
  await waitUntil(() => exists(join(harness.home.workspace, "interrupt-started.txt")), "the command to start");
  script.push({ text: "Answering right away." });
  const sent = await harness.host.command("sendText", sessionId, { text: "Stop and answer this.", requestedDelivery: "startNow" });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await harness.host.waitForAnswer(sessionId, "Answering right away.", 30_000);
  await new Promise((done) => setTimeout(done, 4_000));
  assert.equal(await exists(done), false, "the interrupted command did not finish");
});
