// Run with: pnpm exec tsx --test tests/engine-build-host-row1627.test.ts
// Row 1627 (specs/agent-built-inference-engines.md, "Local Host service, window and agent tool"): the
// Host facade the window and the agent's EngineBuild tool use, over the real file store, checkpoint
// hashing and device lock, with a scripted engine runtime and a scripted chat endpoint.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EngineBuildService } from "../packages/services/src/engine-builds/app/engineBuildService.ts";
import type { EngineBuildMeasureRequest, EngineBuildRuntimePort } from "../packages/services/src/engine-builds/app/ports.ts";
import { EngineBuildDeviceLock } from "../packages/services/src/engine-builds/adapters/engineBuildDeviceLock.ts";
import { EngineBuildFileStore } from "../packages/services/src/engine-builds/adapters/engineBuildFileStore.ts";
import { EngineBuildInspector } from "../packages/services/src/engine-builds/adapters/engineBuildInspector.ts";
import { createEngineBuildHost } from "../packages/services/src/engine-builds/adapters/engineBuildHost.ts";
import type { EngineBuildMeasurement } from "../packages/services/src/engine-builds/domain/engineBuildModel.ts";
import type { EngineBuildHostResult, EngineBuildRunView } from "../packages/shared/src/engine-builds-host.ts";

const REFERENCE = "Red, green and blue.";

class ScriptedInspector extends EngineBuildInspector {
  override async inspectTarget(engineBinary: string) {
    return { chip: "Test M-series", osVersion: "macOS 27.0 (test)", physicalMemoryBytes: 64 * 2 ** 30,
      engine: { path: engineBinary, sha256: await this.sha256File(engineBinary), version: "orvlet-engine test" }, toolchain: "test" };
  }
  override async physicalLimits(_engineBinary: string, weightBytes: number) {
    return { memoryBandwidthBytesPerSecond: 400e9, bandwidthSource: "test", weightBytes, decodeCeilingTokensPerSecond: 400e9 / weightBytes };
  }
}

class ScriptedRuntime implements EngineBuildRuntimePort {
  stops = 0;
  constructor(private readonly hangWhen: (profile: Record<string, unknown>) => boolean = () => false) {}
  async measure(request: EngineBuildMeasureRequest) {
    if (this.hangWhen(request.profile)) {
      await new Promise<void>((_done, fail) => request.signal.addEventListener("abort", () => fail(Object.assign(new Error("aborted"), { processTreeEnded: true })), { once: true }));
    }
    const measurement: EngineBuildMeasurement = { loadSeconds: 0.2, peakMemoryBytes: 1e9, footprintBytes: 1.2e9,
      workloads: request.workloads.map((workload) => ({ workloadId: workload.id, warmups: workload.warmups,
        samples: Array.from({ length: workload.repetitions }, () => ({ text: REFERENCE, outputTokens: 6, promptTokens: 12, ttftMs: 20,
          totalMs: 100, serverPrefillTokensPerSecond: 800, serverDecodeTokensPerSecond: request.profile.compiledGraphs ? 120 : 100, finishReason: "stop" })) })) };
    return { measurement, processTreeEnded: true };
  }
  async serve() {
    return { baseUrl: "http://127.0.0.1:9/v1", token: "secret-token", modelId: "served-model", stop: async () => { this.stops += 1; return { processTreeEnded: true }; } };
  }
}

async function setup(runtime = new ScriptedRuntime()) {
  const root = await mkdtemp(join(tmpdir(), "engine-build-host-"));
  const model = join(root, "model");
  await mkdir(model);
  await writeFile(join(model, "config.json"), JSON.stringify({ model_type: "qwen3", num_hidden_layers: 2, hidden_size: 64, vocab_size: 1000 }));
  await writeFile(join(model, "tokenizer_config.json"), JSON.stringify({ chat_template: "{{ messages }}", eos_token: "<|im_end|>" }));
  await writeFile(join(model, "model.safetensors"), Buffer.alloc(2048, 3));
  const engine = join(root, "orvlet-engine");
  await writeFile(engine, "#!/bin/sh\necho test\n");
  const chats: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
  const fetchStub = (async (url: string, init: { headers: Record<string, string>; body: string }) => {
    chats.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ choices: [{ message: { content: "Blue." }, finish_reason: "stop" }] }), { status: 200 });
  }) as unknown as typeof fetch;
  const makeHost = (extra: Partial<Parameters<typeof createEngineBuildHost>[0]> = {}) => {
    const service = new EngineBuildService({ store: new EngineBuildFileStore(join(root, "store")), inspector: new ScriptedInspector(), runtime,
      lock: new EngineBuildDeviceLock(root), clock: { now: () => new Date(), newId: (prefix) => `${prefix}-${Math.random().toString(16).slice(2, 14)}`,
        sha256: (text) => createHash("sha256").update(text).digest("hex") } });
    return createEngineBuildHost({ engineBinary: engine, service: async () => service, fetch: fetchStub, ...extra });
  };
  return { root, model, engine, chats, runtime, makeHost, cleanup: async () => {
    const { execFile } = await import("node:child_process");
    await new Promise<void>((done) => execFile("/bin/chmod", ["-R", "u+w", root], () => done()));
    await rm(root, { recursive: true, force: true });
  } };
}

