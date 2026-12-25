// Run with: pnpm exec tsx --test tests/engine-builds-row1627.test.ts
// Row 1627 (specs/agent-built-inference-engines.md): the engine-build run owner's invariants with the
// real file store, checkpoint hashing and device lock, and a scripted engine runtime. The real
// Orvlet Engine run is tests/fixtures/engine-build-real-run.row1627.ts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EngineBuildService, EngineBuildError } from "../packages/services/src/engine-builds/app/engineBuildService.ts";
import type { EngineBuildMeasureRequest, EngineBuildRuntimePort } from "../packages/services/src/engine-builds/app/ports.ts";
import { EngineBuildDeviceLock } from "../packages/services/src/engine-builds/adapters/engineBuildDeviceLock.ts";
import { EngineBuildFileStore } from "../packages/services/src/engine-builds/adapters/engineBuildFileStore.ts";
import { EngineBuildInspector } from "../packages/services/src/engine-builds/adapters/engineBuildInspector.ts";
import { driftFraction, median } from "../packages/services/src/engine-builds/domain/engineBuildEvaluation.ts";
import { canonicalJson, engineBuildWorkspaceKey, engineProfileSchema, type EngineBuildMeasurement } from "../packages/services/src/engine-builds/domain/engineBuildModel.ts";

/** Sealed packages are read-only on purpose; tests make them writable again before removal. */
async function removeSealed(root: string): Promise<void> {
  const { execFile } = await import("node:child_process");
  await new Promise<void>((done) => execFile("/bin/chmod", ["-R", "u+w", root], () => done()));
  await rm(root, { recursive: true, force: true });
}

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const KERNEL_SOURCE = "#include <metal_stdlib>\nkernel void fused_head() {}\n";
const REFERENCE = "Red, yellow and blue are the three primary colors.";

class ScriptedInspector extends EngineBuildInspector {
  override async inspectTarget(engineBinary: string) {
    return { chip: "Test M-series", osVersion: "macOS 27.0 (test)", physicalMemoryBytes: 64 * 2 ** 30,
      engine: { path: engineBinary, sha256: await this.sha256File(engineBinary), version: "orvlet-engine 0.1.0" }, toolchain: "test" };
  }
  override async physicalLimits(_engineBinary: string, weightBytes: number) {
    return { memoryBandwidthBytesPerSecond: 400e9, bandwidthSource: "test", weightBytes, decodeCeilingTokensPerSecond: 400e9 / weightBytes };
  }
}

/** Outputs and rates per profile; `fail` throws like a refused load, `hang` waits for the abort. */
class ScriptedRuntime implements EngineBuildRuntimePort {
  calls: EngineBuildMeasureRequest[] = [];
  served = 0;
  constructor(private readonly script: (profile: Record<string, unknown>) => { text?: string; decode?: number; fail?: string; hang?: boolean; vary?: boolean; peak?: number; kernels?: boolean; fusedForwards?: number }) {}
  serveKernelSource = KERNEL_SOURCE;
  stopped = 0;
  async measure(request: EngineBuildMeasureRequest) {
    this.calls.push(request);
    const plan = this.script(request.profile);
    if (plan.hang) {
      await new Promise<void>((_done, fail) => request.signal.addEventListener("abort", () => fail(Object.assign(new Error("aborted"), { processTreeEnded: true })), { once: true }));
    }
    if (plan.fail) throw Object.assign(new Error(plan.fail), { processTreeEnded: true });
    let count = 0;
    const measurement: EngineBuildMeasurement = { loadSeconds: 0.5, peakMemoryBytes: plan.peak ?? 2e9, footprintBytes: 2.2e9,
      workloads: request.workloads.map((workload) => ({ workloadId: workload.id, warmups: workload.warmups,
        samples: Array.from({ length: workload.repetitions }, () => ({ text: `${plan.text ?? REFERENCE}${plan.vary ? ` ${count++}` : ""}`,
          outputTokens: 12, promptTokens: 20, ttftMs: 40, totalMs: 400, serverPrefillTokensPerSecond: 900,
          serverDecodeTokensPerSecond: plan.decode ?? 100, finishReason: "stop" })) })) };
    if (plan.kernels) {
      Object.assign(measurement, { kernels: [{ name: "fused_head", sha256: sha(KERNEL_SOURCE), bytes: Buffer.byteLength(KERNEL_SOURCE) }],
        fusedForwards: plan.fusedForwards ?? 30, kernelSources: [{ name: "fused_head", sha256: sha(KERNEL_SOURCE), source: KERNEL_SOURCE }] });
    }
    return { measurement, processTreeEnded: true };
  }
  async serve(request: { profile: Record<string, unknown> }) {
    this.served += 1;
    const source = this.serveKernelSource;
    const kernels = request.profile.fusedDecode ? [{ name: "fused_head", sha256: sha(source), bytes: Buffer.byteLength(source) }] : undefined;
    return { baseUrl: "http://127.0.0.1:1/v1", token: "t", modelId: "m", ...(kernels ? { kernels } : {}),
      stop: async () => { this.stopped += 1; return { processTreeEnded: true }; } };
  }
}

