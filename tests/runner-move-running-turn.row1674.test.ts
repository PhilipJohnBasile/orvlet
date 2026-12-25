// Run with: pnpm exec tsx --test tests/runner-move-running-turn.row1674.test.ts (needs the CLI bundle).
// `orvlet runner move` does not move a task whose turn is running in another process
// (specs/task-host-move.md, "Safe point"; ledger row 1674). A real `orvlet acp` process loads the task
// and runs a slow scripted turn; while it runs the move refuses before anything leaves this Mac. Once
// that process has closed the task, the same move passes the safe point and reaches the upload, which
// fails here because the runner is a closed loopback port (no SSH server is involved).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import test, { after, before } from "node:test";
import { AcpSessionClient } from "../apps/orvlet-cli/packages/cli/src/serve/acp-session.ts";
import { CLI_BUNDLE, cliBundleAvailable, createTestHome, runCli, startFakeModel, type FakeModel, type TestHome } from "./support/headlessServer.ts";

const exec = promisify(execFile);
const GIT_ENV = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
let model: FakeModel;
let home: TestHome;

/** A loopback port nobody listens on. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

before(async () => {
  if (!cliBundleAvailable) return;
  model = await startFakeModel([]);
  home = await createTestHome(model.port, "orvlet-move-turn-");
  await writeFile(join(home.home, "id_none"), "not a key\n", { mode: 0o600 });
  await writeFile(join(home.home, "known_hosts"), "");
  const added = await runCli(
    ["runner", "add", "closed", "--host", "127.0.0.1", "--port", String(await closedPort()), "--user", "nobody", "--identity-file", join(home.home, "id_none"), "--known-hosts-file", join(home.home, "known_hosts"), "--workspace-root", "~/runs"],
    { env: home.env, cwd: home.workspace },
  );
  assert.equal(added.code, 0, added.stderr);
});

after(async () => {
  await model?.close();
  await home?.cleanup();
});

test("a task whose turn runs in another process is not moved; after that process closes it, the move proceeds", { skip: !cliBundleAvailable, timeout: 240_000 }, async () => {
  const repo = home.workspace;
  const git = (...args: string[]) => exec("git", args, { cwd: repo, env: { ...process.env, ...GIT_ENV } });
  await git("init", "-q", "-b", "main");
  await writeFile(join(repo, "a.txt"), "a\n");
  await git("add", ".");
  await git("commit", "-q", "-m", "first");

  model.script.push({ text: ["Noted."] });
  const first = await runCli(["agent", "run", "--prompt", "Remember KIWI", "--json"], { env: home.env, cwd: repo });
  assert.equal(first.code, 0, first.stderr);
  const sessionId = (first.stdout.trim().split("\n").map((line) => JSON.parse(line)).find((line) => line.type === "session") as { sessionId: string }).sessionId;

  // Another process: `orvlet acp` loads the task and runs a turn that streams slowly.
  model.script.push({ text: Array.from({ length: 40 }, (_, index) => `chunk ${index} `), delayMs: 250 });
  const requestsBefore = model.turnRequests.length;
  const other = await AcpSessionClient.open(
    { file: process.execPath, args: [CLI_BUNDLE, "acp"], env: home.env, cwd: repo },
    { cwd: repo, loadSessionId: sessionId, clientName: "row1674 other process", version: "test" },
    { update: () => undefined, permission: async () => ({ outcome: "cancelled" }) as never },
  );
  let otherPid: number | undefined;
  try {
    otherPid = other.pid;
    const turn = other.prompt("Keep going slowly");
    const started = Date.now();
    while (model.turnRequests.length === requestsBefore) {
      assert.ok(Date.now() - started < 60_000, "the other process's turn reached the model");
      await new Promise((done) => setTimeout(done, 50));
    }
    const refused = await runCli(["runner", "move", "closed", "--session", sessionId, "--cwd", repo], { env: home.env, cwd: repo });
    assert.equal(refused.code, 1, `${refused.stdout}\n${refused.stderr}`);
    assert.match(refused.stderr, new RegExp(`Task ${sessionId} is open in another Orvlet process \\(pid ${otherPid}\\), which may be running a turn`, "u"));
    assert.doesNotMatch(refused.stderr, /Reading session|Taking a snapshot/u, "nothing was read or sent");
    assert.equal((await git("for-each-ref", "refs/orvlet")).stdout.trim(), "", "no move ref was made");
    assert.equal(await turn, "end_turn");
  } finally {
    await other.close();
  }

  // The other process closed the task: the move passes the safe point and stops at the closed runner.
  const proceeded = await runCli(["runner", "move", "closed", "--session", sessionId, "--cwd", repo], { env: home.env, cwd: repo });
  assert.equal(proceeded.code, 1, `${proceeded.stdout}\n${proceeded.stderr}`);
  assert.match(proceeded.stderr, /Taking a snapshot of the branch/u);
  assert.match(proceeded.stderr, /The Git state could not be sent to the runner/u);
  assert.doesNotMatch(proceeded.stderr, /open in another Orvlet process/u);
});
