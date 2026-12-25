// Main's End all also ends kept external agents (specs/external-agents.md, "Keep external agents
// running after quit"): a real agent keeper with the fake ACP agent is ended and its record removed.
// Run with: pnpm exec tsx --test tests/external-agent-keepers-end-all.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  attachAgentKeeper,
  endAllAgentKeepers,
  startAgentKeeperProcess,
  survivingAgentGroupMembers,
} from "../packages/shared/src/agent-keeper/control.ts";
import {
  AGENT_KEEPER_LOCK_FILE,
  agentKeeperFolder,
  agentKeeperKey,
  readAgentKeeperRecord,
} from "../packages/shared/src/agent-keeper/record.ts";
import { withFileLock } from "../packages/shared/src/node/privateFilePersistence.ts";
import { endAllKeptAgents } from "../packages/desktop/src/main/providerHost/agentKeepersEndAll.ts";

const FAKE_AGENT = resolve("apps/orvlet-cli/packages/adapters/test/fixtures/fake-acp-agent.mjs");
const KEEPER_ENTRY = resolve("apps/orvlet-cli/packages/adapters/test/fixtures/agent-keeper-entry.ts");

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("End all ends a kept external agent and removes its record", { timeout: 30_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-end-all-agents-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  await mkdir(home);
  const folder = agentKeeperFolder(home, agentKeeperKey({ workspaceKey: dir, taskId: "t", agentId: "fake" }));
  const started = await startAgentKeeperProcess({
    keeperCommand: { file: process.execPath, args: ["--import", "tsx", KEEPER_ENTRY] },
    keeperEnv: { ...process.env },
    folder,
    command: process.execPath,
    args: [FAKE_AGENT],
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", HOME: home },
    agentId: "fake",
    idleMinutes: 30,
    fingerprint: "c".repeat(64),
  });
  const attachment = await attachAgentKeeper(started.socketPath, started.token);
  const agentPid = attachment.agentPid;
  attachment.socket.destroy();
  assert.equal(isRunning(agentPid), true);

  const messages: string[] = [];
  const ended = await endAllKeptAgents(home, { info: (message) => messages.push(message), warn: (message) => messages.push(message) });
  assert.deepEqual(ended, { ended: 1, stillRunning: 0 });
  const deadline = Date.now() + 8_000;
  while (isRunning(agentPid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.equal(isRunning(agentPid), false, "the agent's process group ended");
  assert.equal((await readAgentKeeperRecord(folder)).kind, "none");
  assert.match(messages.join("\n"), /1 ended/);
});

test("End all goes on to the other folders when one folder's lock is held", { timeout: 30_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-end-all-busy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  await mkdir(home);
  const busy = agentKeeperFolder(home, agentKeeperKey({ workspaceKey: dir, taskId: "busy", agentId: "fake" }));
  await mkdir(busy, { recursive: true });
  // Another live Orvlet process holds the busy folder's lock (this process's PID stands in).
  const lockFolder = `${join(busy, AGENT_KEEPER_LOCK_FILE)}.lock`;
  await mkdir(lockFolder);
  await writeFile(join(lockFolder, "owner-held.json"), `${JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: "held" })}\n`);
  const folder = agentKeeperFolder(home, agentKeeperKey({ workspaceKey: dir, taskId: "free", agentId: "fake" }));
  const started = await startAgentKeeperProcess({
    keeperCommand: { file: process.execPath, args: ["--import", "tsx", KEEPER_ENTRY] },
    keeperEnv: { ...process.env },
    folder,
    command: process.execPath,
    args: [FAKE_AGENT],
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", HOME: home },
    agentId: "fake",
    idleMinutes: 30,
    fingerprint: "c".repeat(64),
  });
  const attachment = await attachAgentKeeper(started.socketPath, started.token);
  const agentPid = attachment.agentPid;
  attachment.socket.destroy();

  const result = await endAllAgentKeepers(home, { lockMaxWaitMs: 600 });
  assert.equal(result.skipped, 1, "the busy folder is skipped");
  assert.equal(result.failed, 0, "only a lock timeout counts as busy");
  assert.equal(result.ended, 1, "the other folder's agent is still ended");
  const deadline = Date.now() + 8_000;
  while (isRunning(agentPid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.equal(isRunning(agentPid), false);
});

test("withFileLock makes only the lock folder private (0700), not missing parents", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-lock-mode-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, "a", "b", "keeper.lock");
  const umask = process.umask();
  await withFileLock(target, async () => {
    assert.equal((await stat(join(dir, "a"))).mode & 0o777, 0o777 & ~umask, "a parent keeps the usual mode");
    assert.equal((await stat(`${target}.lock`)).mode & 0o777, 0o700);
  });
});

test("a kept agent that exits by itself takes what is left of its process group with it", { timeout: 30_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-keeper-group-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  await mkdir(home);
  const folder = agentKeeperFolder(home, agentKeeperKey({ workspaceKey: dir, taskId: "g", agentId: "sh" }));
  const pidFile = join(dir, "child.pid");
  // The agent leaves a background child in its group and exits.
  await startAgentKeeperProcess({
    keeperCommand: { file: process.execPath, args: ["--import", "tsx", KEEPER_ENTRY] },
    keeperEnv: { ...process.env },
    folder,
    command: "/bin/sh",
    args: ["-c", `trap '' TERM; sleep 60 & echo $! > '${pidFile}'; sleep 1; exit 0`],
    cwd: dir,
    env: { PATH: "/usr/bin:/bin", HOME: home },
    agentId: "sh",
    idleMinutes: 30,
    fingerprint: "d".repeat(64),
  });
  let childPid: number | undefined;
  const found = Date.now() + 5_000;
  while (childPid === undefined && Date.now() < found) {
    const text = await readFile(pidFile, "utf8").catch(() => "");
    if (/^\d+/u.test(text)) childPid = Number.parseInt(text, 10);
    else await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(childPid, "the background child started");
  const deadline = Date.now() + 10_000;
  while (isRunning(childPid!) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  assert.equal(isRunning(childPid!), false, "the surviving group member was ended by the keeper");
});

test("surviving members of a gone agent's group are found by group and a start time between start and exit", async () => {
  const startedAt = Date.parse("2026-09-30T10:00:00.400Z");
  const exitedAt = Date.parse("2026-09-30T10:10:00.200Z");
  const at = (iso: string) => Date.parse(iso);
  const list = async () => [
    { pid: 501, pgid: 500, startMs: at("2026-09-30T10:00:00.000Z") }, // same second as the agent
    { pid: 502, pgid: 500, startMs: at("2026-09-30T10:05:00.000Z") }, // a later child
    { pid: 503, pgid: 500, startMs: at("2026-09-30T09:00:00.000Z") }, // older: not the agent's group
    { pid: 504, pgid: 777, startMs: at("2026-09-30T10:01:00.000Z") }, // another group
    { pid: 505, pgid: 500, startMs: at("2026-09-30T10:20:00.000Z") }, // after the exit: a reused group
  ];
  assert.deepEqual(await survivingAgentGroupMembers(500, startedAt, exitedAt, list), [501, 502]);
  // A process with the agent's PID is alive again: the group ID was reused, nothing is ended.
  const reused = async () => [...(await list()), { pid: 500, pgid: 500, startMs: at("2026-09-30T11:00:00.000Z") }];
  assert.deepEqual(await survivingAgentGroupMembers(500, startedAt, exitedAt, reused), []);
});