async function fixture(script: ConstructorParameters<typeof ScriptedRuntime>[0], budgets: Partial<{ maxCandidates: number; maxAttempts: number; attemptDeadlineSeconds: number }> = {}) {
  const root = await mkdtemp(join(tmpdir(), "engine-builds-test-"));
  const model = join(root, "model");
  await import("node:fs/promises").then((fs) => fs.mkdir(model));
  await writeFile(join(model, "config.json"), JSON.stringify({ model_type: "qwen3", num_hidden_layers: 28, hidden_size: 1024, vocab_size: 151936 }));
  await writeFile(join(model, "tokenizer_config.json"), JSON.stringify({ chat_template: "{{ messages }}", eos_token: "<|im_end|>" }));
  await writeFile(join(model, "model.safetensors"), Buffer.alloc(4096, 7));
  const engine = join(root, "orvlet-engine");
  await writeFile(engine, "#!/bin/sh\necho test\n");
  const runtime = new ScriptedRuntime(script);
  const make = () => new EngineBuildService({ store: new EngineBuildFileStore(join(root, "store")), inspector: new ScriptedInspector(), runtime,
    lock: new EngineBuildDeviceLock(root), clock: { now: () => new Date(), newId: (prefix) => `${prefix}-${Math.random().toString(16).slice(2, 14)}`,
      sha256: (text) => createHash("sha256").update(text).digest("hex") } });
  const request = {
    workspacePath: "/tmp/project", workspaceIdentity: "  remote:abc  ", modelPath: model, engineBinary: engine, requestedBy: "user",
    workloads: [{ id: "colors", prompt: "Name the primary colors.", maxTokens: 24, repetitions: 3, warmups: 1, concurrency: 1, mode: "resident" }],
    criteria: { exactness: "exact", maxDriftFraction: 0, requireRepeatable: true, maxPeakMemoryBytes: 8e9, minDecodeFractionOfBaseline: 0.9 },
    budgets: { maxCandidates: 3, maxAttempts: 10, attemptDeadlineSeconds: 60, allowDownloads: false, allowPaidModels: false, ...budgets },
    baselineProfile: { contextTokens: 4096 },
  };
  return { root, model, engine, runtime, make, request, cleanup: () => removeSealed(root) };
}

const proposal = (profile: Record<string, unknown>, rationale = "test") => ({ author: "agent:test", rationale, profile, techniques: ["t"], rejectedAlternatives: [] });

test("a run starts only from a user request, freezes its inputs and refuses unknown engine knobs", async () => {
  const f = await fixture(() => ({}));
  try {
    const service = f.make();
    await assert.rejects(service.createRun({ ...f.request, requestedBy: "agent" }));
    await assert.rejects(service.createRun({ ...f.request, baselineProfile: { contextTokens: 4096, secretKnob: 1 } }));
    await assert.rejects(service.createRun({ ...f.request, budgets: { ...f.request.budgets, allowDownloads: true } }));
    const { run, candidates, state } = await service.createRun(f.request);
    assert.equal(run.workspaceKey, "remote:abc");
    assert.equal(engineBuildWorkspaceKey({ workspacePath: "/p", workspaceIdentity: "  " }), "/p");
    assert.equal(run.checkpoint.files.length, 3);
    assert.equal(run.checkpoint.config.modelType, "qwen3");
    assert.ok(run.checkpoint.tokenizer.chatTemplateSha256);
    const { frozenDigest, ...frozen } = run;
    assert.equal(createHash("sha256").update(canonicalJson(frozen)).digest("hex"), frozenDigest);
    assert.deepEqual(candidates.map((candidate) => candidate.kind), ["baseline"]);
    assert.equal(state.segments.length, 1);
    await assert.rejects(writeFile(join(f.root, "store/runs", run.runId, "frozen-run.json"), "{}"), /EACCES|EPERM/);
  } finally { await f.cleanup(); }
});

