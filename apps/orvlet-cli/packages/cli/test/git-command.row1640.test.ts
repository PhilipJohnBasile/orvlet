// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/git-command.row1640.test.ts
// `orvlet git` (specs/git-cli-open.md, ledger row 1640): argument parsing, read-only ref and path
// resolution in a real temporary repository, invalid input exiting 1 without contacting the app,
// and one validated `git.open` request to a fake Orvlet bridge on a real Unix socket.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { after, before, test } from "node:test";
import { mcpBridgeParamsSchemas } from "../../../../../packages/shared/src/mcp-bridge.ts";
import { parseGitCommandArgs, runGitCommand } from "../src/git-command.ts";

const exec = promisify(execFile);
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

let dir: string;
let repo: string;
let first: string;
let second: string;
let token: string;
let bridgeFile: string;
let bridge: NetServer;
let answer: (method: string, params: unknown) => { ok: true; result: unknown } | { ok: false; code: string; message: string } = () => ({
  ok: true,
  result: { opened: true },
});
const requests: Array<{ method: string; params: unknown; client: unknown }> = [];

async function git(cwd: string, ...args: string[]) {
  return (await exec("git", args, { cwd })).stdout.trim();
}

before(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-git-cli-")));
  repo = join(dir, "repo");
  await mkdir(join(repo, "src"), { recursive: true });
  await git(dir, "init", "-q", "-b", "main", repo);
  await git(repo, "config", "user.name", "Fixture");
  await git(repo, "config", "user.email", "fixture@example.invalid");
  await git(repo, "config", "commit.gpgsign", "false");
  await writeFile(join(repo, "src", "app.ts"), "export const a = 1;\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-qm", "First");
  first = await git(repo, "rev-parse", "HEAD");
  await writeFile(join(repo, "src", "app.ts"), "export const a = 2;\n");
  await writeFile(join(repo, "untracked.txt"), "not tracked\n");
  await git(repo, "add", "src/app.ts");
  await git(repo, "commit", "-qm", "Second");
  second = await git(repo, "rev-parse", "HEAD");

  token = randomBytes(32).toString("base64url");
  const socketPath = join(dir, "bridge.sock");
  bridgeFile = join(dir, "bridge.json");
  bridge = createServer((socket: Socket) => {
    let buffer = "";
    let client: unknown;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (line.type === "hello") {
          assert.equal(line.token, token);
          client = line.client;
          socket.write(`${JSON.stringify({ type: "welcome", version: 1, host: { name: "Orvlet", version: "test" } })}\n`);
          continue;
        }
        requests.push({ method: line.method, params: line.params, client });
        const reply = answer(line.method, line.params);
        socket.write(
          `${JSON.stringify(
            reply.ok
              ? { type: "response", id: line.id, ok: true, result: reply.result }
              : { type: "response", id: line.id, ok: false, error: { code: reply.code, message: reply.message } },
          )}\n`,
        );
      }
    });
  });
  await new Promise<void>((resolve) => bridge.listen(socketPath, resolve));
  await writeFile(bridgeFile, JSON.stringify({ version: 1, socketPath, token, pid: process.pid }), { mode: 0o600 });
});

after(async () => {
  await new Promise<void>((resolve) => bridge.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

async function run(argv: string[], cwd = repo, file = bridgeFile) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
  stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
  const code = await runGitCommand({ argv: ["--bridge-file", file, ...argv], stdout, stderr, env: {}, version: "test", cwd: () => cwd });
  return { code, out, err };
}

test("parsing: views, arity and options", () => {
  assert.deepEqual(parseGitCommandArgs([]), { view: "history", args: [] });
  assert.deepEqual(parseGitCommandArgs(["show", "HEAD"]), { view: "commit", args: ["HEAD"] });
  assert.deepEqual(parseGitCommandArgs(["diff", "a", "b"]), { view: "compare", args: ["a", "b"] });
  assert.deepEqual(parseGitCommandArgs(["blame", "--", "-odd"]), { view: "blame", args: ["-odd"] });
  assert.ok("error" in parseGitCommandArgs(["diff", "a"]));
  assert.ok("error" in parseGitCommandArgs(["push"]));
  assert.ok("error" in parseGitCommandArgs(["--force"]));
  assert.ok("help" in parseGitCommandArgs(["--help"]));
});

test("each view sends one validated git.open with resolved full ids and a repository path", async () => {
  requests.length = 0;
  const history = await run(["history"]);
  assert.equal(history.code, 0, history.err);
  const show = await run(["show", "HEAD~1"]);
  assert.equal(show.code, 0, show.err);
  const diff = await run(["diff", "HEAD~1", "main"]);
  assert.equal(diff.code, 0, diff.err);
  const blame = await run(["blame", "app.ts"], join(repo, "src"));
  assert.equal(blame.code, 0, blame.err);
  const conflicts = await run(["conflicts"]);
  assert.equal(conflicts.code, 0, conflicts.err);
  assert.deepEqual(
    requests.map((request) => request.params),
    [
      { workspace: repo, cwd: repo, view: "history" },
      { workspace: repo, cwd: repo, view: "commit", commit: first },
      { workspace: repo, cwd: repo, view: "compare", from: first, to: second },
      { workspace: repo, cwd: join(repo, "src"), view: "blame", path: "src/app.ts" },
      { workspace: repo, cwd: repo, view: "conflicts" },
    ],
  );
  assert.ok(requests.every((request) => request.method === "git.open"));
  assert.deepEqual(requests[0]!.client, { name: "orvlet git", version: "test" });
  for (const request of requests) assert.equal(mcpBridgeParamsSchemas["git.open"].safeParse(request.params).success, true);
  assert.match(show.out, /Opened the commit of /u);
});

test("invalid refs, paths and folders exit 1 without contacting the app", async () => {
  requests.length = 0;
  const badRef = await run(["show", "no-such-ref"]);
  assert.equal(badRef.code, 1);
  assert.match(badRef.err, /Unknown revision: no-such-ref\. Nothing was opened\./u);
  const option = await run(["diff", "--", "--output=/tmp/x", "HEAD"]);
  assert.equal(option.code, 1);
  assert.match(option.err, /Unknown revision: --output/u);
  const untracked = await run(["blame", "untracked.txt"]);
  assert.equal(untracked.code, 1);
  assert.match(untracked.err, /not tracked by Git/u);
  const outside = await run(["blame", join(dir, "bridge.json")]);
  assert.equal(outside.code, 1);
  assert.match(outside.err, /not inside this repository/u);
  const notRepo = await run(["history"], dir);
  assert.equal(notRepo.code, 1);
  assert.match(notRepo.err, /not inside a Git repository/u);
  assert.equal(requests.length, 0, "the bridge was never called");
});

test("the app's refusal and a missing bridge are reported", async () => {
  answer = () => ({ ok: false, code: "not_found", message: "Open this repository in Orvlet first." });
  const refused = await run(["history"]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /Open this repository in Orvlet first\./u);
  answer = () => ({ ok: true, result: { opened: true } });
  const missing = await run(["history"], repo, join(dir, "missing.json"));
  assert.equal(missing.code, 1);
  assert.ok(missing.err.length > 0);
});
