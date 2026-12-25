// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/external-agent-keeper.test.ts
// Keep external agents running after quit (specs/external-agents.md): the fake ACP agent through a
// real agent keeper. A detached agent keeps running and the next connection attaches to the same
// process with the cached initialize; a wrong token and a second client are refused; requests from
// the agent while nobody is attached are refused; End all ends it; orphans are removed without
// signalling unverified PIDs; the idle time ends a detached agent.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ExternalAgentTurnHandlers } from "@orvlet/contracts";
import { attachAgentKeeper, endAllAgentKeepers } from "@orvlet/shared/agent-keeper-control";
import {
  agentKeeperFolder,
  agentKeeperKey,
  agentKeeperSocketPath,
  readAgentKeeperRecord,
  writeAgentKeeperRecord,
} from "@orvlet/shared/agent-keeper-record";
import { AcpAgentConnection } from "../src/external-agent/acp-connection.ts";
import { keptAgentTransport } from "../src/external-agent/kept-agent-transport.ts";

const FAKE_AGENT = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));
const KEEPER_ENTRY = fileURLToPath(new URL("./fixtures/agent-keeper-entry.ts", import.meta.url));

function isRunning(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(check: () => boolean | Promise<boolean>, ms = 8_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function handlers(): ExternalAgentTurnHandlers & { texts: string[] } {
  const texts: string[] = [];
  return {
    texts,
    onUpdate: (update) => {
      if (update.type === "text") texts.push(update.text);
    },
    onNotice: () => undefined,
    requestPermission: () => new Promise(() => undefined),
  };
}

async function setup(t: test.TestContext, idleMs?: number) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-agent-keeper-"));
  const home = join(dir, "home");
  await mkdir(home);
  const log = join(dir, "agent.log");
  const key = agentKeeperKey({ workspaceKey: dir, taskId: "task-1", agentId: "fake" });
  const transport = keptAgentTransport({
    home,
    key,
    agentId: "fake",
    keeperCommand: { file: process.execPath, args: ["--import", "tsx", KEEPER_ENTRY] },
    keeperEnv: { ...process.env },
    idleMinutes: 30,
    configuredEnvNames: ["EXTRA"],
    ...(idleMs ? { idleMs } : {}),
  });
  const start = (extraEnv: Record<string, string> = {}) =>
    AcpAgentConnection.start({
      agentId: "fake",
      title: "Fake Agent",
      command: process.execPath,
      args: [FAKE_AGENT],
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", HOME: home, FAKE_ACP_LOG: log, ...extraEnv },
      installHint: "",
      clientVersion: "test",
      transport,
    });
  t.after(async () => {
    await endAllAgentKeepers(home);
    await rm(dir, { recursive: true, force: true });
  });
  const received = async () =>
    (await readFile(log, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { method?: string; id?: number; error?: { code: number } });
  return { dir, home, key, start, received, folder: agentKeeperFolder(home, key) };
}

test("a detached agent keeps running; the next client attaches to the same process", { timeout: 60_000 }, async (t) => {
  const { dir, start, received, folder, home } = await setup(t);
  const first = await start();
  const sessionId = await first.newSession(dir);
  const run = handlers();
  const result = await first.prompt({ sessionId, prompt: [{ type: "text", text: "hello" }], handlers: run, signal: new AbortController().signal });
  assert.equal(result.stopReason, "end_turn");
  const agentPid = first.pid;
  assert.ok(agentPid);
  await first.close();
  assert.equal(isRunning(agentPid), true, "the agent outlives the connection");

  const read = await readAgentKeeperRecord(folder);
  assert.equal(read.kind, "record");
  if (read.kind !== "record") return;
  assert.equal(read.record.agentPid, agentPid);
  await assert.rejects(attachAgentKeeper(read.record.socketPath, "0".repeat(64)), "a wrong token is refused");

  const second = await start();
  assert.equal(second.pid, agentPid, "attached to the same agent");
  assert.equal((await received()).filter((message) => message.method === "initialize").length, 1, "initialize once per process");
  await assert.rejects(attachAgentKeeper(read.record.socketPath, read.record.token), /Another Orvlet process/u);

  // A request from the agent while nobody is attached is refused (never approved).
  const pending = second.prompt({ sessionId, prompt: [{ type: "text", text: "permission" }], handlers: handlers(), signal: new AbortController().signal });
  pending.catch(() => undefined);
  await waitUntil(async () => (await received()).filter((message) => message.method === "session/prompt").length === 2);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await second.close();
  await waitUntil(async () => (await received()).some((message) => message.error?.code === -32000));
  assert.ok((await received()).some((message) => message.method === "session/cancel"), "the running turn was cancelled");

  const ended = await endAllAgentKeepers(home);
  assert.equal(ended.ended, 1);
  await waitUntil(() => !isRunning(agentPid));
  assert.equal((await readAgentKeeperRecord(folder)).kind, "none", "the record is removed");
});

test("orphans are removed without signalling a PID that is not a keeper", { timeout: 30_000 }, async (t) => {
  const { home, folder } = await setup(t);
  const bystander = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  t.after(() => bystander.kill("SIGKILL"));
  await writeAgentKeeperRecord(folder, {
    version: 1,
    kind: "external-agent",
    keeperPid: bystander.pid!,
    agentPid: bystander.pid!,
    socketPath: join(folder, "keeper.sock"),
    token: "a".repeat(64),
    agentId: "fake",
    startedAt: Date.now(),
    idleMinutes: 30,
    fingerprint: "b".repeat(64),
  });
  const result = await endAllAgentKeepers(home);
  assert.deepEqual(result, { ended: 0, signalled: 0, removed: 1, skipped: 0, failed: 0, stillRunning: 0 });
  assert.equal(isRunning(bystander.pid), true, "an unverified PID is never signalled");
  assert.equal((await readAgentKeeperRecord(folder)).kind, "none");
});

test("a detached agent ends after the keeper's idle time", { timeout: 30_000 }, async (t) => {
  const { start } = await setup(t, 400);
  const connection = await start();
  const agentPid = connection.pid;
  await connection.close();
  await waitUntil(() => !isRunning(agentPid));
});

test("a changed command or environment ends the old agent and starts a new one", { timeout: 60_000 }, async (t) => {
  const { start, folder } = await setup(t);
  const first = await start();
  const oldPid = first.pid;
  await first.close();
  const second = await start({ EXTRA: "changed" });
  assert.notEqual(second.pid, oldPid, "a new agent for the new environment");
  await waitUntil(() => !isRunning(oldPid), 8_000);
  const read = await readAgentKeeperRecord(folder);
  assert.equal(read.kind === "record" && read.record.agentPid, second.pid);
  await second.close();
});

test("a keeper that does not answer is ended (verified by ps) before a new one starts", { timeout: 60_000 }, async (t) => {
  const { start, folder } = await setup(t);
  const first = await start();
  const oldPid = first.pid;
  await first.close();
  const read = await readAgentKeeperRecord(folder);
  assert.equal(read.kind, "record");
  if (read.kind !== "record") return;
  // The keeper still runs but its socket is gone: attaching fails for another reason than busy.
  await rm(read.record.socketPath, { force: true });
  const second = await start();
  assert.notEqual(second.pid, oldPid);
  await waitUntil(() => !isRunning(read.record.keeperPid) && !isRunning(oldPid), 10_000);
  await second.close();
});

test("per-launch variables do not change the fingerprint: the same agent is reused", { timeout: 60_000 }, async (t) => {
  const { start } = await setup(t);
  const first = await start({ OTHER_PER_LAUNCH: "one" });
  const pid = first.pid;
  await first.close();
  const second = await start({ OTHER_PER_LAUNCH: "two" });
  assert.equal(second.pid, pid, "only the configured environment counts");
  await second.close();
});

test("a record from an older Orvlet with a live keeper is ended as an orphan (upgrade)", { timeout: 60_000 }, async (t) => {
  const { start, folder, home } = await setup(t);
  const first = await start();
  const oldAgent = first.pid;
  await first.close();
  const read = await readAgentKeeperRecord(folder);
  assert.equal(read.kind, "record");
  if (read.kind !== "record") return;
  const { fingerprint: _dropped, ...older } = read.record;
  await writeFile(join(folder, "keeper.json"), `${JSON.stringify(older)}\n`, { mode: 0o600 });
  const second = await start();
  assert.notEqual(second.pid, oldAgent);
  await waitUntil(() => !isRunning(read.record.keeperPid) && !isRunning(oldAgent), 10_000);
  await second.close();
  // End all treats such a record the same way.
  const again = await readAgentKeeperRecord(folder);
  assert.equal(again.kind, "record");
  if (again.kind !== "record") return;
  const { fingerprint: _gone, ...older2 } = again.record;
  await writeFile(join(folder, "keeper.json"), `${JSON.stringify(older2)}\n`, { mode: 0o600 });
  const ended = await endAllAgentKeepers(home);
  assert.equal(ended.signalled, 1);
  await waitUntil(() => !isRunning(again.record.keeperPid), 10_000);
});

test("the orphan check matches this record's keeper, not any keeper", { timeout: 60_000 }, async (t) => {
  const { start, folder, home } = await setup(t);
  const first = await start();
  await first.close();
  const read = await readAgentKeeperRecord(folder);
  assert.equal(read.kind, "record");
  if (read.kind !== "record") return;
  // A record in another task's folder that names this keeper's PID is not this keeper's record.
  const otherFolder = agentKeeperFolder(home, agentKeeperKey({ workspaceKey: "/other", taskId: "t2", agentId: "fake" }));
  await writeAgentKeeperRecord(otherFolder, { ...read.record, socketPath: join(otherFolder, "keeper.sock"), token: "d".repeat(64) });
  const ended = await endAllAgentKeepers(home);
  assert.equal(ended.ended, 1, "the real keeper is ended through its socket");
  assert.equal(ended.signalled, 0, "the foreign record's PID is not signalled as its keeper");
});

test("two starts at once for the same task share one agent", { timeout: 60_000 }, async (t) => {
  const { start } = await setup(t);
  const [one, two] = await Promise.allSettled([start(), start()]);
  const pids = [one, two].flatMap((result) => (result.status === "fulfilled" ? [result.value.pid] : []));
  // One attaches, the other is refused as busy or attaches after the first let go: never two agents.
  assert.ok(pids.length >= 1);
  if (pids.length === 2) assert.equal(pids[0], pids[1]);
  for (const result of [one, two]) if (result.status === "fulfilled") await result.value.close();
});

test("a keeper with the older generic title is ended when it holds this record's socket", { timeout: 60_000 }, async (t) => {
  const { home } = await setup(t);
  const folder = agentKeeperFolder(home, agentKeeperKey({ workspaceKey: "/old", taskId: "t-old", agentId: "fake" }));
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const socketPath = await agentKeeperSocketPath(folder);
  // An older keeper: generic title, holds its socket, never answers the protocol.
  const script = `process.title = "Orvlet agent keeper"; require("node:net").createServer(() => {}).listen(${JSON.stringify(socketPath)}); setTimeout(() => {}, 60000);`;
  const old = spawn(process.execPath, ["-e", script], { stdio: "ignore" });
  t.after(() => old.kill("SIGKILL"));
  await waitUntil(async () => (await lstat(socketPath).catch(() => undefined))?.isSocket() === true);
  await writeAgentKeeperRecord(folder, {
    version: 1,
    kind: "external-agent",
    keeperPid: old.pid!,
    agentPid: old.pid!,
    socketPath,
    token: "e".repeat(64),
    agentId: "fake",
    startedAt: Date.now(),
    idleMinutes: 30,
    fingerprint: "f".repeat(64),
  });
  const result = await endAllAgentKeepers(home);
  assert.equal(result.signalled, 1, "verified by the socket it holds");
  await waitUntil(() => !isRunning(old.pid));
});
