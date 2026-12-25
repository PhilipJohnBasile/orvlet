// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Ledger rows 502, 1197 and 583 (specs/orvlet-engine-distributed-inference-v153-row1197.md, "Row 502
// implementation"; specs/orvlet-engine-cluster-discovery-v153-row-583.md, "Cluster workers"):
// one real GGUF sharded across two real Engine processes on this Mac. A worker Engine serves its Metal
// device through the TLS PSK tunnel; the leader Engine (started by the production Main wrapper) plans the
// layer split from both nodes' memory, loads with llama.cpp's layer split, generates through the public
// API with greedy output identical to the local load, refuses a wrong pairing key, and fails visibly
// when the worker disappears. The worker announces itself with `--advertise` and the leader's peer
// comes from Main's Bonjour browse (row 583), not from the test's own knowledge of the port.
// Loopback pairing is the opt-in test mode (ORVLET_ENGINE_CLUSTER_ALLOW_LOOPBACK=1): the worker listens
// on 127.0.0.1 and advertises on mDNSResponder's local-only interface (`dns-sd -lo`), so nothing is
// announced on, or listens on, a network. Opt-in: it loads a real local model.
//
//   ORVLET_ENGINE_TEST_BINARY=<orvlet-engine> ORVLET_CLUSTER_REAL_MODEL=<model.gguf> \
//   ORVLET_CLUSTER_EVIDENCE_OUT=<evidence.json> pnpm exec tsx --test test/ggufClusterRealModel.test.ts
//
// Two physical Macs (owner-run): start a worker on the second Mac with
//   ORVLET_CLUSTER_PSK=<64 hex> orvlet-engine cluster-worker --listen <its LAN IPv4> --port 42511 \
//     --identity <id> --advertise <name>
// and run this file on the leader Mac with ORVLET_CLUSTER_REMOTE=1, ORVLET_CLUSTER_PSK=<same key> and
// ORVLET_CLUSTER_IDENTITY=<id>: the worker is found by a network Bonjour browse instead of started
// here, and the worker-loss step is skipped (stop the worker by hand to see the leader exit).
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, link, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess, type OrvletEngineExit, type OrvletEngineProcess } from "../../desktop/src/main/orvletEngineProcess.ts";
import { buildOrvletEngineOptions } from "@orvlet/shared/orvlet-engine-options";
import { orvletEngineStatusSchema } from "@orvlet/shared/orvlet-engine";
import { createSettingService } from "../src/setting/settingService.js";
import { OrvletEngineClusterDiscovery } from "../../desktop/src/main/orvletEngineClusterDiscovery.v153Row583.ts";
import { buildOrvletClusterLoadFromWorkers, type OrvletEngineClusterWorker } from "@orvlet/shared/orvlet-engine-cluster-discovery";

const ENGINE = process.env.ORVLET_ENGINE_TEST_BINARY ?? "";
const MODEL = process.env.ORVLET_CLUSTER_REAL_MODEL ?? "";
const EVIDENCE_OUT = process.env.ORVLET_CLUSTER_EVIDENCE_OUT ?? "";
const skip = ENGINE && existsSync(ENGINE) && MODEL && existsSync(MODEL)
  ? false
  : "opt-in: needs ORVLET_ENGINE_TEST_BINARY and ORVLET_CLUSTER_REAL_MODEL (a transformer GGUF chat model)";
const TOKEN = "ef".repeat(32);
const REMOTE = process.env.ORVLET_CLUSTER_REMOTE === "1";
const IDENTITY = REMOTE ? (process.env.ORVLET_CLUSTER_IDENTITY ?? "") : "row502-loopback";
const ADVERTISED_NAME = `Orvlet cluster test ${process.pid}`;
const PROMPT = "Write four sentences about how tides work.";

type WorkerStatus = {
  object: string; address: string; port: number; identity: string; rpcLoopbackPort: number;
  deviceFreeBytes: number; deviceTotalBytes: number; pid: number;
};
type Worker = { child: ChildProcess; status: WorkerStatus; stderr: string[] };

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}

