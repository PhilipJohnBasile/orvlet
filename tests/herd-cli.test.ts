// `orvlet herd` (specs/herd.md, "CLI") against the real Herd socket server with a scripted pane
// backend: socket discovery in the data folder, the pane variables, reports and waiting.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { runHerdCommand } from "../apps/orvlet-cli/packages/cli/src/herd-command.ts";
import { startHerdSocketServer } from "../packages/services/src/herd/adapters/herdSocketServer.ts";
import { scriptedBackend } from "./fixtures/herd-scripted-backend.ts";

async function herd(argv: string[], env: NodeJS.ProcessEnv) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (chunk) => (out += chunk));
  stderr.on("data", (chunk) => (err += chunk));
  const code = await runHerdCommand({ argv, stdout, stderr, env, home: "/nonexistent" });
  return { code, out, err };
}

test("orvlet herd finds the window's socket and lists, reads, prompts, reports and waits", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-herd-cli-"));
  const env = { ORVLET_DATA_BASE_DIR: base };
  t.after(() => rm(base, { recursive: true, force: true }));

  const off = await herd(["list"], env);
  assert.equal(off.code, 1);
  assert.match(off.err, /Terminal agent socket for scripts/u);

  const { backend, sent, reports, setStatus } = scriptedBackend();
  const server = await startHerdSocketServer({ folder: join(base, ".orvlet", "herd"), backend });
  t.after(() => server.close());

  const list = await herd(["list"], env);
  assert.equal(list.code, 0, list.err);
  assert.equal(list.out, "w1:p3\tworking\tclaude\t/work/api\nw1:p4\tunknown\t-\t/work/api\n");
  assert.equal((await herd(["pane", "read", "w1:p3", "--lines", "20"], env)).out, "output of 3 (20)\n");
  assert.equal((await herd(["agent", "prompt", "w1:p3", "run", "the", "tests"], env)).code, 0);
  assert.deepEqual(sent, [["3", "run the tests\n"]]);

  // Inside an Orvlet terminal the pane comes from the environment.
  const inPane = { ORVLET_HERD_SOCKET: server.socketPath, ORVLET_HERD_PANE_ID: "w1:p4", HOME: "/nonexistent" };
  assert.equal((await herd(["pane", "report", "--state", "blocked", "--agent", "bot", "--message", "needs input"], inPane)).code, 0);
  assert.deepEqual(reports.map(([id, report]) => [id, report.state, report.agent]), [["4", "blocked", "bot"]]);
  const refused = await herd(["pane", "report", "--state", "done"], inPane);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /invalid_params/u);

  const waiting = herd(["agent", "wait", "w1:p3", "--until", "done", "--timeout", "5"], env);
  setTimeout(() => setStatus("3", "done"), 100);
  assert.deepEqual(await waiting, { code: 0, out: "done\n", err: "" });

  const unknownPane = await herd(["pane", "read", "w7:p70"], env);
  assert.equal(unknownPane.code, 1);
  assert.match(unknownPane.err, /not_found/u);
});

test("orvlet herd hibernates a pane, lists it and wakes it again (row 2389)", async (t) => {
  // A Unix socket path is capped at 104 bytes; the system temporary directory is too long for it.
  const root = process.platform === "darwin" ? "/private/tmp" : tmpdir();
  const base = await mkdtemp(join(root, "orvlet-herd-hiber-"));
  const env = { ORVLET_DATA_BASE_DIR: base };
  t.after(() => rm(base, { recursive: true, force: true }));

  const { backend } = scriptedBackend();
  const server = await startHerdSocketServer({ folder: join(base, ".orvlet", "herd"), backend });
  t.after(() => server.close());

  const none = await herd(["pane", "hibernated"], env);
  assert.equal(none.code, 0, none.err);
  assert.equal(none.out, "No hibernated agents.\n");

  const refused = await herd(["pane", "hibernate", "w1:p4"], env);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /Only Claude Code and Codex/u);

  const result = await herd(["pane", "hibernate", "w1:p3"], env);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /Claude Code hibernated \(hibernated-3\)/u);
  const list = await herd(["pane", "hibernated"], env);
  assert.equal(list.code, 0, list.err);
  assert.match(list.out, /^hibernated-3\tclaude-code\t11111111-2222-3333-4444-555555555555\t\/work\/api$/mu);
  assert.equal((await herd(["list"], env)).out, "w1:p4\tunknown\t-\t/work/api\n");

  const woke = await herd(["pane", "wake", "hibernated-3"], env);
  assert.equal(woke.code, 0, woke.err);
  assert.match(woke.out, /^w1:p10[0-9]\twoken\t\/work\/api$/mu);
  assert.equal((await herd(["pane", "hibernated"], env)).out, "No hibernated agents.\n");
  const twice = await herd(["pane", "wake", "hibernated-3"], env);
  assert.equal(twice.code, 1);
  assert.match(twice.err, /already woken/u);
  const panes = (await herd(["list"], env)).out;
  assert.match(panes, /^w1:p10[0-9]\tworking\tclaude\t\/work\/api$/mu);
});
