import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { AcpSessionClient } from "../apps/orvlet-cli/packages/cli/src/serve/acp-session.ts";
import { runRunnerCommand } from "../apps/orvlet-cli/packages/cli/src/serve/runner-command.ts";
import { findRunnerSession, recordRunnerSession, runnerWorkspaceIdentity } from "../apps/orvlet-cli/packages/cli/src/serve/runner-handoff.ts";
import { runnerSchema, runnerSessionsFilePath, runnersFilePath, type RunnerConfig, type RunnerSessionRecord } from "../apps/orvlet-cli/packages/cli/src/serve/config-files.ts";
import { writeJsonFileAtomic } from "../apps/orvlet-cli/packages/cli/src/serve/file-io.ts";

const hostA = runnerSchema.parse({ host: "host-a.example", user: "developer" });
const hostB = runnerSchema.parse({ host: "host-b.example", user: "developer" });
const cwd = "/work/project";
function record(runner: RunnerConfig, remoteCwd = cwd): RunnerSessionRecord {
  return { runner: "build", remoteSessionId: "colliding-id", remoteCwd, workspaceIdentity: runnerWorkspaceIdentity(runner, remoteCwd), createdAt: "2026-10-03T00:00:00Z" };
}
async function setup(t: { after(callback: () => Promise<void>): void }) {
  const home = await mkdtemp(join(tmpdir(), "runner-session-identity-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return { HOME: home };
}
function output() {
  let text = "";
  return { stream: new Writable({ write(chunk, _encoding, callback) { text += String(chunk); callback(); } }), read: () => text };
}

test("handoff retains equal session IDs and paths on distinct SSH hosts, users and ports", async (t) => {
  const env = await setup(t);
  const targets = [hostA, hostB, { ...hostA, user: "other" }, { ...hostA, port: 2222 }];
  for (const target of targets) await recordRunnerSession(env, record(target));
  const stored = JSON.parse(await readFile(runnerSessionsFilePath(env), "utf8"));
  assert.equal(stored.sessions.length, 4);
  assert.deepEqual(new Set(stored.sessions.map((entry: RunnerSessionRecord) => entry.workspaceIdentity)), new Set(targets.map((target) => runnerWorkspaceIdentity(target, cwd))));
  const newer = { ...record(hostA), createdAt: "2026-10-03T01:00:00Z" };
  await recordRunnerSession(env, newer);
  const updated = JSON.parse(await readFile(runnerSessionsFilePath(env), "utf8"));
  assert.equal(updated.sessions.length, 4);
  assert.deepEqual(updated.sessions.at(-1), newer);
});

test("legacy lookup refuses records from multiple workspace identities", async (t) => {
  const env = await setup(t);
  await writeJsonFileAtomic(runnerSessionsFilePath(env), { version: 1, sessions: [record(hostA), record(hostB)] });
  const before = await readFile(runnerSessionsFilePath(env));
  await assert.rejects(findRunnerSession(env, "build", "colliding-id"), /ambiguous/u);
  assert.deepEqual(await readFile(runnerSessionsFilePath(env)), before);
});

for (const selected of [hostA, hostB]) {
  test(`ordinary attach resolves ${selected.host} after a same-name authority change`, async (t) => {
    const env = await setup(t);
    await writeJsonFileAtomic(runnersFilePath(env), { version: 1, runners: { build: selected } });
    await writeJsonFileAtomic(runnerSessionsFilePath(env), { version: 1, sessions: [record(hostA), record(hostB)] });
    let opened = 0;
    let closed = 0;
    let prompted = "";
    t.mock.method(AcpSessionClient, "open", async (command: Parameters<typeof AcpSessionClient.open>[0], options: Parameters<typeof AcpSessionClient.open>[1]) => {
      opened += 1;
      assert.ok(command.args.includes(`${selected.user}@${selected.host}`));
      assert.equal(options.cwd, cwd);
      assert.equal(options.loadSessionId, "colliding-id");
      return { prompt: async (text: string) => { prompted = text; return "end_turn"; }, close: async () => { closed += 1; } } as unknown as AcpSessionClient;
    });
    const stdout = output();
    const stderr = output();
    const code = await runRunnerCommand({ argv: ["attach", "build", "colliding-id", "--prompt", "continue"], stdin: new PassThrough(), stdout: stdout.stream, stderr: stderr.stream, env, cwd: () => "/local/project", version: "test" });
    assert.equal(code, 0, stderr.read());
    assert.equal(opened, 1);
    assert.equal(closed, 1);
    assert.equal(prompted, "continue");
  });
}

for (const kind of ["foreign", "ambiguous"] as const) {
  test(`ordinary attach refuses ${kind} records before starting ACP`, async (t) => {
    const env = await setup(t);
    await writeJsonFileAtomic(runnersFilePath(env), { version: 1, runners: { build: hostB } });
    await writeJsonFileAtomic(runnerSessionsFilePath(env), { version: 1, sessions: kind === "foreign" ? [record(hostA)] : [record(hostB), record(hostB, "/work/other")] });
    const before = await readFile(runnerSessionsFilePath(env));
    let opened = 0;
    t.mock.method(AcpSessionClient, "open", async () => { opened += 1; throw new Error("ACP must not start"); });
    const stderr = output();
    const code = await runRunnerCommand({ argv: ["attach", "build", "colliding-id"], stdin: new PassThrough(), stdout: output().stream, stderr: stderr.stream, env, cwd: () => "/local/project", version: "test" });
    assert.equal(code, 1);
    assert.equal(opened, 0);
    assert.match(stderr.read(), kind === "foreign" ? /another.*host/u : /ambiguous/u);
    assert.deepEqual(await readFile(runnerSessionsFilePath(env)), before);
  });
}

test("ordinary attach preserves canonical host and rotated credential identity", async (t) => {
  const env = await setup(t);
  const canonical = { ...hostA, host: "HOST-A.EXAMPLE", identityFile: "/keys/new" };
  await writeJsonFileAtomic(runnersFilePath(env), { version: 1, runners: { build: canonical } });
  await recordRunnerSession(env, record(hostA));
  let opened = 0;
  t.mock.method(AcpSessionClient, "open", async () => { opened += 1; return { close: async () => undefined } as unknown as AcpSessionClient; });
  const code = await runRunnerCommand({ argv: ["attach", "build", "colliding-id"], stdin: new PassThrough(), stdout: output().stream, stderr: output().stream, env, cwd: () => "/local/project", version: "test" });
  assert.equal(code, 0);
  assert.equal(opened, 1);
});

test("ordinary attach uses the trimmed persisted workspace identity without changing its record", async (t) => {
  const env = await setup(t);
  await writeJsonFileAtomic(runnersFilePath(env), { version: 1, runners: { build: hostA } });
  const prior = { ...record(hostA), workspaceIdentity: `  ${runnerWorkspaceIdentity(hostA, cwd)}  ` };
  await writeJsonFileAtomic(runnerSessionsFilePath(env), { version: 1, sessions: [prior] });
  const before = await readFile(runnerSessionsFilePath(env));
  let opened = 0;
  t.mock.method(AcpSessionClient, "open", async () => { opened += 1; return { close: async () => undefined } as unknown as AcpSessionClient; });
  const code = await runRunnerCommand({ argv: ["attach", "build", "colliding-id"], stdin: new PassThrough(), stdout: output().stream, stderr: output().stream, env, cwd: () => "/local/project", version: "test" });
  assert.equal(code, 0);
  assert.equal(opened, 1);
  assert.deepEqual(await readFile(runnerSessionsFilePath(env)), before);
});
