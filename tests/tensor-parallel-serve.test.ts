// Row 1633: Main's tensor-parallel rank 0 owner (specs/orvlet-engine-distributed-tensor-parallel-row-1633.md,
// "Settings surface"). The Engine process is a fake that writes the real command's status lines;
// the two-process ring runs are the receipts under docs/parity-workstreams/receipts/1633-closeout-20261020/.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { createTensorParallelServe } from "../packages/desktop/src/main/tensorParallelServe.ts";
import {
  describeTensorParallelFailure,
  describeTensorParallelPlan,
  tensorParallelConfigSchema,
  tensorParallelStateSchema,
} from "../packages/shared/src/tensor-parallel.ts";

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin: Writable;
  stdinText = "";
  signals: string[] = [];
  exitCode: number | null = null;
  signalCode: string | null = null;
  pid = 4242;
  stdio: unknown[];
  constructor(readonly file: string, readonly args: readonly string[]) {
    super();
    this.stdin = new Writable({ write: (chunk, _encoding, done) => { this.stdinText += String(chunk); done(); } });
    this.stdio = [this.stdin, this.stdout, this.stderr, null];
  }
  line(value: unknown) { this.stdout.write(`${JSON.stringify(value)}\n`); }
  kill(signal: string) { this.signals.push(signal); return true; }
  exit(code: number | null, signal: string | null = null) {
    this.exitCode = code; this.signalCode = signal;
    this.stdout.end();
    setImmediate(() => this.emit("exit", code, signal));
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "tp-serve-"));
  const groupFile = join(dir, "group.json"), pskFile = join(dir, "tp.psk"), modelDir = join(dir, "model");
  await writeFile(groupFile, JSON.stringify({ groupID: "one-mac-tp", allowLoopback: true,
    ranks: [{ host: "127.0.0.1", port: 47201 }, { host: "127.0.0.1", port: 47202 }] }));
  await writeFile(pskFile, "ab".repeat(32));
  await chmod(pskFile, 0o600);
  await mkdir(modelDir);
  await writeFile(join(modelDir, "config.json"), "{}");
  const children: FakeChild[] = [];
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  let reply: (url: string, init?: RequestInit) => Promise<Response> = async () => Response.json({});
  const serve = createTensorParallelServe({
    executablePath: "/opt/orvlet-engine", env: {}, logger: { info() {}, warn() {} },
    spawn: ((file: string, args: readonly string[]) => { const child = new FakeChild(file, args); children.push(child); return child; }) as never,
    fetch: (async (url: string, init?: RequestInit) => { requests.push({ url: String(url), init }); return reply(String(url), init); }) as typeof fetch,
  });
  return { dir, groupFile, pskFile, modelDir, serve, children, requests, setReply: (value: typeof reply) => { reply = value; },
    config: { groupFile, pskFile, modelDir, profileCommunication: true, reference: false },
    cleanup: () => rm(dir, { recursive: true, force: true }) };
}

const run = (overrides: Record<string, unknown> = {}) => ({
  event: "request", ok: true, strategy: "row1633-megatron-tp-v1", groupID: "one-mac-tp", modelDigest: "m", placementDigest: "p",
  size: 2, profileCommunication: true, requestIndex: 1, promptTokens: 18, outputTokens: 48, finishReason: "length",
  timeToFirstTokenSeconds: 0.05, decodeTokensPerSecond: 21.5, stepMilliseconds: [[46, 20, 25, 58]],
  meanDecodeStepMilliseconds: [46, 20, 25, 58], steps: 48, collectives: 2784, collectiveBytes: 1, hiddenStateDigest: "d",
  ranksAgreeOnHiddenStates: true,
  ranks: [0, 1].map((rank) => ({ rank, heads: [rank * 8, rank * 8 + 8], kvHeads: [rank * 4, rank * 4 + 4],
    intermediate: [rank * 1536, rank * 1536 + 1536], holdsEmbeddingAndHead: rank === 0, heldWeightBytes: 1000 + rank,
    peakMemoryBytes: 2000 + rank, stepsServed: 48 })),
  ...overrides,
});

