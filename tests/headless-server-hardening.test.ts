// Run with: pnpm exec tsx --test tests/headless-server-hardening.test.ts (needs the built CLI bundle).
// Review findings on specs/headless-server.md, ported from the reviewer's probes: the run limit under
// parallel starts (M1), safe socket paths (M3), lockouts that never lock a valid token out, malformed
// paths, the event-stream cap, grants only from the header, and handoff file selection (M2).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { selectHandoffFiles } from "../apps/orvlet-cli/packages/cli/src/serve/runner-handoff.ts";
import { claimSocketPath, listenPrivateSocket } from "../apps/orvlet-cli/packages/cli/src/serve/socket-path.ts";
import {
  api,
  cliBundleAvailable,
  createTestHome,
  ownerToken,
  rawRequest,
  runCli,
  startTestModel,
  startServe,
} from "./support/headlessServer.ts";

const exec = promisify(execFile);
const skip = !cliBundleAvailable;
const BAD_TOKEN = "orvs1.AAAAAAAAAAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

async function shortDir(): Promise<string> {
  // A short private folder for sockets (macOS socket paths are at most 103 bytes).
  const dir = await realpath(await mkdtemp(join(tmpdir(), "osv-")));
  await chmod(dir, 0o700);
  return dir;
}

test("parallel starts never exceed --max-runs (M1)", { skip, timeout: 120_000 }, async (t) => {
  const model = await startTestModel(t, Array.from({ length: 6 }, () => ({ stall: true as const })));
  const home = await createTestHome(model.port, "orvlet-m1-");
  t.after(() => home.cleanup());
  const serve = await startServe(["--max-runs", "1", "--no-socket"], home.env, home.workspace);
  try {
    const token = await ownerToken(home.home);
    const results = await Promise.all(Array.from({ length: 6 }, () => api(serve, token, "POST", "/v1/agents/default/run", { prompt: "x" })));
    assert.deepEqual(results.map((result) => result.status).sort(), [201, 429, 429, 429, 429, 429]);
    const runs = (await api(serve, token, "GET", "/v1/runs")).body.runs as Array<{ status: string }>;
    assert.equal(runs.filter((run) => run.status !== "closed" && run.status !== "failed").length, 1);
  } finally {
    await serve.stop();
  }
});