test("candidates are budgeted, unique, need the baseline first and keep failed attempts", async () => {
  const f = await fixture((profile) => profile.kvBits === 4 ? { fail: "kvBits 4 refused by the engine" } : {}, { maxCandidates: 2 });
  try {
    const service = f.make();
    const { run } = await service.createRun(f.request);
    const first = await service.proposeCandidate(run.runId, proposal({ contextTokens: 4096, compiledGraphs: true }));
    await assert.rejects(service.evaluate(run.runId, first.candidateId), (error: EngineBuildError) => error.code === "baseline_required");
    await assert.rejects(service.proposeCandidate(run.runId, proposal({ contextTokens: 4096, compiledGraphs: true })), (error: EngineBuildError) => error.code === "duplicate_candidate");
    await assert.rejects(service.proposeCandidate(run.runId, proposal({ unknownKnob: true })));
    const failing = await service.proposeCandidate(run.runId, proposal({ kvBits: 4 }));
    await assert.rejects(service.proposeCandidate(run.runId, proposal({ kvBits: 8 })), (error: EngineBuildError) => error.code === "budget_exhausted");
    assert.equal((await service.evaluate(run.runId, "baseline")).evaluation?.eligible, true);
    const failed = await service.evaluate(run.runId, failing.candidateId);
    assert.equal(failed.attempt.status, "failed");
    assert.equal(failed.evaluation, null);
    assert.match(failed.attempt.error ?? "", /refused/);
    const snapshot = await service.snapshot(run.runId);
    assert.deepEqual(snapshot.attempts.map((attempt) => attempt.status), ["passed", "failed"]);
    await assert.rejects(service.seal(run.runId, failing.candidateId), (error: EngineBuildError) => error.code === "not_evaluated");
  } finally { await f.cleanup(); }
});

test("gates judge exactness, repeatability and resources against the baseline before performance", async () => {
  const f = await fixture((profile) => profile.kvBits === 8 ? { text: "Red, yellow and green.", decode: 120 }
    : profile.prefillChunk ? { vary: true } : profile.flashAttention === "off" ? { peak: 9e9 } : profile.compiledGraphs ? { decode: 130 } : {}, { maxCandidates: 4 });
  try {
    const service = f.make();
    const { run } = await service.createRun(f.request);
    await service.evaluate(run.runId, "baseline");
    const results = new Map<string, Awaited<ReturnType<typeof service.evaluate>>>();
    for (const profile of [{ compiledGraphs: true }, { kvBits: 8 }, { prefillChunk: 256 }, { flashAttention: "off" }]) {
      const candidate = await service.proposeCandidate(run.runId, proposal(profile));
      results.set(Object.keys(profile)[0]!, await service.evaluate(run.runId, candidate.candidateId));
    }
    const compiled = results.get("compiledGraphs")!.evaluation!;
    assert.equal(compiled.eligible, true);
    assert.ok(Math.abs(compiled.performance.decodeVersusBaseline - 1.3) < 1e-9);
    assert.equal(results.get("kvBits")!.evaluation!.gates.quality.passed, false);
    assert.equal(results.get("prefillChunk")!.evaluation!.gates.repeatability.passed, false);
    assert.equal(results.get("flashAttention")!.evaluation!.gates.resource.passed, false);
    assert.equal(driftFraction("abcd", "abxy"), 0.5);
    assert.equal(median([3, 1, 2, 10]), 2.5);
  } finally { await f.cleanup(); }
});

test("cancellation and deadlines settle the attempt and release the device", async () => {
  const f = await fixture((profile) => profile.compiledGraphs ? { hang: true } : {}, { attemptDeadlineSeconds: 10 });
  try {
    const service = f.make();
    const { run } = await service.createRun(f.request);
    await service.evaluate(run.runId, "baseline");
    const candidate = await service.proposeCandidate(run.runId, proposal({ compiledGraphs: true }));
    const controller = new AbortController();
    const pending = service.evaluate(run.runId, candidate.candidateId, { signal: controller.signal });
    await new Promise((done) => setTimeout(done, 50));
    assert.ok(await new EngineBuildDeviceLock(f.root).holder());
    controller.abort();
    const cancelled = await pending;
    assert.equal(cancelled.attempt.status, "cancelled");
    assert.equal(await new EngineBuildDeviceLock(f.root).holder(), null);
    // The frozen 10 s attempt deadline ends a hung measurement as timed_out.
    const started = Date.now();
    const timedOut = await service.evaluate(run.runId, candidate.candidateId);
    assert.equal(timedOut.attempt.status, "timed_out");
    assert.ok(Date.now() - started >= 9_500);
    assert.equal(await new EngineBuildDeviceLock(f.root).holder(), null);
  } finally { await f.cleanup(); }
});