test("nothing starts until Start serving; the secret must be private and its path, not its value, is passed", async () => {
  const f = await fixture();
  try {
    assert.equal(f.serve.state().process, "stopped");
    assert.equal(f.children.length, 0);
    await chmod(f.pskFile, 0o644);
    await assert.rejects(f.serve.start(f.config), /readable by you only/);
    await chmod(f.pskFile, 0o600);
    await assert.rejects(f.serve.start({ ...f.config, modelDir: f.dir }), /config.json/);
    assert.equal(f.children.length, 0);
    const state = await f.serve.start(f.config);
    assert.equal(state.process, "joining");
    const child = f.children[0]!;
    // Wrapped by the parent-death watchdog; the engine command is explicit and names rank 0 only.
    assert.equal(child.file, "/bin/sh");
    const engineArgs = child.args.slice(child.args.indexOf("/opt/orvlet-engine") + 1);
    assert.deepEqual(engineArgs, ["mlx-tp-serve", "--group", f.groupFile, "--rank", "0", "--psk-file", f.pskFile,
      "--model-dir", f.modelDir, "--backend", "ring", "--port", "0", "--profile-communication"]);
    assert.ok(!child.args.join(" ").includes("ab".repeat(32)), "the secret never appears in arguments");
    assert.match(child.stdinText, /^[0-9a-f]{64}\n$/u);
    await assert.rejects(f.serve.start(f.config), /already running/);
    child.exit(0);
    await tick();
  } finally { await f.cleanup(); }
});

test("row 2399: JACCL is an explicit opt-in and passes its devices matrix and coordinator to the Engine", async () => {
  const f = await fixture();
  const devicesFile = join(f.dir, "jaccl-devices.json");
  await writeFile(devicesFile, JSON.stringify([[null, "rdma_en1"], ["rdma_en0", null]]));
  const jaccl = { ...f.config, backend: "jaccl" as const, jacclDevicesFile: devicesFile, jacclCoordinator: "192.168.1.10:50000" };
  try {
    // The plan preview names the real requirements, never a fabricated RDMA run.
    assert.match(describeTensorParallelPlan({ backend: "jaccl" }), /JACCL RDMA.*Thunderbolt 5.*RDMA in Recovery/u);
    assert.match(describeTensorParallelPlan({ backend: "ring" }), /authenticated TLS ring/u);
    assert.throws(() => tensorParallelConfigSchema.parse({ ...f.config, backend: "jaccl" }), /devices matrix/u);
    await assert.rejects(f.serve.runBaseline(jaccl), /baseline runs over the ring/u);
    const state = await f.serve.start(jaccl);
    assert.equal(state.process, "joining");
    assert.equal(state.config?.backend, "jaccl");
    const child = f.children[0]!;
    const engineArgs = child.args.slice(child.args.indexOf("/opt/orvlet-engine") + 1);
    assert.deepEqual(engineArgs, ["mlx-tp-serve", "--group", f.groupFile, "--rank", "0", "--psk-file", f.pskFile,
      "--model-dir", f.modelDir, "--backend", "jaccl", "--jaccl-devices", devicesFile,
      "--jaccl-coordinator", "192.168.1.10:50000", "--port", "0", "--profile-communication"]);
    child.exit(0);
    await tick();
  } finally { await f.cleanup(); }
});

