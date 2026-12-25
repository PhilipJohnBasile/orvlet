// Run with: ORVLET_TEST_REAL_SANDBOX=1 pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/sandbox-env-agent.e2e.test.ts
// An agent task uses the sandbox environment its user approved (specs/portable-sandbox-environments.md,
// "Agent tasks") through the built `orvlet exec` with a scripted model on 127.0.0.1, an isolated home
// and real macOS Seatbelt: the first SandboxEnv call creates the approved environment, after the
// instance is lost the next call rehydrates it into a new instance under the same task at the next
// lease epoch, the old lease is stale, another task is refused, and build mode denies the call.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { CLI_BUNDLE, createIsolatedHome, runCli, startFakeModel, type ModelStep } from "./headless-harness.ts";

const REAL = process.env.ORVLET_TEST_REAL_SANDBOX === "1" && process.platform === "darwin";
const skip = !existsSync(CLI_BUNDLE) ? "needs the built CLI" : REAL ? false : "set ORVLET_TEST_REAL_SANDBOX=1 on macOS";

type ChatMessage = { role: string; content?: unknown };

function lastToolResult(body: Record<string, unknown>): string {
  const tool = ((body.messages as ChatMessage[] | undefined) ?? []).filter((message) => message.role === "tool").at(-1);
  return typeof tool?.content === "string" ? tool.content : JSON.stringify(tool?.content ?? "");
}