/** A worker Engine process: its pairing key arrives through the environment, never an argument. */
async function startWorker(port: number, keyHex: string): Promise<Worker> {
  const child = spawn(ENGINE, ["cluster-worker", "--listen", "127.0.0.1", "--port", String(port), "--identity", IDENTITY,
    "--advertise", ADVERTISED_NAME], {
    env: { ...process.env, ORVLET_CLUSTER_PSK: keyHex, ORVLET_ENGINE_CLUSTER_ALLOW_LOOPBACK: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const stderr: string[] = [];
  child.stderr!.on("data", (chunk: Buffer) => { stderr.push(...chunk.toString("utf8").split("\n").filter(Boolean)); });
  const status = await new Promise<WorkerStatus>((resolve, reject) => {
    let buffered = "";
    const timer = setTimeout(() => reject(new Error(`the worker printed no status line: ${stderr.join(" | ")}`)), 60_000);
    child.stdout!.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      const newline = buffered.indexOf("\n");
      if (newline < 0) return;
      clearTimeout(timer);
      try { resolve(JSON.parse(buffered.slice(0, newline)) as WorkerStatus); } catch (error) { reject(error); }
    });
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`the worker exited early (${code}): ${stderr.join(" | ")}`)); });
  });
  return { child, status, stderr };
}

function stopWorker(worker: Worker | undefined): Promise<void> {
  if (!worker || worker.child.exitCode !== null || worker.child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => { worker.child.kill("SIGKILL"); }, 5_000);
    worker.child.once("exit", () => { clearTimeout(timer); resolve(); });
    worker.child.stdin!.end();
  });
}