test("only a sealed, unchanged, eligible candidate is selected by the user and served", async () => {
  const f = await fixture((profile) => profile.kvBits === 8 ? { text: "Different." } : {});
  try {
    const service = f.make();
    const { run } = await service.createRun(f.request);
    await service.evaluate(run.runId, "baseline");
    const good = await service.proposeCandidate(run.runId, proposal({ compiledGraphs: true }));
    const bad = await service.proposeCandidate(run.runId, proposal({ kvBits: 8 }));
    await service.evaluate(run.runId, good.candidateId);
    await service.evaluate(run.runId, bad.candidateId);
    await assert.rejects(service.select(run.runId, good.candidateId, "user"), (error: EngineBuildError) => error.code === "not_sealed");
    await assert.rejects(service.serveSelected(run.runId), (error: EngineBuildError) => error.code === "not_selected");
    const sealedBad = await service.seal(run.runId, bad.candidateId);
    assert.equal(sealedBad.evaluation.eligible, false);
    await assert.rejects(service.select(run.runId, bad.candidateId, "user"), (error: EngineBuildError) => error.code === "not_eligible");
    const sealed = await service.seal(run.runId, good.candidateId);
    assert.equal((await service.seal(run.runId, good.candidateId)).packageDigest, sealed.packageDigest, "sealing is idempotent");
    assert.deepEqual(sealed.files.map((file) => file.path), ["LIMITS.txt", "NOTICE.txt", "candidate.json", "engine-profile.json", "evaluation.json", "frozen-run.json", "measurement.json"]);
    await assert.rejects(service.select(run.runId, good.candidateId, "agent" as "user"), (error: EngineBuildError) => error.code === "forbidden");
    const state = await service.select(run.runId, good.candidateId, "user");
    assert.equal(state.selection?.packageDigest, sealed.packageDigest);
    const served = await service.serveSelected(run.runId);
    assert.ok(await new EngineBuildDeviceLock(f.root).holder());
    assert.deepEqual(await served.stop(), { processTreeEnded: true });
    assert.equal(await new EngineBuildDeviceLock(f.root).holder(), null);

    // A changed checkpoint blocks serving; so does a tampered package.
    await chmod(join(f.model, "config.json"), 0o600);
    const original = await readFile(join(f.model, "config.json"), "utf8");
    await writeFile(join(f.model, "config.json"), `${original} `);
    await assert.rejects(service.serveSelected(run.runId), (error: EngineBuildError) => error.code === "integrity");
    await writeFile(join(f.model, "config.json"), original);
    const packageDir = join(f.root, "store/runs", run.runId, "packages", good.candidateId);
    await chmod(packageDir, 0o700);
    await chmod(join(packageDir, "LIMITS.txt"), 0o600);
    await writeFile(join(packageDir, "LIMITS.txt"), "tampered\n");
    await assert.rejects(service.serveSelected(run.runId), (error: EngineBuildError) => error.code === "integrity");
    assert.equal(f.runtime.served, 1);
  } finally { await f.cleanup(); }
});

test("stop and resume keep frozen criteria and sealed evidence across a restart of the owner", async () => {
  const f = await fixture(() => ({}));
  try {
    const first = f.make();
    const { run } = await first.createRun(f.request);
    await first.evaluate(run.runId, "baseline");
    await first.seal(run.runId, "baseline");
    await first.stop(run.runId, "Owner paused the run.");
    await assert.rejects(first.proposeCandidate(run.runId, proposal({ compiledGraphs: true })), (error: EngineBuildError) => error.code === "invalid_state");
    const restarted = f.make();
    const before = await restarted.snapshot(run.runId);
    assert.equal(before.state.status, "stopped");
    const resumed = await restarted.resume(run.runId, "Owner resumed after restart.");
    assert.deepEqual(resumed.segments.map((segment) => segment.index), [0, 1]);
    assert.ok(resumed.segments[0]!.stopReason);
    const candidate = await restarted.proposeCandidate(run.runId, proposal({ compiledGraphs: true }));
    assert.equal(candidate.segment, 1);
    const after = await restarted.snapshot(run.runId);
    assert.equal(after.run.frozenDigest, run.frozenDigest);
    assert.deepEqual(after.run.criteria, run.criteria);
    assert.ok(await new EngineBuildFileStore(join(f.root, "store")).verifySeal(run.runId, "baseline"));
  } finally { await f.cleanup(); }
});

