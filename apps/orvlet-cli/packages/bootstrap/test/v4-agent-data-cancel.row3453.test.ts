// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-agent-data-cancel.row3453.test.ts
// (loads the built @orvlet/core and @orvlet/adapters). Row 3453 (specs/agent-data.md, "Waiting for a locked
// file and cancelling"): a real turn of a custom agent through the protocol agent with a scripted model on
// 127.0.0.1. Another OS process holds the agent's SQLite file write-locked; the model calls AgentData set; the
// call waits for the lock; the user stops the turn. The call ends well before the 5 s busy limit, the store's
// interruptAgent closed the agent's handle (the file is no longer open in this process), and after the other
// process releases its lock the key was never written. A later turn reopens the file and works.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after, before } from "node:test";
import { requestText, startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "./v4-host-harness.ts";

let harness: ProtocolAgentHarness;
const script: ModelStep[] = [];

before(async () => {
  harness = await startProtocolAgent(() => script.shift() ?? { text: "Done." }, { modelProperties: { promptProfile: "full" } });
  const agents = join(harness.home.workspace, ".orvlet", "agents");
  await mkdir(agents, { recursive: true });
  await writeFile(join(agents, "ledger.md"), "---\nname: ledger\ndescription: Keeps a ledger.\n---\nYou keep a ledger.\n");
});

after(async () => {
  await harness.close();
});

/** Whether this process has the file open (lsof on this process id). */
function openInThisProcess(file: string): boolean {
  const real = realpathSync(file);
  try {
    return execFileSync("lsof", ["-p", String(process.pid), "-Fn"], { encoding: "utf8" }).split("\n").some((line) => line === `n${real}`);
  } catch {
    return false;
  }
}

test("stopping a turn aborts an AgentData write that waits for a locked database, with no partial write", { timeout: 120_000 }, async () => {
  const ack = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "build" }, agentProfile: "custom:ledger" });
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);

  // The agent's database exists (a first write), so another process can lock it.
  script.push({ toolCall: { name: "AgentData", arguments: { action: "set", key: "warmup", value: 1 } } }, { text: "Warm." });
  await harness.host.command("sendText", sessionId, { text: "Warm up." });
  await harness.host.waitForAnswer(sessionId, "Warm.", 60_000);
  const folder = join(harness.home.env.HOME!, ".orvlet", "cli", "agent-data");
  const file = join(folder, (await readdir(folder)).find((name) => name.endsWith(".sqlite"))!);
  assert.ok(openInThisProcess(file), "the agent's handle is open after the first call");

  // Another OS process takes the write lock and keeps it until told to release.
  const holder = spawn(process.execPath, ["-e", `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(${JSON.stringify(file)}, { timeout: 0 });
    db.exec("BEGIN IMMEDIATE");
    process.stdout.write("locked\\n");
    process.stdin.once("data", () => { db.exec("ROLLBACK"); db.close(); process.stdout.write("released\\n"); process.exit(0); });
  `], { stdio: ["pipe", "pipe", "inherit"] });
  let holderOut = "";
  holder.stdout.on("data", (chunk: Buffer) => (holderOut += chunk.toString("utf8")));
  await harness.host.waitFor(() => holderOut.includes("locked"), 10_000, "the other process's lock");

  try {
    script.push({ toolCall: { name: "AgentData", arguments: { action: "set", key: "blocked/1", value: { partial: "never" } } } }, { text: "After." });
    await harness.host.command("sendText", sessionId, { text: "Store the blocked entry." });
    const toolRow = () => harness.host.rows(sessionId).find((row) => row.kind === "toolCall" && row.toolName === "AgentData" && JSON.stringify(row.input ?? {}).includes("blocked/1"));
    await harness.host.waitFor(() => toolRow()?.status === "running", 30_000, "the AgentData call to start");
    // Let it wait on the lock for a while: it is genuinely blocked, not finished.
    await new Promise((resolve) => setTimeout(resolve, 800));
    assert.equal(toolRow()?.status, "running", "the call is still waiting for the lock");

    const stoppedAt = Date.now();
    await harness.host.command("stop", sessionId, {});
    await harness.host.waitFor(() => toolRow()?.status !== "running" && harness.host.control(sessionId)?.phase !== "running", 10_000, "the stopped turn");
    const settledMs = Date.now() - stoppedAt;
    assert.ok(settledMs < 2_500, `the call stopped at once after Stop, not at the 5 s busy limit (${settledMs} ms)`);
    assert.notEqual(toolRow()?.status, "success", JSON.stringify(toolRow()));
    assert.equal(openInThisProcess(file), false, "interruptAgent closed the agent's database handle");
    console.log(JSON.stringify({ row3453AgentDataCancel: { waitedOnLockBeforeStopMs: 800, stopToSettledMs: settledMs, status: toolRow()?.status, handleOpenAfterStop: false } }));
  } finally {
    holder.stdin.write("release\n");
    await once(holder, "exit");
  }
  assert.match(holderOut, /released/u);

  // No partial or late write: the key is absent once the other process has let go.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const check = new DatabaseSync(file, { readOnly: true });
  try {
    const row = check.prepare("SELECT key FROM entries WHERE key = ?").get("blocked/1");
    assert.equal(row, undefined, "the cancelled write left nothing");
    assert.ok(check.prepare("SELECT key FROM entries WHERE key = ?").get("warmup"), "earlier data is intact");
  } finally {
    check.close();
  }

  // The next turn reopens the database: the key is still absent and a new write works.
  script.length = 0; // the stopped turn never asked for its "After." step
  const start = harness.model.turnRequests.length;
  script.push(
    { toolCall: { name: "AgentData", arguments: { action: "get", key: "blocked/1" } } },
    { toolCall: { name: "AgentData", arguments: { action: "set", key: "after/1", value: "ok" } } },
    { text: "Reopened." },
  );
  await harness.host.command("sendText", sessionId, { text: "Check again." });
  await harness.host.waitForAnswer(sessionId, "Reopened.", 60_000);
  const turn = harness.model.turnRequests.slice(start);
  assert.match(requestText(turn[1]!), /No value is stored under \\"blocked\/1\\"/u);
  assert.match(requestText(turn[2]!), /Stored \\"after\/1\\"/u);
});