test("status lines become the projection; the last request's numbers and the single-process reference are kept", async () => {  const f = await fixture();
  try {
    await f.serve.start({ ...f.config, reference: true });
    const child = f.children[0]!;
    assert.ok(child.args.includes("--reference"));
    child.line({ event: "joined", rank: 0, size: 2 });
    child.line({ event: "loaded", rank: 0 });
    child.line({ event: "serving", rank: 0, port: 50123, model: "tensor-parallel/Qwen3-0.6B-bf16" });
    await tick();
    let state = f.serve.state();
    assert.equal(state.process, "serving");
    assert.equal(state.origin, "http://127.0.0.1:50123");
    child.line(run({ reference: { tokensCompared: 48, tokensMatched: 48, maximumLogitDifference: 0.5, maximumLogitDifferenceByStep: [0.5],
      mismatches: [], singleProcessPrefillSeconds: 0.02, singleProcessDecodeTokensPerSecond: 240 } }));
    await tick();
    state = tensorParallelStateSchema.parse(f.serve.state());
    assert.equal(state.lastRun?.decodeTokensPerSecond, 21.5);
    assert.deepEqual(state.lastRun?.meanDecodeStepMilliseconds, [46, 20, 25, 58]);
    assert.equal(state.lastRun?.ranks[1]?.heldWeightBytes, 1001);
    assert.equal(state.singleProcess?.decodeTokensPerSecond, 240);
    assert.equal(state.singleProcess?.tokensMatched, 48);
    // No prompt or answer text is part of the projection.
    assert.ok(!JSON.stringify(state).includes("hiddenStateDigest"));
    child.exit(0);
    await tick();
  } finally { await f.cleanup(); }
});

test("a prompt goes only to the serving rank 0 with Main's key; a lost peer is a cancelled request with its reason", async () => {
  const f = await fixture();
  try {
    await f.serve.start(f.config);
    const child = f.children[0]!;
    const key = child.stdinText.trim();
    child.line({ event: "serving", rank: 0, port: 50123, model: "tensor-parallel/m" });
    await tick();
    f.setReply(async () => Response.json({ choices: [{ message: { content: "Red, yellow and blue." }, finish_reason: "stop" }],
      usage: { completion_tokens: 7 } }));
    const answer = await f.serve.prompt({ prompt: "Colors?", maxTokens: 48 });
    assert.deepEqual(answer, { ok: true, text: "Red, yellow and blue.", outputTokens: 7, finishReason: "stop" });
    assert.equal(f.requests[0]?.url, "http://127.0.0.1:50123/v1/chat/completions");
    assert.equal((f.requests[0]?.init?.headers as Record<string, string> | undefined)?.Authorization, `Bearer ${key}`);
    const body = JSON.parse(String(f.requests[0]?.init?.body));
    assert.equal(body.model, "tensor-parallel/m");
    assert.equal(body.stream, false);
    // The Engine's own error reply: HTTP 502 with code peer_lost.
    f.setReply(async () => Response.json({ error: { type: "server_error", code: "peer_lost",
      message: "A ring collective failed: connection reset" } }, { status: 502 }));
    const lost = await f.serve.prompt({ prompt: "Colors?", maxTokens: 48 });
    assert.deepEqual(lost, { ok: false, cancelled: true, failure: { code: "peer_lost", message: "A ring collective failed: connection reset" } });
    assert.equal(describeTensorParallelFailure(lost.ok ? { code: "", message: "" } : lost.failure),
      "Peer lost: A ring collective failed: connection reset");
    // Then rank 0 writes its failure line and exits 1: the session is failed, with no restart.
    child.line({ ok: false, code: "peer_lost", message: "A ring collective failed: connection reset" });
    await tick();
    child.exit(1);
    await tick();
    const state = f.serve.state();
    assert.equal(state.process, "failed");
    assert.equal(state.failure?.code, "peer_lost");
    assert.equal(f.children.length, 1, "nothing was restarted");
    await assert.rejects(f.serve.prompt({ prompt: "again", maxTokens: 8 }), /not running/);
  } finally { await f.cleanup(); }
});

