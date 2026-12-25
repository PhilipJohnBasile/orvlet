// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/handoff-checkpoint-row2651.test.ts
// specs/agent-handoff-checkpoints.md (row 2651): a long agent run saves handoff checkpoints
// periodically; after the agent process is killed, the run resumes from the last checkpoint, in the
// same store or in another store and folder (another machine).
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { copyFile, mkdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after, before } from "node:test";
import { SessionEventType, type SessionEvent, type SessionEventSink } from "@orvlet/contracts";
import {
  HANDOFF_CHECKPOINT_INTERVAL_ENV,
  handoffCheckpointFile,
  listHandoffCheckpoints,
  parseHandoffCheckpoint,
  pruneHandoffCheckpoints,
  readHandoffCheckpoint,
  resolveHandoffCheckpointIntervalSeconds,
  snapshotDigest,
  startHandoffCheckpointer,
  type HandoffSnapshot,
} from "../src/app/handoff-checkpoint.ts";
import { createAcpHome, FakeAcpClient, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

const CHILD = fileURLToPath(new URL("./support/handoff-agent-child.ts", import.meta.url));
let model: FakeModel;
let home: AcpHome;

before(async () => {
  model = await startFakeModel([], { skipMemoryExtraction: true });
  home = await createAcpHome(model.port);
});

after(async () => {
  await model.close();
  await home.cleanup();
});

function snapshot(messageCount: number, sessionId = "sess_unit-1"): HandoffSnapshot {
  return {
    version: 1,
    sessionId,
    cwd: "/work/project",
    title: "Unit",
    createdAt: "2026-10-31T10:00:00.000Z",
    updatedAt: "2026-10-31T10:00:01.000Z",
    messages: Array.from({ length: messageCount }, (_, index) => ({
      info: { id: `m${index}`, sessionID: sessionId, role: "user", time: { created: index } },
      parts: [],
    })) as unknown as HandoffSnapshot["messages"],
  };
}

function event(type: string): SessionEvent {
  return { id: "e", sessionId: "sess_unit-1", type, timestamp: new Date(), traceId: "t", sequenceNumber: 1, payload: {} } as unknown as SessionEvent;
}

test("the interval setting: default, override, environment, off, and out-of-range values", () => {
  assert.equal(resolveHandoffCheckpointIntervalSeconds({}), 60);
  assert.equal(resolveHandoffCheckpointIntervalSeconds({ [HANDOFF_CHECKPOINT_INTERVAL_ENV]: "15" }), 15);
  assert.equal(resolveHandoffCheckpointIntervalSeconds({ [HANDOFF_CHECKPOINT_INTERVAL_ENV]: "0" }), 0);
  assert.equal(resolveHandoffCheckpointIntervalSeconds({ [HANDOFF_CHECKPOINT_INTERVAL_ENV]: "abc" }), 60);
  assert.equal(resolveHandoffCheckpointIntervalSeconds({ [HANDOFF_CHECKPOINT_INTERVAL_ENV]: "999999" }), 3600);
  assert.equal(resolveHandoffCheckpointIntervalSeconds({ [HANDOFF_CHECKPOINT_INTERVAL_ENV]: "0.2" }), 1);
  assert.equal(resolveHandoffCheckpointIntervalSeconds({ [HANDOFF_CHECKPOINT_INTERVAL_ENV]: "15" }, 5), 5);
});

test("the checkpointer writes at turn start, on each tick while the turn runs, and at its end", async () => {
  const directory = join(home.home, "unit-checkpoints");
  let sink: SessionEventSink | undefined;
  let tick: (() => void) | undefined;
  let cleared = 0;
  let messages = 1;
  const checkpointer = startHandoffCheckpointer({
    sessionId: "sess_unit-1",
    cwd: "/work/project",
    directory,
    intervalSeconds: 30,
    runtime: { subscribeEvents: (next) => ((sink = next), () => undefined) },
    capture: async () => snapshot(messages),
    workspaceFacts: async (cwd) => ({ cwd, gitHead: "abc1234" }),
    setTimer: (callback, ms) => {
      assert.equal(ms, 30_000);
      tick = callback;
      return "timer";
    },
    clearTimer: () => {
      cleared += 1;
    },
  });
  const file = handoffCheckpointFile(directory, "sess_unit-1");
  sink!.onSessionEvent(event(SessionEventType.TurnStarted));
  await checkpointer.flush("periodic");
  assert.equal((await readHandoffCheckpoint(file)).reason, "turn_started");
  assert.equal((await readHandoffCheckpoint(file)).turnInFlight, true);

  // Nothing changed: a tick does not rewrite the file.
  tick!();
  await checkpointer.flush("periodic");
  assert.equal((await readHandoffCheckpoint(file)).sequence, 1);

  messages = 3;
  tick!();
  await checkpointer.flush("periodic");
  const mid = await readHandoffCheckpoint(file);
  assert.equal(mid.sequence, 2);
  assert.equal(mid.snapshot.messages.length, 3);
  assert.equal(mid.workspace.gitHead, "abc1234");

  messages = 4;
  sink!.onSessionEvent(event(SessionEventType.TurnComplete));
  await checkpointer.stop();
  const end = await readHandoffCheckpoint(file);
  assert.equal(end.reason, "turn_ended");
  assert.equal(end.turnInFlight, false);
  assert.equal(end.snapshot.messages.length, 4);
  assert.ok(cleared >= 1, "the timer is cleared when the turn ends");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
});

test("interval 0 starts nothing; a failing write never throws into the run", async () => {
  let subscribed = false;
  startHandoffCheckpointer({
    sessionId: "sess_unit-1",
    cwd: "/x",
    directory: join(home.home, "off"),
    intervalSeconds: 0,
    runtime: { subscribeEvents: () => ((subscribed = true), () => undefined) },
    capture: async () => snapshot(1),
  });
  assert.equal(subscribed, false);

  const warnings: string[] = [];
  let sink: SessionEventSink | undefined;
  const blocker = join(home.home, "not-a-folder");
  await writeFile(blocker, "x");
  const checkpointer = startHandoffCheckpointer({
    sessionId: "sess_unit-1",
    cwd: "/x",
    directory: join(blocker, "inside"),
    intervalSeconds: 5,
    runtime: { subscribeEvents: (next) => ((sink = next), () => undefined) },
    capture: async () => snapshot(1),
    workspaceFacts: async (cwd) => ({ cwd }),
    warn: (message) => warnings.push(message),
    setTimer: () => "t",
    clearTimer: () => undefined,
  });
  sink!.onSessionEvent(event(SessionEventType.TurnStarted));
  await checkpointer.stop();
  assert.deepEqual(warnings, ["could not save a handoff checkpoint"]);
});

test("a tampered or foreign checkpoint is refused; old ones are pruned; unreadable files are not listed", async () => {
  const directory = join(home.home, "verify-checkpoints");
  await mkdir(directory, { recursive: true });
  const good = snapshot(2, "sess_verify-1");
  const checkpoint = {
    kind: "orvlet.handoff-checkpoint",
    version: 1,
    sequence: 1,
    savedAt: "2026-10-31T10:00:02.000Z",
    reason: "periodic",
    turnInFlight: true,
    workspace: { cwd: "/work/project" },
    snapshot: good,
    snapshotSHA256: snapshotDigest(good),
  };
  parseHandoffCheckpoint(checkpoint);
  assert.throws(() => parseHandoffCheckpoint({ ...checkpoint, snapshot: { ...good, title: "Changed" } }), /checksum/u);
  assert.throws(() => parseHandoffCheckpoint({ ...checkpoint, kind: "other" }), /invalid/u);
  const foreign = snapshot(1, "sess_verify-1");
  (foreign.messages[0] as { info: { sessionID: string } }).info.sessionID = "sess_other";
  assert.throws(() => parseHandoffCheckpoint({ ...checkpoint, snapshot: foreign, snapshotSHA256: snapshotDigest(foreign) }), /does not belong/u);

  await writeFile(join(directory, "sess_verify-1.json"), JSON.stringify(checkpoint));
  await writeFile(join(directory, "garbage.json"), "{not json");
  const listed = await listHandoffCheckpoints(directory, "/work/project");
  assert.deepEqual(listed.map((item) => [item.sessionId, item.turnInFlight, item.messageCount]), [["sess_verify-1", true, 2]]);
  assert.deepEqual(await listHandoffCheckpoints(directory, "/elsewhere"), []);

  const old = new Date(Date.now() - 40 * 86_400_000);
  await utimes(join(directory, "garbage.json"), old, old);
  assert.equal(await pruneHandoffCheckpoints(directory, Date.now()), 1);
  assert.equal((await listHandoffCheckpoints(directory)).length, 1);
});

interface AgentProcess {
  client: FakeAcpClient;
  child: ChildProcess;
  exited: Promise<NodeJS.Signals | number | null>;
}

async function startAgentProcess(env: NodeJS.ProcessEnv): Promise<AgentProcess> {
  const child = spawn(process.execPath, ["--import", "tsx", CHILD], { env: { ...env }, stdio: ["pipe", "pipe", "inherit"] });
  const client = new FakeAcpClient();
  child.stdout!.pipe(client.output);
  client.input.pipe(child.stdin!);
  const exited = new Promise<NodeJS.Signals | number | null>((done) => child.once("exit", (code, signal) => done(signal ?? code)));
  const init = await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
  assert.equal(init.error, undefined, JSON.stringify(init.error));
  return { client, child, exited };
}

async function stopAgentProcess(agent: AgentProcess): Promise<void> {
  agent.client.input.end();
  const timer = setTimeout(() => agent.child.kill("SIGKILL"), 15_000);
  await agent.exited;
  clearTimeout(timer);
}

test("a long scripted run is killed mid-turn and resumed from its last checkpoint", { timeout: 240_000 }, async () => {
  const workspaceA = home.workspace;
  // A git folder with one tracked file that the run has edited but not committed.
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" } });
  git(workspaceA, "init", "-q");
  await writeFile(join(workspaceA, "tracked.txt"), "version one\n");
  git(workspaceA, "add", "tracked.txt");
  git(workspaceA, "commit", "-q", "-m", "initial");
  await writeFile(join(workspaceA, "tracked.txt"), "version two, edited by the run\n");
  const notes = join(workspaceA, "notes");
  await mkdir(notes, { recursive: true });
  const steps = 7;
  for (let index = 0; index < steps; index += 1) await writeFile(join(notes, `n${index}.txt`), `marker-note-${index}\n`);
  model.script.length = 0;
  for (let index = 0; index < steps; index += 1)
    model.script.push({ toolCall: { id: `call_${index}`, name: "Read", arguments: { file_path: join(notes, `n${index}.txt`) } }, delayMs: 900 });
  model.script.push({ text: ["Finished all notes."] });

  const dbA = join(home.home, "machine-a.db");
  const agentA = await startAgentProcess({ ...home.env, ORVLET_SESSION_DB_PATH: dbA, [HANDOFF_CHECKPOINT_INTERVAL_ENV]: "1" });
  const created = await agentA.client.call("session/new", { cwd: workspaceA, mcpServers: [] });
  const sessionId = (created.result as { sessionId: string }).sessionId;
  const checkpointDirectory = join(home.home, ".orvlet", "cli", "handoff-checkpoints");
  const file = handoffCheckpointFile(checkpointDirectory, sessionId);
  void agentA.client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Read every note, one at a time." }] });

  // Wait until several periodic checkpoints exist with at least three tool results in them.
  const deadline = Date.now() + 90_000;
  let last: Awaited<ReturnType<typeof readHandoffCheckpoint>> | undefined;
  let lastError = "";
  while (Date.now() < deadline) {
    last = await readHandoffCheckpoint(file).catch((error: unknown) => ((lastError = String(error)), undefined));
    if (last && last.sequence >= 4 && JSON.stringify(last.snapshot).includes("marker-note-2")) break;
    await new Promise((done) => setTimeout(done, 200));
  }
  assert.ok(last && last.sequence >= 4, `periodic checkpoints were written while the turn ran (${lastError})`);
  agentA.child.kill("SIGKILL");
  assert.equal(await agentA.exited, "SIGKILL", "the agent process is killed in the middle of the turn");

  // The file on disk is the last complete checkpoint: valid, checksum-bound, turn still in flight.
  const saved = await readHandoffCheckpoint(file);
  assert.ok(saved.sequence >= last.sequence);
  assert.equal(saved.turnInFlight, true);
  assert.equal(saved.workspace.cwd, workspaceA);
  assert.equal(saved.workspace.gitHead, git(workspaceA, "rev-parse", "HEAD").trim());
  assert.match(saved.workspace.patch ?? "", /\+version two, edited by the run/u, "the uncommitted tracked change is in the checkpoint");
  assert.ok(saved.workspace.uncommittedPaths?.includes("tracked.txt"));
  const savedText = JSON.stringify(saved.snapshot);
  assert.ok(savedText.includes("marker-note-0") && savedText.includes("marker-note-2"), "tool results so far are in the checkpoint");
  assert.ok(!savedText.includes("Finished all notes."), "the run had not finished");
  assert.ok(!savedText.includes("marker-note-6"), "later steps had not run");

  // 1. Another machine: a new store, another folder, the copied checkpoint file.
  const workspaceB = join(home.home, "machine-b-project");
  git(home.home, "clone", "-q", workspaceA, workspaceB);
  const copied = join(home.home, "copied-checkpoint.json");
  await copyFile(file, copied);
  const tampered = join(home.home, "tampered-checkpoint.json");
  await writeFile(tampered, (await readFile(file, "utf8")).replace("marker-note-0", "marker-note-X"));
  const patchTampered = join(home.home, "patch-tampered-checkpoint.json");
  await writeFile(patchTampered, (await readFile(file, "utf8")).replace("version two", "version evil"));
  const agentB = await startAgentProcess({ ...home.env, ORVLET_STORAGE_DIR: join(home.home, "machine-b-storage"), ORVLET_SESSION_DB_PATH: join(home.home, "machine-b.db"), [HANDOFF_CHECKPOINT_INTERVAL_ENV]: "0" });
  try {
    const refused = await agentB.client.call("_orvlet/session/resume_handoff_checkpoint", { cwd: workspaceB, file: tampered });
    assert.equal((refused.error as { code: number } | undefined)?.code, -32602, `a changed checkpoint is refused: ${JSON.stringify(refused).slice(0, 300)}`);
    const patchRefused = await agentB.client.call("_orvlet/session/resume_handoff_checkpoint", { cwd: workspaceB, file: patchTampered });
    assert.equal((patchRefused.error as { code: number } | undefined)?.code, -32602, "changed workspace changes are refused");
    const missing = await agentB.client.call("_orvlet/session/resume_handoff_checkpoint", { cwd: workspaceB, sessionId });
    assert.equal((missing.error as { code: number }).code, -32002, "machine B has no checkpoint of its own");

    const resumed = await agentB.client.call("_orvlet/session/resume_handoff_checkpoint", { cwd: workspaceB, file: copied });
    assert.equal(resumed.error, undefined, JSON.stringify(resumed.error));
    const result = resumed.result as { sessionId: string; imported: boolean; turnInFlight: boolean; localBehind: boolean; workspace: { originalCwd?: string; gitHeadMatches: boolean | null; changes: string } };
    assert.equal(result.sessionId, sessionId);
    assert.equal(result.imported, true);
    assert.equal(result.turnInFlight, true);
    assert.equal(result.workspace.originalCwd, workspaceA, "the checkpoint says it came from another folder");
    assert.equal(result.workspace.gitHeadMatches, true, "the clone is at the checkpoint's commit");
    assert.equal(result.workspace.changes, "available");
    assert.equal(await readFile(join(workspaceB, "tracked.txt"), "utf8"), "version one\n", "nothing is applied unless asked");

    const applied = await agentB.client.call("_orvlet/session/resume_handoff_checkpoint", { cwd: workspaceB, file: copied, applyWorkspaceChanges: true });
    assert.equal(applied.error, undefined, JSON.stringify(applied.error));
    const appliedResult = applied.result as { imported: boolean; workspace: { changes: string } };
    assert.equal(appliedResult.imported, false, "the session is already imported");
    assert.equal(appliedResult.workspace.changes, "applied");
    assert.equal(await readFile(join(workspaceB, "tracked.txt"), "utf8"), "version two, edited by the run\n");
    const again = await agentB.client.call("_orvlet/session/resume_handoff_checkpoint", { cwd: workspaceB, file: copied, applyWorkspaceChanges: true });
    assert.equal((again.result as { workspace: { changes: string } }).workspace.changes, "skipped", "never applied over local changes");

    const loaded = await agentB.client.call("session/load", { sessionId, cwd: workspaceB, mcpServers: [] });
    assert.equal(loaded.error, undefined, JSON.stringify(loaded.error));
    model.script.length = 0;
    model.script.push({ text: ["Resumed on machine B."] });
    const requestsBefore = model.turnRequests.length;
    const reply = await agentB.client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "The run was interrupted. Continue." }] });
    assert.deepEqual(reply.result, { stopReason: "end_turn" }, JSON.stringify(reply.error));
    const request = JSON.stringify(model.turnRequests[requestsBefore]);
    assert.ok(request.includes("Read every note, one at a time.") && request.includes("marker-note-1"), "the resumed run sees the checkpointed history");
  } finally {
    await stopAgentProcess(agentB);
  }

  // 2. The same machine after the crash: the store already has the session; nothing is imported.
  const agentC = await startAgentProcess({ ...home.env, ORVLET_SESSION_DB_PATH: dbA, [HANDOFF_CHECKPOINT_INTERVAL_ENV]: "0" });
  try {
    const listed = await agentC.client.call("_orvlet/session/handoff_checkpoints", { cwd: workspaceA });
    assert.equal(listed.error, undefined, JSON.stringify(listed.error));
    const items = (listed.result as { checkpoints: { sessionId: string; turnInFlight: boolean; file: string }[] }).checkpoints;
    assert.equal(items.length, 1);
    assert.equal(items[0]!.sessionId, sessionId);
    assert.equal(items[0]!.turnInFlight, true);
    const resumed = await agentC.client.call("_orvlet/session/resume_handoff_checkpoint", { cwd: workspaceA, sessionId });
    assert.equal(resumed.error, undefined, JSON.stringify(resumed.error));
    const result = resumed.result as { imported: boolean; localBehind: boolean; workspace: { originalCwd?: string; gitHeadMatches: boolean | null } };
    assert.equal(result.imported, false, "the crashed machine's own store already holds the session");
    assert.equal(result.localBehind, false);
    assert.equal(result.workspace.originalCwd, undefined);
  } finally {
    await stopAgentProcess(agentC);
  }
});
