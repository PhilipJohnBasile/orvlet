// Run with: pnpm exec tsx --test tests/orvlet-engine-mlx-ring-row1187.test.ts
// specs/orvlet-engine-distributed-thunderbolt-v153-row-1187.md, "Ring groups in Settings": the shared
// group rules and schemas, and Main's MlxRingSupervisor with real child processes (a small Node
// stand-in for `orvlet-engine mlx-ring-serve` that prints the Engine's status lines and, as rank 0,
// serves a bearer-checked loopback chat endpoint). Covered: nothing starts on initialize, the group
// file and pairing secret checks (mode 0600, never shown), group creation, the rank choice, Start
// with every loopback rank, join/loaded/ready/serving states, failure codes (peer_lost,
// peer_authentication_failed), Stop reporting `stopped`, the API token only on stdin and never in
// state or logs, and the test request through rank 0's endpoint. The real Engine runs are in
// docs/parity-workstreams/receipts/1187-closeout-20261020/.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  mlxRingCommandSchema,
  mlxRingGroupProblem,
  mlxRingStateSchema,
  parseMlxRingEndpointLines,
  type MlxRingState,
} from "../packages/shared/src/orvlet-engine-mlx-ring.ts";
import { MlxRingSupervisor } from "../packages/desktop/src/main/mlxRing/mlxRingSupervisor.row1187.ts";

const SECRET = "5a".repeat(32);