test("the device lock admits one holder and reclaims a stale one", async () => {
  const root = await mkdtemp(join(tmpdir(), "engine-builds-lock-"));
  try {
    const lock = new EngineBuildDeviceLock(root);
    const held = await lock.acquire("a");
    await assert.rejects(lock.acquire("b"), /held by a/);
    await held.release();
    await writeFile(join(root, "device.lock"), JSON.stringify({ owner: "dead", pid: 999_999_999 }));
    const reclaimed = await lock.acquire("c");
    assert.equal(await lock.holder(), "c");
    await reclaimed.release();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("the profile accepts fusedDecode tuning and refuses unknown or out-of-range values", () => {
  assert.deepEqual(engineProfileSchema.parse({ fusedDecode: {} }), { fusedDecode: {} });
  assert.ok(engineProfileSchema.parse({ fusedDecode: { headSimdgroups: 16, projectionSimdgroups: 1, projectionRows: 8, ffnSimdgroups: 4, ffnRows: 1 } }));
  for (const bad of [{ extra: 1 }, { headSimdgroups: 1 }, { headSimdgroups: 32 }, { projectionSimdgroups: 3 }, { projectionRows: 0 }, { projectionRows: 9 }, { ffnSimdgroups: 0 }, { ffnRows: 9 }]) {
    assert.throws(() => engineProfileSchema.parse({ fusedDecode: bad }), undefined, JSON.stringify(bad));
  }
  assert.throws(() => engineProfileSchema.parse({ fusedDecode: true }));
});

test("a fusedDecode candidate passes correctness only with kernels and fused steps", async () => {
  const f = await fixture((profile) => profile.fusedDecode ? { kernels: profile.fusedDecode && (profile.fusedDecode as Record<string, unknown>).ffnRows !== 2,
    fusedForwards: (profile.fusedDecode as Record<string, unknown>).ffnRows === 3 ? 0 : 30 } : {});
  try {
    const service = f.make();
    const { run } = await service.createRun({ ...f.request, budgets: { ...f.request.budgets, maxCandidates: 4 } });
    await service.evaluate(run.runId, "baseline");
    const good = await service.proposeCandidate(run.runId, proposal({ fusedDecode: {} }));
    const noKernels = await service.proposeCandidate(run.runId, proposal({ fusedDecode: { ffnRows: 2 } }));
    const noSteps = await service.proposeCandidate(run.runId, proposal({ fusedDecode: { ffnRows: 3 } }));
    const results = [];
    for (const c of [good, noKernels, noSteps]) results.push((await service.evaluate(run.runId, c.candidateId)).evaluation!);
    assert.equal(results[0]!.gates.correctness.passed, true);
    assert.match(results[0]!.gates.correctness.detail, /1 kernels, 30 fused steps/);
    assert.equal(results[1]!.gates.correctness.passed, false);
    assert.match(results[1]!.gates.correctness.detail, /no fused-decode kernels/);
    assert.equal(results[2]!.gates.correctness.passed, false);
    assert.match(results[2]!.gates.correctness.detail, /fusedForwards is 0/);
    assert.equal(results[0]!.eligible, true);
  } finally { await f.cleanup(); }
});

test("a kernel candidate's seal holds hashed kernel sources and serving refuses changed kernels", async () => {
  const f = await fixture((profile) => profile.fusedDecode ? { kernels: true } : {});
  try {
    const service = f.make();
    const { run } = await service.createRun(f.request);
    await service.evaluate(run.runId, "baseline");
    const candidate = await service.proposeCandidate(run.runId, proposal({ fusedDecode: {} }));
    await service.evaluate(run.runId, candidate.candidateId);
    const sealed = await service.seal(run.runId, candidate.candidateId);
    const kernel = sealed.files.find((file) => file.path === "kernels/fused_head.metal");
    assert.ok(kernel);
    assert.equal(kernel.sha256, sha(KERNEL_SOURCE));
    const packageDir = join(f.root, "store/runs", run.runId, "packages", candidate.candidateId);
    assert.equal(await readFile(join(packageDir, "kernels/fused_head.metal"), "utf8"), KERNEL_SOURCE);
    await assert.rejects(writeFile(join(packageDir, "kernels/fused_head.metal"), "x"), /EACCES|EPERM/);
    await service.select(run.runId, candidate.candidateId, "user");

    f.runtime.serveKernelSource = `${KERNEL_SOURCE}// changed\n`;
    await assert.rejects(service.serveSelected(run.runId), (error: EngineBuildError) => error.code === "kernel_mismatch");
    assert.equal(f.runtime.stopped, 1);
    assert.equal(await new EngineBuildDeviceLock(f.root).holder(), null);

    f.runtime.serveKernelSource = KERNEL_SOURCE;
    const served = await service.serveSelected(run.runId);
    assert.deepEqual(await served.stop(), { processTreeEnded: true });
    assert.equal(await new EngineBuildDeviceLock(f.root).holder(), null);
  } finally { await f.cleanup(); }
});