test("a real GGUF is sharded across two Engine processes over the TLS PSK tunnel, generates, refuses a wrong key and fails visibly on worker loss", { skip, timeout: 1_800_000 }, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-cluster-real-")));
  const previousHome = process.env.ORVLET_DESKTOP_HOME_DIR, previousPolicy = process.env.ORVLET_MANAGED_POLICY_FILE;
  process.env.ORVLET_DESKTOP_HOME_DIR = home;
  delete process.env.ORVLET_MANAGED_POLICY_FILE;
  const dataRoot = join(home, ".orvlet");
  const evidence: Record<string, unknown> = { model: basename(MODEL), startedAt: new Date().toISOString() };
  const engineLines: string[] = []; // The leader's stderr (llama.cpp buffer and cluster lines); no prompts or answers.
  let engine: OrvletEngineProcess | undefined;
  let worker: Worker | undefined;
  const keyHex = REMOTE ? (process.env.ORVLET_CLUSTER_PSK ?? "") : randomBytes(32).toString("hex");
  const discovery = new OrvletEngineClusterDiscovery({ browseMs: 3_000, resolveMs: 3_000 });
  try {
    const folder = join(home, "library", "gguf");
    await mkdir(folder, { recursive: true });
    await link(await realpath(MODEL), join(folder, basename(MODEL)));
    await mkdir(join(dataRoot, "v2"), { recursive: true });
    const settings = createSettingService();
    await settings.update({ orvletModelLibraryFolders: [{ id: "gguf", path: folder }], orvletEnginePresets: [] } as never);
    const exits: OrvletEngineExit[] = [];
    const start = async () => {
      const started = await startOrvletEngineProcess({
        executablePath: ENGINE, token: TOKEN,
        env: { ...process.env, ORVLET_ENGINE_CLUSTER_ALLOW_LOOPBACK: "1" },
        engineOptions: { ...buildOrvletEngineOptions(await settings.get() as never, dataRoot, home), idleUnloadSeconds: 0, promptReuse: false } as never,
        logger: { info: (line: string) => { engineLines.push(line); }, warn: (line: string) => { engineLines.push(line); } },
        startTimeoutMs: 120_000,
      });
      started.onExit((exit) => { exits.push(exit); });
      return started;
    };
    const status = async (e: OrvletEngineProcess) =>
      orvletEngineStatusSchema.parse(await e.request("status", undefined, { timeoutMs: 30_000 }));
    const chat = async (e: OrvletEngineProcess, model: string) => {
      const response = await fetch(`http://127.0.0.1:${e.port}/v1/chat/completions`, {
        method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ model, max_tokens: 64, temperature: 0, messages: [{ role: "user", content: PROMPT }] }),
      });
      const json = await response.json() as { usage?: { completion_tokens?: number }; choices?: Array<{ message?: { content?: string } }> };
      assert.equal(response.status, 200, JSON.stringify(json));
      return { tokens: json.usage?.completion_tokens ?? 0, text: json.choices?.[0]?.message?.content ?? "" };
    };

    // 1. The worker Engine: raw RPC on loopback only, TLS PSK on the paired address, announced as
    // `_orvlet-cluster._tcp` on the local-only interface (row 583).
    if (!REMOTE) {
      const port = await freePort();
      worker = await startWorker(port, keyHex);
      assert.equal(worker.status.object, "orvlet.cluster-worker");
      assert.equal(worker.status.port, port);
      assert.equal(worker.status.advertisedName, ADVERTISED_NAME);
      assert.equal(worker.status.advertisedType, "_orvlet-cluster._tcp");
      assert.ok(worker.status.deviceTotalBytes > 0 && worker.status.deviceFreeBytes > 0, "the worker reports its Metal memory");
      evidence.worker = { ...worker.status, pid: undefined };
    }

    // 1b. Main's bounded Bonjour browse finds the worker; its endpoint fills the cluster load.
    const browsed = await discovery.browseClusterWorkers({ localOnly: !REMOTE });
    assert.equal(browsed.source, "available", JSON.stringify(browsed));
    const discovered: OrvletEngineClusterWorker | undefined = REMOTE
      ? browsed.workers.find((candidate) => candidate.identity === IDENTITY)
      : browsed.workers.find((candidate) => candidate.displayName === ADVERTISED_NAME);
    assert.ok(discovered, `the worker is discovered: ${JSON.stringify(browsed)}`);
    if (!REMOTE) {
      assert.equal(discovered.address, "127.0.0.1");
      assert.equal(discovered.port, worker!.status.port, "the advertised port is the worker's paired listener");
    }
    assert.equal(discovered.identity, IDENTITY);
    evidence.discovery = { localOnly: browsed.localOnly, durationMs: browsed.durationMs, workers: browsed.workers.length, worker: discovered };

    // 2. The leader Engine lists the model and loads it locally first (the reference answer).
    engine = await start();
    const listed = (await engine.request("listModels", { refresh: true }, { timeoutMs: 300_000 })) as
      | { models?: Array<{ id: string }> } | Array<{ id: string }>;
    const target = (Array.isArray(listed) ? listed : (listed.models ?? [])).find((model) => model.id.endsWith(basename(MODEL)))?.id;
    assert.ok(target, "the GGUF is listed");
    await engine.request("load", { model: target, contextTokens: 2048 }, { timeoutMs: 600_000 });
    const local = await status(engine);
    assert.equal(local.model?.clusterPlacement ?? null, null, "a local load reports no cluster placement");
    const localAnswer = await chat(engine, target);
    assert.ok(localAnswer.tokens > 0);
    evidence.local = { layerCount: local.model?.layerCount, metalWeightBytes: local.model?.metalWeightBytes,
      reservedBytes: local.memory.reservedBytes, completionTokens: localAnswer.tokens, text: localAnswer.text };
    await engine.request("unload", undefined, { timeoutMs: 120_000 });

    // 3. A wrong pairing key fails the TLS PSK handshake before any tensor is placed; the leader stays up.
    const cluster = (pskKey: string) => buildOrvletClusterLoadFromWorkers([discovered], pskKey);
    const workerNodeID = cluster(keyHex).peers[0]!.id;
    await assert.rejects(
      engine.request("load", { model: target, contextTokens: 2048, cluster: cluster(randomBytes(32).toString("hex")) }, { timeoutMs: 120_000 }),
      (error: Error) => /handshake|did not answer|unreachable/u.test(error.message),
    );
    const afterWrongKey = await status(engine);
    assert.equal(afterWrongKey.model ?? null, null, "nothing is loaded after a refused pairing");
    evidence.wrongKeyRefused = true;

    // 4. The cluster load: both nodes hold weights and contiguous layer ranges that cover the model.
    const loadStarted = Date.now();
    await engine.request("load", { model: target, contextTokens: 2048, cluster: cluster(keyHex) }, { timeoutMs: 900_000 });
    const loadSeconds = (Date.now() - loadStarted) / 1000;
    const sharded = await status(engine);
    const placement = sharded.model?.clusterPlacement;
    evidence.clusterPlacementReported = placement ?? null;
    assert.ok(placement, "the cluster load reports its placement");
    assert.equal(placement.devices.length, 2);
    assert.equal(placement.devices[0]!.nodeID, "leader");
    assert.equal(placement.devices[1]!.nodeID, workerNodeID);
    assert.equal(placement.devices[1]!.endpoint?.startsWith("127.0.0.1:"), true, "the worker is reached through the leader's loopback entrance");
    for (const device of placement.devices) {
      assert.ok(device.weightBytes > 0, `${device.nodeID} holds weights`);
      assert.ok(device.firstLayer >= 0 && device.endLayerExclusive > device.firstLayer, `${device.nodeID} holds decoder layers`);
    }
    assert.equal(placement.devices[0]!.firstLayer, 0);
    assert.equal(placement.devices[1]!.firstLayer, placement.devices[0]!.endLayerExclusive, "the ranges are contiguous");
    assert.equal(placement.devices[1]!.endLayerExclusive, placement.layerCount, "the ranges cover every decoder layer");
    assert.equal(placement.assignedLayers, placement.layerCount);
    assert.ok((sharded.model?.metalWeightBytes ?? 0) < (local.model?.metalWeightBytes ?? 0), "this Mac holds fewer weight bytes than the local load");
    evidence.cluster = { loadSeconds, placement, metalWeightBytes: sharded.model?.metalWeightBytes,
      reservedBytes: sharded.memory.reservedBytes };

    // 5. Generation through the public API runs every layer across both processes.
    const clusterStarted = Date.now();
    const clusterAnswer = await chat(engine, target);
    assert.ok(clusterAnswer.tokens > 0, "the sharded model answers");
    assert.equal(clusterAnswer.tokens, localAnswer.tokens, "the same number of greedy tokens");
    evidence.generation = { completionTokens: clusterAnswer.tokens, text: clusterAnswer.text, seconds: (Date.now() - clusterStarted) / 1000,
      matchesLocalGreedyAnswer: clusterAnswer.text === localAnswer.text };
    assert.equal(clusterAnswer.text, localAnswer.text, "greedy decoding across two processes matches the local load");

    // 6. Worker loss during a request: no partial result, no local fallback; the leader exits visibly.
    if (REMOTE || !worker) { evidence.workerLoss = "skipped: remote worker"; return; }
    worker.child.kill("SIGKILL");
    await new Promise<void>((resolve) => worker!.child.once("exit", () => resolve()));
    const exited = new Promise<OrvletEngineExit>((resolve) => { engine!.onExit(resolve); });
    const outcome = await Promise.race([
      chat(engine, target).then((answer) => ({ answered: answer.tokens })).catch((error: Error) => ({ failed: error.message })),
      exited.then((exit) => ({ exit })),
    ]);
    assert.ok(!("answered" in outcome), `a request after worker loss must not answer: ${JSON.stringify(outcome)}`);
    const exit = await Promise.race([exited, new Promise<null>((resolve) => setTimeout(() => resolve(null), 60_000))]);
    assert.ok(exit, "the leader Engine exits after losing its worker");
    assert.equal(exit.expected, false);
    const lostLine = engineLines.find((line) => line.includes(`cluster: lost the paired connection to cluster node ${workerNodeID}`));
    assert.ok(lostLine, `the leader reported the lost peer: ${engineLines.slice(-5).join(" | ")}`);
    evidence.workerLoss = { leaderExit: exit, reported: lostLine };
    engine = undefined;
  } finally {
    discovery.dispose();
    await engine?.stop().catch(() => {});
    await stopWorker(worker);
    if (EVIDENCE_OUT) {
      await writeFile(EVIDENCE_OUT, `${JSON.stringify(evidence, null, 2)}\n`);
      await cp(join(dataRoot, "engine", "logs"), `${EVIDENCE_OUT}.logs`, { recursive: true }).catch(() => {});
      await writeFile(`${EVIDENCE_OUT}.leader-stderr.log`, `${engineLines.join("\n")}\n`);
      await writeFile(`${EVIDENCE_OUT}.worker-stderr.log`, `${(worker?.stderr ?? []).join("\n")}\n`);
    }
    if (previousHome === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR;
    else process.env.ORVLET_DESKTOP_HOME_DIR = previousHome;
    if (previousPolicy !== undefined) process.env.ORVLET_MANAGED_POLICY_FILE = previousPolicy;
    await rm(home, { recursive: true, force: true });
  }
});