const FAKE_ENGINE = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const http = require("node:http");
const args = process.argv.slice(2);
const value = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const rank = Number(value("--rank"));
const mode = process.env.FAKE_MODE || "ok";
const out = (fields) => process.stdout.write(JSON.stringify(fields) + "\n");
fs.writeFileSync(process.env.FAKE_RECORD + "." + rank, JSON.stringify({ args, env: Object.keys(process.env) }));
process.on("SIGTERM", () => { out({ ok: false, code: "cancelled", message: "The ring group was stopped on this rank." }); process.exit(143); });
const run = (token) => {
  if (mode === "authfail") { out({ ok: false, code: "peer_authentication_failed", message: "The ring peer did not prove the pairing key." }); process.exit(77); }
  out({ event: "joined", rank, size: 2, backend: "ring" });
  out({ event: "loaded", rank, firstLayer: rank * 14, endLayerExclusive: rank * 14 + 14, loadedWeightBytes: 1 });
  out({ event: "warmup", rank, milliseconds: [1, 0, 1, 1] });
  if (rank !== 0) {
    out({ event: "ready", rank, size: 2 });
    if (mode === "peerlost") setTimeout(() => { out({ ok: false, code: "peer_lost", message: "A ring neighbour closed its tunnel; the group cannot serve." }); process.exit(1); }, 400);
    setInterval(() => {}, 1000);
    return;
  }
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      if (request.headers.authorization !== "Bearer " + token) { response.writeHead(401); response.end(JSON.stringify({ error: { message: "no", code: "unauthorized" } })); return; }
      const parsed = JSON.parse(body);
      out({ event: "turn", rank: 0, turn: 1 });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message: { content: "Red, blue and yellow (" + parsed.model + ")" }, finish_reason: "stop" }],
        usage: { completion_tokens: 9, distributed: { backend: "ring", size: 2, turn: 1, sampling: parsed.temperature === 0 ? "greedy" : "temperature", decode_tokens_per_second: 12.5,
          ranks: [{ rank: 0, first_layer: 0, end_layer_exclusive: 14, steps_served: 9 }, { rank: 1, first_layer: 14, end_layer_exclusive: 28, steps_served: 9 }] } } }));
    });
  });
  server.listen(0, "127.0.0.1", () => out({ event: "ready", rank: 0, size: 2, port: server.address().port, model: "ring:one-mac/qwen" }));
};
if (rank === 0) {
  let input = "";
  process.stdin.on("data", (chunk) => { input += chunk; });
  process.stdin.on("end", () => { fs.writeFileSync(process.env.FAKE_RECORD + ".token", input.trim()); run(input.trim()); });
} else run(undefined);
`;

interface Setup {
  dir: string;
  supervisor: MlxRingSupervisor;
  states: MlxRingState[];
  logs: string[];
  record: string;
  groupPath: string;
  secretPath: string;
  modelDir: string;
}

async function setup(t: TestContext, mode = "ok", executable = true): Promise<Setup> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-mlx-ring-"));
  const engine = join(dir, "fake-engine.cjs");
  await writeFile(engine, FAKE_ENGINE, "utf8");
  await chmod(engine, 0o755);
  const groupPath = join(dir, "group.json");
  await writeFile(groupPath, JSON.stringify({ groupID: "one-mac", allowLoopback: true, ranks: [{ host: "127.0.0.1", port: 47201 }, { host: "127.0.0.1", port: 47202 }] }));
  const secretPath = join(dir, "pairing.hex");
  await writeFile(secretPath, `${SECRET}\n`, { mode: 0o600 });
  const modelDir = join(dir, "mlx-community--Qwen3-0.6B-bf16");
  await mkdir(modelDir);
  await writeFile(join(modelDir, "config.json"), JSON.stringify({ model_type: "qwen3" }));
  await writeFile(join(modelDir, "model.safetensors"), "");
  const record = join(dir, "record");
  const states: MlxRingState[] = [];
  const logs: string[] = [];
  const supervisor = new MlxRingSupervisor({
    executablePath: executable ? engine : null,
    settingsFilePath: join(dir, "settings", "mlx-ring.json"),
    groupsDirectory: join(dir, "user-data", "mlx-ring"),
    logger: { info: (...args) => logs.push(args.map(String).join(" ")), warn: (...args) => logs.push(args.map(String).join(" ")) },
    onStateChanged: (state) => states.push(state),
    stopGraceMs: 1_000,
    env: { PATH: process.env.PATH, FAKE_MODE: mode, FAKE_RECORD: record },
  });
  t.after(async () => {
    await supervisor.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, supervisor, states, logs, record, groupPath, secretPath, modelDir };
}

async function until(read: () => MlxRingState, predicate: (state: MlxRingState) => boolean, label: string, timeoutMs = 10_000): Promise<MlxRingState> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = read();
    if (predicate(state)) return state;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(state.run ?? state)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function configureAll(s: Setup, localRanks: "all" | number = "all") {
  const result = await s.supervisor.runCommand({ type: "configure", groupFilePath: s.groupPath, pskFilePath: s.secretPath, modelDirectory: s.modelDir, localRanks });
  assert.equal(result.ok, true, result.message);
  return result.state;
}

test("group rules match the Engine's: rank count, addresses, loopback opt-in, ports, unique endpoints", () => {
  const loop = (port: number) => ({ host: "127.0.0.1", port });
  assert.equal(mlxRingGroupProblem({ groupID: "pair", allowLoopback: true, ranks: [loop(47101), loop(47102)] }), null);
  assert.equal(mlxRingGroupProblem({ groupID: "tb", ranks: [{ host: "169.254.10.1", port: 47101 }, { host: "169.254.10.2", port: 47101 }] }), null);
  assert.equal(mlxRingGroupProblem({ groupID: "ts", ranks: [{ host: "100.100.1.2", port: 47101 }, { host: "192.168.1.9", port: 47101 }] }), null);
  assert.match(mlxRingGroupProblem({ groupID: "pair", ranks: [loop(47101), loop(47102)] }) ?? "", /loopback allowed/u);
  assert.match(mlxRingGroupProblem({ groupID: "one", allowLoopback: true, ranks: [loop(47101)] }) ?? "", /2 to 8/u);
  assert.match(mlxRingGroupProblem({ groupID: "pub", ranks: [{ host: "8.8.8.8", port: 47101 }, { host: "10.0.0.2", port: 47101 }] }) ?? "", /private, link-local or Tailscale/u);
  assert.match(mlxRingGroupProblem({ groupID: "low", allowLoopback: true, ranks: [loop(80), loop(47102)] }) ?? "", /1024/u);
  assert.match(mlxRingGroupProblem({ groupID: "dup", allowLoopback: true, ranks: [loop(47101), loop(47101)] }) ?? "", /own endpoint/u);
  assert.match(mlxRingGroupProblem({ groupID: "bad id!", allowLoopback: true, ranks: [loop(47101), loop(47102)] }) ?? "", /group ID/u);
  assert.deepEqual(parseMlxRingEndpointLines("169.254.1.1:47101\n\n 169.254.1.2:47102 \n"), {
    endpoints: [{ host: "169.254.1.1", port: 47101 }, { host: "169.254.1.2", port: 47102 }],
  });
  assert.ok("problem" in parseMlxRingEndpointLines("studio.local:47101"));
  assert.ok("problem" in parseMlxRingEndpointLines("300.1.1.1:47101"));
  assert.equal(mlxRingCommandSchema.safeParse({ type: "start", rank: 0 }).success, false);
  assert.equal(mlxRingCommandSchema.safeParse({ type: "configure", pskFilePath: "relative/secret.hex" }).success, false);
  assert.equal(mlxRingCommandSchema.safeParse({ type: "testRequest", prompt: "  " }).success, false);
});

test("initialize never starts a rank; Start is refused until group, secret and model are valid", async (t) => {
  const s = await setup(t);
  await s.supervisor.initialize();
  let state = s.supervisor.getState();
  assert.equal(state.available, true);
  assert.equal(state.run, undefined);
  assert.equal(state.canStart, false);
  assert.equal(state.startProblem, "Choose or create a group file.");
  const refused = await s.supervisor.runCommand({ type: "start" });
  assert.equal(refused.ok, false);
  assert.equal(refused.state.run, undefined);

  // An open secret file is refused and its bytes never appear in the state.
  await chmod(s.secretPath, 0o644);
  state = await configureAll(s);
  assert.deepEqual(state.secret, { ownerOnly: false, valid: false, problem: "The pairing secret file must be readable by its owner only (chmod 600)." });
  assert.equal(state.canStart, false);
  await chmod(s.secretPath, 0o600);
  await writeFile(s.secretPath, "not-a-key\n");
  state = (await s.supervisor.runCommand({ type: "configure" })).state;
  assert.equal(state.secret?.valid, false);
  assert.match(state.secret?.problem ?? "", /64 lowercase hexadecimal/u);
  await writeFile(s.secretPath, `${SECRET}\n`);
  state = (await s.supervisor.runCommand({ type: "configure" })).state;
  assert.deepEqual(state.secret, { ownerOnly: true, valid: true });
  assert.equal(state.canStart, true);

  // A model folder that is not Qwen3 dense is refused.
  await writeFile(join(s.modelDir, "config.json"), JSON.stringify({ model_type: "llama" }));
  state = (await s.supervisor.runCommand({ type: "configure" })).state;
  assert.match(state.model?.problem ?? "", /Qwen3 dense/u);
  assert.equal(state.canStart, false);
  await writeFile(join(s.modelDir, "config.json"), JSON.stringify({ model_type: "qwen3" }));

  // A rank outside the group, and "all" for a group that is not all loopback.
  state = (await s.supervisor.runCommand({ type: "configure", localRanks: 5 })).state;
  assert.equal(state.startProblem, "This group has ranks 0 to 1.");
  const thunderbolt = join(s.dir, "tb.json");
  await writeFile(thunderbolt, JSON.stringify({ groupID: "tb", ranks: [{ host: "169.254.10.1", port: 47101 }, { host: "169.254.10.2", port: 47101 }] }));
  state = (await s.supervisor.runCommand({ type: "configure", groupFilePath: thunderbolt, localRanks: "all" })).state;
  assert.equal(state.startProblem, "All ranks can run on this Mac only for an all-loopback group.");

  // The settings file keeps paths and the rank only, owner-only.
  const saved = await readFile(join(s.dir, "settings", "mlx-ring.json"), "utf8");
  assert.ok(!saved.includes(SECRET));
  assert.deepEqual(Object.keys(JSON.parse(saved)).sort(), ["groupFilePath", "localRanks", "modelDirectory", "pskFilePath"]);
  assert.equal((await stat(join(s.dir, "settings", "mlx-ring.json"))).mode & 0o777, 0o600);
  for (const snapshot of s.states) assert.ok(!JSON.stringify(snapshot).includes(SECRET));
  for (const line of s.logs) assert.ok(!line.includes(SECRET));
});

test("Create group file writes the Engine's shape and refuses what the Engine would refuse", async (t) => {
  const s = await setup(t);
  await s.supervisor.initialize();
  const refused = await s.supervisor.runCommand({ type: "createGroup", groupID: "pair", endpoints: "127.0.0.1:47101\n127.0.0.1:47102", allowLoopback: false });
  assert.equal(refused.ok, false);
  assert.match(refused.message ?? "", /loopback allowed/u);
  const created = await s.supervisor.runCommand({ type: "createGroup", groupID: "pair", endpoints: "127.0.0.1:47101\n127.0.0.1:47102\n", allowLoopback: true });
  assert.equal(created.ok, true, created.message);
  const path = join(s.dir, "user-data", "mlx-ring", "pair.json");
  assert.equal(created.state.settings.groupFilePath, path);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { groupID: "pair", ranks: [{ host: "127.0.0.1", port: 47101 }, { host: "127.0.0.1", port: 47102 }], allowLoopback: true });
  assert.deepEqual(created.state.group, { groupID: "pair", size: 2, allowLoopback: true, allLoopback: true, ranks: [{ rank: 0, host: "127.0.0.1", port: 47101 }, { rank: 1, host: "127.0.0.1", port: 47102 }] });
});

test("Start runs every loopback rank, follows status lines to ready, serves a test request and Stop ends them", async (t) => {
  const s = await setup(t);
  await s.supervisor.initialize();
  await configureAll(s);
  const started = await s.supervisor.runCommand({ type: "start" });
  assert.equal(started.ok, true, started.message);
  const ready = await until(() => s.supervisor.getState(), (state) => state.run?.ranks.length === 2 && state.run.ranks.every((rank) => rank.state === "ready") && Boolean(state.run.endpoint), "both ranks ready");
  assert.deepEqual(ready.run?.ranks.map((rank) => [rank.rank, rank.layers]), [[0, "0–14"], [1, "14–28"]]);
  assert.match(ready.run?.endpoint?.baseUrl ?? "", /^http:\/\/127\.0\.0\.1:\d+\/v1$/u);
  assert.equal(ready.run?.endpoint?.model, "ring:one-mac/qwen");
  assert.equal(ready.canStart, false);
  // Every intermediate state was reported.
  const seen = new Set(s.states.flatMap((state) => state.run?.ranks.map((rank) => `${rank.rank}:${rank.state}`) ?? []));
  for (const state of ["starting", "joined", "loaded", "ready"]) assert.ok(seen.has(`0:${state}`) && seen.has(`1:${state}`), state);

  // Changing files or rank while running is refused.
  assert.equal((await s.supervisor.runCommand({ type: "configure", localRanks: 0 })).ok, false);

  const tested = await s.supervisor.runCommand({ type: "testRequest", prompt: "Name the three primary colors.", maxTokens: 32 });
  assert.equal(tested.ok, true);
  assert.equal(tested.state.lastTest?.ok, true, tested.state.lastTest?.error);
  assert.equal(tested.state.lastTest?.text, "Red, blue and yellow (ring:one-mac/qwen)");
  assert.equal(tested.state.lastTest?.distributed?.sampling, "greedy");
  assert.deepEqual(tested.state.lastTest?.distributed?.ranks.map((rank) => rank.stepsServed), [9, 9]);
  await until(() => s.supervisor.getState(), (state) => state.run?.ranks[0]?.state === "serving", "rank 0 serving");

  // The token went over stdin only: not in argv, not in the environment, not in state or logs.
  const token = await readFile(`${s.record}.token`, "utf8");
  assert.match(token, /^[0-9a-f]{64}$/u);
  for (const rank of [0, 1]) {
    const record = JSON.parse(await readFile(`${s.record}.${rank}`, "utf8")) as { args: string[]; env: string[] };
    assert.ok(!record.args.join(" ").includes(token) && !record.args.join(" ").includes(SECRET));
    assert.deepEqual(record.args.slice(0, 3), ["mlx-ring-serve", "--group", s.groupPath]);
    assert.equal(record.args.includes("--api-token-file"), rank === 0);
  }
  for (const snapshot of s.states) assert.ok(!JSON.stringify(snapshot).includes(token));
  for (const line of s.logs) assert.ok(!line.includes(token));

  const stopped = await s.supervisor.runCommand({ type: "stop" });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.state.run?.active, false);
  assert.equal(stopped.state.run?.endpoint, undefined);
  // SIGTERM makes each rank report `cancelled`; a stop the user asked for is shown as that code.
  for (const rank of stopped.state.run?.ranks ?? []) {
    assert.ok(rank.state === "failed" ? rank.code === "cancelled" : rank.state === "stopped", JSON.stringify(rank));
    assert.ok(rank.exitCode === 143 || rank.signal === "SIGTERM" || rank.signal === "SIGKILL", JSON.stringify(rank));
  }
  assert.equal(stopped.state.canStart, true);
  const noRank = await s.supervisor.runCommand({ type: "testRequest", prompt: "again", maxTokens: 8 });
  assert.equal(noRank.ok, false);
});

test("a rank's failure line becomes its state: peer_lost and peer_authentication_failed", async (t) => {
  const lost = await setup(t, "peerlost");
  await lost.supervisor.initialize();
  await configureAll(lost);
  assert.equal((await lost.supervisor.runCommand({ type: "start" })).ok, true);
  const state = await until(() => lost.supervisor.getState(), (next) => next.run?.ranks.find((rank) => rank.rank === 1)?.exitCode === 1, "rank 1 peer_lost exit");
  const rank1 = state.run?.ranks.find((rank) => rank.rank === 1);
  assert.equal(rank1?.state, "failed");
  assert.equal(rank1?.code, "peer_lost");
  assert.match(rank1?.message ?? "", /neighbour closed its tunnel/u);

  const auth = await setup(t, "authfail");
  await auth.supervisor.initialize();
  await configureAll(auth, 1);
  assert.equal((await auth.supervisor.runCommand({ type: "start" })).ok, true);
  const failed = await until(() => auth.supervisor.getState(), (next) => next.run?.active === false && next.run.ranks.length === 1, "rank 1 exit");
  assert.deepEqual(failed.run?.localRanks, [1]);
  assert.equal(failed.run?.ranks[0]?.code, "peer_authentication_failed");
  assert.equal(failed.run?.ranks[0]?.exitCode, 77);
  assert.equal(failed.run?.endpoint, undefined);
});

test("a build without the Engine reports it and never spawns", async (t) => {
  const s = await setup(t, "ok", false);
  await s.supervisor.initialize();
  await configureAll(s);
  const state = s.supervisor.getState();
  assert.equal(state.available, false);
  assert.equal(state.startProblem, "This build has no Orvlet Engine.");
  assert.equal((await s.supervisor.runCommand({ type: "start" })).ok, false);
  assert.equal(mlxRingStateSchema.safeParse(state).success, true);
});