const runOf = (result: EngineBuildHostResult): EngineBuildRunView => {
  assert.ok("run" in result, JSON.stringify(result));
  return result.run;
};

async function settle(host: ReturnType<typeof createEngineBuildHost>, runId: string): Promise<EngineBuildRunView> {
  for (let index = 0; index < 200; index += 1) {
    const run = runOf(await host.handle({ op: "getRun", runId }));
    if (!run.evaluating) return run;
    await new Promise((done) => setTimeout(done, 10));
  }
  throw new Error("evaluation did not settle");
}

const WORKSPACE = { workspacePath: "/tmp/project", workspaceIdentity: "  local:project  " };
const AGENT = { agentName: "orvlet.fixture-model", workspacePath: "/tmp/project", workspaceIdentity: "local:project" };

test("without the bundled engine the window is told why and nothing starts", async () => {
  const host = createEngineBuildHost({ service: async () => ({ unavailable: "Engine builds need the bundled Orvlet Engine." }) });
  assert.deepEqual(await host.handle({ op: "listRuns" }), { op: "listRuns", available: false, reason: "Engine builds need the bundled Orvlet Engine.", runs: [] });
  await assert.rejects(host.handle({ op: "getRun", runId: "run-x" }), /bundled Orvlet Engine/u);
});

test("the window creates and evaluates; the agent proposes and evaluates as itself; only the user selects, serves and chats", async () => {
  const env = await setup();
  try {
    const host = env.makeHost();
    await assert.rejects(host.handle({ op: "createRun", modelPath: env.model }), /workspacePath/u, "requests are validated");
    const created = runOf(await host.handle({ op: "createRun", ...WORKSPACE, modelPath: env.model }));
    assert.equal(created.candidates.length, 1);
    assert.equal(created.candidates[0]!.kind, "baseline");
    assert.equal(created.workloads.length, 2, "the window's default frozen workloads");
    runOf(await host.handle({ op: "evaluate", runId: created.runId, candidateId: "baseline" }));
    const baselineDone = await settle(host, created.runId);
    assert.equal(baselineDone.candidates[0]!.attempt, "passed");
    assert.equal(baselineDone.candidates[0]!.eligible, true);

    // The agent: status, propose (recorded as its own author) and evaluate (waits for the attempt).
    assert.match(await host.agent({ action: "status" }, AGENT), new RegExp(created.runId, "u"));
    const proposed = await host.agent({ action: "propose_candidate", runId: created.runId,
      proposal: { rationale: "Compiled decode graphs remove per-token graph construction.", profile: { contextTokens: 4096, compiledGraphs: true }, techniques: ["compiled-graphs"] } }, AGENT);
    const candidateId = /Proposed (\S+)/u.exec(proposed)![1]!;
    let run = runOf(await host.handle({ op: "getRun", runId: created.runId }));
    assert.equal(run.candidates.find((item) => item.candidateId === candidateId)?.author, "agent:orvlet.fixture-model");
    const evaluated = await host.agent({ action: "evaluate", runId: created.runId, candidateId }, AGENT);
    assert.match(evaluated, /eligible true/u);
    assert.match(evaluated, /Only the user can select, serve, stop or resume/u);
    await assert.rejects(host.agent({ action: "select", runId: created.runId, candidateId }, AGENT), /Invalid|invalid_union|action/iu, "the agent cannot select");
    await assert.rejects(host.agent({ action: "status", runId: created.runId }, { ...AGENT, workspaceIdentity: "local:other" }), /another workspace/u);

    // The user: unsealed and ineligible candidates cannot be selected; seal, select, serve, chat, stop serving.
    await assert.rejects(host.handle({ op: "select", runId: created.runId, candidateId }), /sealed/u);
    run = runOf(await host.handle({ op: "seal", runId: created.runId, candidateId }));
    assert.equal(run.candidates.find((item) => item.candidateId === candidateId)?.sealed, true);
    run = runOf(await host.handle({ op: "select", runId: created.runId, candidateId }));
    assert.equal(run.selection?.candidateId, candidateId);
    run = runOf(await host.handle({ op: "serve", runId: created.runId }));
    assert.deepEqual(run.serving, { candidateId, baseUrl: "http://127.0.0.1:9/v1", modelId: "served-model" });
    assert.ok(!JSON.stringify(run).includes("secret-token"), "the bearer token never leaves the Host");
    await assert.rejects(host.handle({ op: "evaluate", runId: created.runId, candidateId: "baseline" }), /served/u);
    const chat = await host.handle({ op: "chat", runId: created.runId, prompt: "One color?" });
    assert.equal(chat.op === "chat" && chat.text, "Blue.");
    assert.equal(env.chats[0]!.url, "http://127.0.0.1:9/v1/chat/completions");
    assert.equal(env.chats[0]!.headers.authorization, "Bearer secret-token");
    run = runOf(await host.handle({ op: "stopServing", runId: created.runId }));
    assert.equal(run.serving, undefined);
    assert.equal(env.runtime.stops, 1);
    assert.equal(await new EngineBuildDeviceLock(env.root).holder(), null, "stopping releases the device");

    // Stop and resume, then a new Host over the same storage (an app restart) shows the same run.
    runOf(await host.handle({ op: "stop", runId: created.runId, reason: "Enough for today." }));
    run = runOf(await host.handle({ op: "resume", runId: created.runId, reason: "Next session." }));
    assert.equal(run.segments.length, 2);
    const restarted = env.makeHost();
    const listed = await restarted.handle({ op: "listRuns" });
    assert.ok(listed.op === "listRuns" && listed.runs.some((item) => item.runId === created.runId && item.selectedCandidateId === candidateId));
    const after = runOf(await restarted.handle({ op: "getRun", runId: created.runId }));
    assert.equal(after.candidates.length, 2);
    assert.equal(after.serving, undefined, "serving does not survive the Host process");
  } finally {
    await env.cleanup();
  }
});