test("an agent task creates its approved sandbox environment and rehydrates it after loss", { skip, timeout: 300_000 }, async (t) => {
  const queue: ModelStep[] = [];
  const model = await startFakeModel(() => queue.shift() ?? { text: "Done." });
  const home = await createIsolatedHome(model.port, { contextWindow: 200_000, promptProfile: "full" });
  const { env, workspace } = home;
  const cli = (args: string[]) => runCli(args, { env, cwd: workspace, timeoutMs: 120_000 });
  const json = (text: string) => JSON.parse(text.trim().split("\n").at(-1) ?? "{}");
  const rootTasks = () => {
    const db = new DatabaseSync(env.ORVLET_SESSION_DB_PATH!);
    try {
      return (db.prepare("select id from session where parent_id is null order by time_created, id").all() as Array<{ id: string }>).map((row) => row.id);
    } finally {
      db.close();
    }
  };
  try {
    const inputs = join(home.home, "inputs");
    await mkdir(inputs, { recursive: true });
    await writeFile(join(inputs, "data.csv"), "id,value\n1,10\n");
    const manifestPath = join(inputs, "manifest.json");
    await writeFile(
      manifestPath,
      JSON.stringify({
        version: 1,
        name: "demo",
        setupRevision: "r1",
        execution: { network: "off", resources: { timeoutSeconds: 30, maxOutputBytes: 65536 } },
        staged: [{ source: join(inputs, "data.csv"), target: "inputs/data.csv", sha256: createHash("sha256").update("id,value\n1,10\n").digest("hex") }],
        artifacts: ["outputs"],
      }),
    );

    // 1. A task of this Local Host: the first headless run creates it.
    queue.push({ text: "Hello." });
    const first = await cli(["exec", "--cwd", workspace, "--json", "Say hello"]);
    assert.equal(first.code, 0, first.stderr);
    const [taskId] = rootTasks();
    assert.ok(taskId);

    // 2. The user approves the manifest for that task; an unknown task is refused.
    const unknown = await cli(["sandbox", "env", "approve", manifestPath, "--task", "sess_missing", "--json"]);
    const digest = (json(unknown.stdout) as { digest: string }).digest;
    const refused = await cli(["sandbox", "env", "approve", manifestPath, "--task", "sess_missing", "--approve", digest]);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /No Local Host task with the id sess_missing/u);
    const approved = await cli(["sandbox", "env", "approve", manifestPath, "--task", taskId, "--approve", digest, "--json"]);
    assert.equal(approved.code, 0, approved.stderr);
    assert.equal(json(approved.stdout).owner.instanceState, "approved");

    // 3. Build mode denies the call (it would ask); nothing is created or journaled.
    queue.push({ toolCall: { name: "SandboxEnv", arguments: { environment: "demo", command: "touch outputs/denied.txt" } } }, { text: "Denied." });
    const denied = await cli(["exec", "--cwd", workspace, "--resume", taskId, "--json", "Try the environment"]);
    assert.equal(denied.code, 0, denied.stderr);
    const deniedResult = lastToolResult(model.turnRequests.at(-1)!);
    t.diagnostic(`build mode: ${deniedResult.slice(0, 300)}`);
    assert.match(deniedResult, /denied|not allowed|permission/iu);
    assert.doesNotMatch(deniedResult, /Exit code/u);
    assert.equal(json((await cli(["sandbox", "env", "status", "demo", "--json"])).stdout).instanceState, "approved");

    // 4. Full access: the first call creates the environment (epoch 1), the second reuses it.
    queue.push(
      { toolCall: { name: "SandboxEnv", arguments: { environment: "demo", command: "mkdir -p outputs && echo one > outputs/a.txt && head -1 inputs/data.csv" } } },
      { toolCall: { name: "SandboxEnv", arguments: { environment: "demo", command: "cat outputs/a.txt" } } },
      { text: "Done." },
    );
    const created = await cli(["exec", "--cwd", workspace, "--resume", taskId, "--mode", "yolo", "--json", "Prepare the outputs"]);
    assert.equal(created.code, 0, created.stderr);
    const createdResult = lastToolResult(model.turnRequests.at(-2)!);
    assert.match(createdResult, /Exit code 0 in demo \(instance created, lease epoch 1/u);
    assert.match(createdResult, /id,value/u);
    const warmResult = lastToolResult(model.turnRequests.at(-1)!);
    t.diagnostic(`created: ${createdResult.slice(0, 300)}`);
    t.diagnostic(`warm: ${warmResult.slice(0, 300)}`);
    assert.match(warmResult, /instance warm, lease epoch 1/u);
    assert.match(warmResult, /stdout:\none/u);
    const status1 = json((await cli(["sandbox", "env", "status", "demo", "--json"])).stdout);
    assert.deepEqual(status1.owner, { taskId, workspaceIdentity: workspace });
    assert.equal(status1.lease.epoch, 1);

    // 5. Another task cannot use it.
    queue.push({ toolCall: { name: "SandboxEnv", arguments: { environment: "demo", command: "touch outputs/other.txt" } } }, { text: "Refused." });
    const other = await cli(["exec", "--cwd", workspace, "--mode", "yolo", "--json", "Use the environment"]);
    assert.equal(other.code, 0, other.stderr);
    const otherResult = lastToolResult(model.turnRequests.at(-1)!);
    t.diagnostic(`other task: ${otherResult.slice(0, 300)}`);
    assert.match(otherResult, /belongs to another task or workspace/u);

    // 6. The user snapshots and approves; the instance is then lost.
    const snapshot = json((await cli(["sandbox", "env", "snapshot", "demo", "--lease", status1.lease.id, "--json"])).stdout);
    assert.equal((await cli(["sandbox", "env", "approve-snapshot", "demo", snapshot.id, "--digest", snapshot.digest])).code, 0);
    await rm(join(home.home, ".orvlet", "workspace", `sandbox-env-${status1.lease.instanceId}`), { recursive: true, force: true });

    // 7. The task's next call rehydrates into a new instance under the same owner at epoch 2.
    queue.push({ toolCall: { name: "SandboxEnv", arguments: { environment: "demo", command: "cat outputs/a.txt && ls inputs" } } }, { text: "Restored." });
    const restored = await cli(["exec", "--cwd", workspace, "--resume", taskId, "--mode", "yolo", "--json", "Continue"]);
    assert.equal(restored.code, 0, restored.stderr);
    const restoredResult = lastToolResult(model.turnRequests.at(-1)!);
    t.diagnostic(`after loss: ${restoredResult.slice(0, 300)}`);
    assert.match(restoredResult, /Exit code 0 in demo \(instance rehydrated, lease epoch 2/u);
    assert.match(restoredResult, /stdout:\none\ndata\.csv/u);
    const status2 = json((await cli(["sandbox", "env", "status", "demo", "--json"])).stdout);
    assert.deepEqual(status2.owner, status1.owner);
    assert.equal(status2.lease.epoch, 2);
    assert.notEqual(status2.lease.instanceId, status1.lease.instanceId);
    const stale = await cli(["sandbox", "env", "run", "demo", "--lease", status1.lease.id, "--", "/usr/bin/true"]);
    assert.equal(stale.code, 1);
    assert.match(stale.stderr, /is stale/u);
    t.diagnostic(`old lease: ${stale.stderr.trim()}`);
    const journal = (await readFile(join(home.home, ".orvlet", "cli", "sandbox-environments", "demo", "journal.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(journal.filter((entry) => entry.kind === "intent").length, 3, "the denied and refused calls journaled nothing");
    assert.equal(journal.filter((entry) => entry.kind === "result" && entry.exitCode === 0).length, 3);
  } finally {
    await model.close();
    await home.cleanup();
  }
});

const pause = (ms: number) => new Promise((resolvePause) => setTimeout(resolvePause, ms));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const readCount = async (path: string) => Number((await readFile(path, "utf8").catch(() => "-1")).trim());

/** A double-forked `setsid` daemon that leaves the instance and counts into the read-write mount. */
function daemonCommand(counter: string, pidFile: string): string {
  const perl = `use POSIX (); exit 0 if fork(); POSIX::setsid(); exit 0 if fork(); chdir("/"); open(STDIN,"</dev/null"); open(STDOUT,">/dev/null"); open(STDERR,">/dev/null"); open(my $p, ">", "${pidFile}"); print $p $$; close $p; my $n=0; for (1..400) { $n++; open(my $f, ">", "${counter}"); print $f $n; close $f; select(undef,undef,undef,0.1); }`;
  return `/usr/bin/perl -e '${perl}' && sleep 1`;
}

test("daemon probe: detached processes of a run end before its result, through the CLI and the agent tool", { skip, timeout: 300_000 }, async (t) => {
  const queue: ModelStep[] = [];
  const model = await startFakeModel(() => queue.shift() ?? { text: "Done." });
  const home = await createIsolatedHome(model.port, { contextWindow: 200_000, promptProfile: "full" });
  const { env, workspace } = home;
  const cli = (args: string[]) => runCli(args, { env, cwd: workspace, timeoutMs: 120_000 });
  const json = (text: string) => JSON.parse(text.trim().split("\n").at(-1) ?? "{}");
  const pidFiles: string[] = [];
  try {
    const shared = join(home.home, "shared");
    await mkdir(shared, { recursive: true });
    const manifestPath = join(home.home, "manifest.json");
    await writeFile(
      manifestPath,
      JSON.stringify({
        version: 1,
        name: "probe",
        setupRevision: "r1",
        execution: { network: "off", resources: { timeoutSeconds: 60 } },
        mounts: [{ name: "shared", source: shared, access: "read-write" }],
        artifacts: ["outputs"],
      }),
    );
    queue.push({ text: "Hello." });
    assert.equal((await cli(["exec", "--cwd", workspace, "--json", "Say hello"])).code, 0);
    const db = new DatabaseSync(env.ORVLET_SESSION_DB_PATH!);
    const taskId = (db.prepare("select id from session where parent_id is null").get() as { id: string }).id;
    db.close();
    const digest = (json((await cli(["sandbox", "env", "create", manifestPath, "--task", taskId, "--json"])).stdout) as { digest: string }).digest;
    const created = json((await cli(["sandbox", "env", "create", manifestPath, "--task", taskId, "--approve", digest, "--json"])).stdout);
    const lease = created.owner.lease.id as string;
    const journalPath = join(home.home, ".orvlet", "cli", "sandbox-environments", "probe", "journal.jsonl");
    const lastResult = async () => (await readFile(journalPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line)).at(-1);
    const probe = async (label: string, counter: string, pidFile: string, start: () => Promise<void>) => {
      await start();
      const pid = Number((await readFile(pidFile, "utf8")).trim());
      const afterRun = await readCount(counter);
      const result = await lastResult();
      await pause(3000);
      const later = await readCount(counter);
      t.diagnostic(`${label}: daemon ${pid} alive after run: ${alive(pid)}; counter at run end ${afterRun}, 3 s later ${later}; journal ${JSON.stringify(result)}`);
      assert.ok(afterRun >= 3, "the daemon was running during the run");
      assert.equal(alive(pid), false, "the daemon was killed before the run returned");
      assert.equal(later, afterRun, "no write to the mount after the run returned");
      assert.equal(result.kind, "result");
      assert.ok(result.stoppedProcesses >= 1);
      assert.equal(result.lingering, undefined);
      return afterRun;
    };

    // Through the CLI.
    const counter1 = join(shared, "cli-count.txt");
    const pid1 = join(shared, "cli-daemon.pid");
    pidFiles.push(pid1);
    await probe("cli run", counter1, pid1, async () => {
      const run = await cli(["sandbox", "env", "run", "probe", "--lease", lease, "--", "/bin/sh", "-c", daemonCommand(counter1, pid1)]);
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stderr, /stopped \d+ process\(es\) the command left running/u);
    });

    // Through the agent's SandboxEnv tool (Full access).
    const counter2 = join(shared, "agent-count.txt");
    const pid2 = join(shared, "agent-daemon.pid");
    pidFiles.push(pid2);
    const final2 = await probe("agent tool", counter2, pid2, async () => {
      queue.push({ toolCall: { name: "SandboxEnv", arguments: { environment: "probe", command: daemonCommand(counter2, pid2) } } }, { text: "Done." });
      const run = await cli(["exec", "--cwd", workspace, "--resume", taskId, "--mode", "yolo", "--json", "Start the job"]);
      assert.equal(run.code, 0, run.stderr);
      const toolResult = lastToolResult(model.turnRequests.at(-1)!);
      t.diagnostic(`agent tool result: ${toolResult.slice(0, 300)}`);
      assert.match(toolResult, /Stopped \d+ process\(es\) the command left running/u);
    });

    // Destroy, then nothing writes any more.
    assert.equal((await cli(["sandbox", "env", "destroy", "probe", "--lease", lease])).code, 0);
    await pause(2000);
    t.diagnostic(`after destroy: cli counter ${await readCount(counter1)}, agent counter ${await readCount(counter2)}`);
    assert.equal(await readCount(counter2), final2);
    assert.deepEqual(json((await cli(["sandbox", "env", "status", "probe", "--json"])).stdout).uncertainEffects, []);
  } finally {
    // Only the daemons this test started, by their recorded pids.
    for (const file of pidFiles) {
      const pid = Number((await readFile(file, "utf8").catch(() => "")).trim());
      if (pid > 1 && alive(pid)) process.kill(pid, "SIGKILL");
    }
    await model.close();
    await home.cleanup();
  }
});