test("a socket path is claimed only when it is free or a stale socket of this user (M3)", async () => {
  const dir = await shortDir();
  try {
    const file = join(dir, "victim.txt");
    await writeFile(file, "precious");
    await assert.rejects(claimSocketPath(file), /not a socket/u);
    assert.equal(await readFile(file, "utf8"), "precious", "an existing file is left untouched");

    const live = join(dir, "live.sock");
    const server = createServer();
    await new Promise<void>((done) => server.listen(live, done));
    await assert.rejects(claimSocketPath(live), /Another server is listening/u);
    await new Promise((done) => server.close(done));

    // A stale socket file of this user (its server is gone) is replaced.
    const stale = join(dir, "stale.sock");
    const gone = createServer();
    await new Promise<void>((done) => gone.listen(stale, done));
    await new Promise<void>((done) => {
      // Closing removes the path; recreate a leftover socket file the way a killed server leaves it.
      gone.close(() => done());
    });
    await exec(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(stale)}, () => process.exit(0))`]);
    assert.ok((await lstat(stale)).isSocket(), "a leftover socket file exists");
    await claimSocketPath(stale);
    await assert.rejects(lstat(stale), "the stale socket was removed");

    const open = join(dir, "open");
    await mkdir(open);
    await chmod(open, 0o777);
    await assert.rejects(claimSocketPath(join(open, "s.sock")), /Other users can write/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("two servers binding the same socket at once: one wins, the other fails and closes (no silent replace)", async () => {
  const dir = await shortDir();
  try {
    const path = join(dir, "race.sock");
    const first = createServer((socket) => socket.end("first\n"));
    const second = createServer((socket) => socket.end("second\n"));
    const results = await Promise.allSettled([listenPrivateSocket(first, path), listenPrivateSocket(second, path)]);
    assert.deepEqual(results.map((result) => result.status).sort(), ["fulfilled", "rejected"]);
    const loser = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
    assert.match(String(loser.reason), /claimed .* at the same time/u);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const answer = await new Promise<string>((resolve) => {
      const client = connect(path);
      let text = "";
      client.on("data", (chunk) => (text += chunk.toString()));
      client.on("end", () => resolve(text));
    });
    const winner = results[0]!.status === "fulfilled" ? "first" : "second";
    assert.equal(answer.trim(), winner, "the live socket belongs to the winner");
    assert.equal((results[0]!.status === "fulfilled" ? second : first).listening, false, "the loser closed its listener");
    await new Promise((done) => (winner === "first" ? first : second).close(done));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("serve refuses a --socket that is a file and creates its socket as 0600",{ skip, timeout: 120_000 }, async (t) => {
  const model = await startTestModel(t, []);
  const home = await createTestHome(model.port, "orvlet-m3-");
  t.after(() => home.cleanup());
  const dir = await shortDir();
  try {
    const victim = join(dir, "victim.txt");
    await writeFile(victim, "precious");
    const refused = await runCli(["serve", "--port", "0", "--socket", victim], { env: home.env, cwd: home.workspace, timeoutMs: 30_000 });
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /not a socket/u);
    assert.equal(await readFile(victim, "utf8"), "precious");

    const socket = join(dir, "s.sock");
    const serve = await startServe(["--socket", socket], home.env, home.workspace);
    try {
      assert.equal((await stat(socket)).mode & 0o777, 0o600);
      const second = await runCli(["serve", "--port", "0", "--socket", socket], { env: home.env, cwd: home.workspace, timeoutMs: 30_000 });
      assert.notEqual(second.code, 0);
      assert.match(second.stderr, /Another server is listening/u);
    } finally {
      await serve.stop();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("lockouts never lock out a valid token; malformed paths, header-only grants and the stream cap", { skip, timeout: 180_000 }, async (t) => {
  const model = await startTestModel(t, []);
  const home = await createTestHome(model.port, "orvlet-low-");
  t.after(() => home.cleanup());
  const dir = await shortDir();
  const socket = join(dir, "s.sock");
  const serve = await startServe(["--socket", socket], home.env, home.workspace);
  try {
    const owner = await ownerToken(home.home);
    for (let attempt = 0; attempt < 12; attempt += 1) await api(serve, BAD_TOKEN, "GET", "/v1/runs");
    assert.equal((await api(serve, BAD_TOKEN, "GET", "/v1/runs")).status, 429, "further failures are throttled");
    assert.equal((await api(serve, owner, "GET", "/v1/runs")).status, 200, "the owner is never locked out");

    const rpc = (lines: unknown[]) =>
      new Promise<Array<Record<string, any>>>((resolve) => {
        const client = connect(socket);
        let buffer = "";
        client.setEncoding("utf8");
        client.on("data", (chunk: string) => (buffer += chunk));
        client.on("connect", () => client.write(lines.map((line) => `${JSON.stringify(line)}\n`).join("")));
        setTimeout(() => {
          client.destroy();
          resolve(buffer.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)));
        }, 800);
      });
    const bad = Array.from({ length: 11 }, (_, id) => ({ jsonrpc: "2.0", id, method: "auth", params: { token: BAD_TOKEN } }));
    const replies = await rpc([...bad, { jsonrpc: "2.0", id: 99, method: "auth", params: { token: owner } }]);
    assert.equal(replies.find((reply) => reply.id === 99)?.result?.role, "admin", "a valid token authenticates after failures");
    const reconnect = await rpc([{ jsonrpc: "2.0", id: 1, method: "auth", params: { token: BAD_TOKEN } }]);
    assert.equal(reconnect[0]?.error?.code, -32029, "reconnecting does not reset the socket lockout");

    const malformed = await api(serve, owner, "POST", "/v1/agents/%E0%A4%A/run", { prompt: "hi" });
    assert.equal(malformed.status, 400);
    assert.equal(malformed.body.error.message, "The path is not valid.");

    model.script.push({ text: ["Hi."] });
    const started = await api(serve, owner, "POST", "/v1/agents/default/run", { prompt: "hi" });
    const runId = started.body.run.id as string;
    const inBody = await api(serve, owner, "POST", `/v1/runs/${runId}/messages`, { text: "x", grant: started.body.grant });
    assert.equal(inBody.status, 403, "a grant in the body is not accepted over HTTP");

    const controllers: AbortController[] = [];
    try {
      const opened = await Promise.all(
        Array.from({ length: 64 }, async () => {
          const controller = new AbortController();
          controllers.push(controller);
          return (await fetch(`${serve.url}/v1/runs/${runId}/events`, { headers: { authorization: `Bearer ${owner}`, accept: "text/event-stream" }, signal: controller.signal })).status;
        }),
      );
      assert.ok(opened.every((status) => status === 200));
      const extra = await rawRequest(`${serve.url}/v1/runs/${runId}/events`, { headers: { authorization: `Bearer ${owner}`, accept: "text/event-stream" } });
      assert.equal(extra.status, 429, "the 65th stream is refused");
    } finally {
      for (const controller of controllers) controller.abort();
    }
  } finally {
    await serve.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a handoff copies file entries only: no nested repository and no secret files unless asked (M2)", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-m2-")));
  try {
    await exec("git", ["init", "-q", "-b", "main"], { cwd: dir });
    await writeFile(join(dir, "app.ts"), "x\n");
    await writeFile(join(dir, ".env"), "API_KEY=secret\n");
    await mkdir(join(dir, "nested"));
    await exec("git", ["init", "-q", "-b", "main"], { cwd: join(dir, "nested") });
    await writeFile(join(dir, "nested", "inner.txt"), "inner\n");
    await writeFile(join(dir, "nested", ".git", "config"), "[credential]\n\thelper = store\n", { flag: "a" });
    const { stdout } = await exec("git", ["-C", dir, "ls-files", "-co", "--exclude-standard", "-z"]);
    const listed = stdout.split("\0").filter(Boolean);
    assert.ok(listed.includes("nested/"), "Git lists the nested repository as one folder entry");
    const selection = await selectHandoffFiles(dir, listed, false);
    assert.deepEqual(selection.files, ["app.ts"]);
    assert.deepEqual(selection.skippedSecrets, [".env"]);
    assert.deepEqual(selection.skippedFolders, ["nested/"]);
    assert.deepEqual((await selectHandoffFiles(dir, listed, true)).files.sort(), [".env", "app.ts"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