test("cancelling the agent's evaluate cancels the running attempt", async () => {
  const env = await setup(new ScriptedRuntime((profile) => profile.kvBits === 8));
  try {
    const host = env.makeHost();
    const created = runOf(await host.handle({ op: "createRun", ...WORKSPACE, modelPath: env.model }));
    runOf(await host.handle({ op: "evaluate", runId: created.runId, candidateId: "baseline" }));
    await settle(host, created.runId);
    const proposed = await host.agent({ action: "propose_candidate", runId: created.runId,
      proposal: { rationale: "8-bit KV cache.", profile: { contextTokens: 4096, kvBits: 8 } } }, AGENT);
    const candidateId = /Proposed (\S+)/u.exec(proposed)![1]!;
    const controller = new AbortController();
    const waiting = host.agent({ action: "evaluate", runId: created.runId, candidateId }, { ...AGENT, signal: controller.signal });
    await new Promise((done) => setTimeout(done, 50));
    assert.equal(runOf(await host.handle({ op: "getRun", runId: created.runId })).evaluating?.candidateId, candidateId);
    controller.abort();
    const text = await waiting;
    assert.match(text, new RegExp(`${candidateId} .*: cancelled`, "u"));
    assert.equal(await new EngineBuildDeviceLock(env.root).holder(), null);
  } finally {
    await env.cleanup();
  }
});

test("Use as model provider registers the served package and a later serve updates the same provider", async () => {
  const env = await setup();
  try {
    const registered: Array<{ providerName: string; baseUrl: string; apiKey: string; modelId: string; createIfMissing: boolean }> = [];
    const known = new Map<string, string>();
    const host = env.makeHost({
      providers: {
        async register(input) {
          registered.push(input);
          if (!known.has(input.providerName)) {
            if (!input.createIfMissing) return null;
            known.set(input.providerName, `provider-${known.size + 1}`);
          }
          return { providerId: known.get(input.providerName)! };
        },
        async find(providerName) {
          return known.has(providerName) ? { providerId: known.get(providerName)! } : null;
        },
      },
    });
    const created = runOf(await host.handle({ op: "createRun", ...WORKSPACE, modelPath: env.model }));
    runOf(await host.handle({ op: "evaluate", runId: created.runId, candidateId: "baseline" }));
    await settle(host, created.runId);
    runOf(await host.handle({ op: "seal", runId: created.runId, candidateId: "baseline" }));
    runOf(await host.handle({ op: "select", runId: created.runId, candidateId: "baseline" }));
    await assert.rejects(host.handle({ op: "useAsProvider", runId: created.runId }), /Serve the selected candidate/u);
    runOf(await host.handle({ op: "serve", runId: created.runId }));
    assert.equal(registered.length, 1, "serving alone creates no provider");
    assert.equal(registered[0]!.createIfMissing, false);
    let run = runOf(await host.handle({ op: "useAsProvider", runId: created.runId }));
    const providerName = `Engine build ${created.runId.slice(0, 12)}`;
    assert.deepEqual(registered[1], { providerName, baseUrl: "http://127.0.0.1:9/v1", apiKey: "secret-token", modelId: "served-model", contextTokens: 4096, createIfMissing: true });
    assert.deepEqual(run.provider, { providerId: "provider-1", providerName });
    assert.ok(!JSON.stringify(run).includes("secret-token"), "the view never carries the token");
    runOf(await host.handle({ op: "stopServing", runId: created.runId }));
    run = runOf(await host.handle({ op: "serve", runId: created.runId }));
    assert.equal(registered.at(-1)!.createIfMissing, false);
    assert.equal(run.provider?.providerId, "provider-1", "the same provider follows the new endpoint");
    runOf(await host.handle({ op: "stopServing", runId: created.runId }));
  } finally {
    await env.cleanup();
  }
});