test("a dropped connection waits for rank 0's failure line instead of inventing a reason", async () => {
  const f = await fixture();
  try {
    await f.serve.start(f.config);
    const child = f.children[0]!;
    child.line({ event: "serving", rank: 0, port: 50124, model: "tensor-parallel/m" });
    await tick();
    f.setReply(async () => {
      child.line({ ok: false, code: "timeout", message: "The tensor-parallel step 'step 3' did not finish within 20 s." });
      setTimeout(() => child.exit(75), 30);
      throw new TypeError("fetch failed");
    });
    const result = await f.serve.prompt({ prompt: "x", maxTokens: 8 });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.cancelled, true);
      assert.equal(result.failure.code, "timeout");
    }
  } finally { await f.cleanup(); }
});

test("Stop sends SIGTERM and a clean exit is stopped, not failed", async () => {
  const f = await fixture();
  try {
    await f.serve.start(f.config);
    const child = f.children[0]!;
    child.line({ event: "serving", rank: 0, port: 50125, model: "tensor-parallel/m" });
    await tick();
    const stopping = f.serve.stop();
    await tick();
    assert.deepEqual(child.signals, ["SIGTERM"]);
    child.line({ event: "stopped", rank: 0, requests: 0 });
    child.exit(0);
    const state = await stopping;
    assert.equal(state.process, "stopped");
    assert.equal(state.failure, undefined);
  } finally { await f.cleanup(); }
});

test("the layer-sharded baseline runs row 1197's planner placement and keeps its numbers", async () => {
  const f = await fixture();
  try {
    const running = f.serve.runBaseline(f.config);
    await tick();
    const child = f.children[0]!;
    const engineArgs = child.args.slice(child.args.indexOf("/opt/orvlet-engine") + 1);
    assert.deepEqual(engineArgs.slice(0, 13), ["mlx-ring-generate", "--group", f.groupFile, "--rank", "0", "--psk-file", f.pskFile,
      "--model-dir", f.modelDir, "--backend", "ring", "--placement", "planner"]);
    assert.equal(f.serve.state().baseline.state, "running");
    await assert.rejects(f.serve.start(f.config), /baseline is running/);
    child.line({ ok: true, placementSource: "row1197-planner", plannerMemoryBytes: [100, 100], promptTokens: 18,
      generatedTokens: Array.from({ length: 48 }, (_, i) => i), timeToFirstTokenSeconds: 0.04, decodeTokensPerSecond: 150,
      stepMilliseconds: [[9, 1, 1, 1], [3, 0.5, 1, 2], [5, 0.5, 1, 4]],
      ranks: [{ rank: 0, firstLayer: 0, endLayerExclusive: 14, holdsEmbeddingAndHead: true, loadedWeightBytes: 5, peakMemoryBytes: 6, stepsServed: 48 },
        { rank: 1, firstLayer: 14, endLayerExclusive: 28, holdsEmbeddingAndHead: false, loadedWeightBytes: 7, peakMemoryBytes: 8, stepsServed: 48 }] });
    child.exit(0);
    const state = await running;
    assert.equal(state.baseline.state, "idle");
    assert.equal(state.layerSharded?.placementSource, "row1197-planner");
    assert.equal(state.layerSharded?.decodeTokensPerSecond, 150);
    assert.deepEqual(state.layerSharded?.meanDecodeStepMilliseconds, [4, 0.5, 1, 3]);
    assert.equal(state.layerSharded?.outputTokens, 48);
  } finally { await f.cleanup(); }
});

test("a failed baseline shows its code, and an engine missing from the build is unavailable", async () => {
  const f = await fixture();
  try {
    const running = f.serve.runBaseline(f.config);
    await tick();
    f.children[0]!.line({ ok: false, code: "peer_lost", message: "A ring collective failed" });
    f.children[0]!.exit(1);
    const state = await running;
    assert.deepEqual(state.baseline, { state: "failed", failure: { code: "peer_lost", message: "A ring collective failed" } });
  } finally { await f.cleanup(); }
  const missing = createTensorParallelServe({ executablePath: null, env: {}, logger: { info() {}, warn() {} } });
  assert.equal(missing.state().process, "unavailable");
});
