// Run with: pnpm exec tsx --test tests/endpoint-pool-canary-circuit.row1546.test.ts
// Ledger row 1546, specs/ollama-endpoint-pools.md "Circuit and canary", through the real model
// adapter, the real Host request-auth resolver and the real pool owner:
// - scripted loopback endpoints with fake faults: an HTTP 500, a protocol failure (malformed stream),
//   a stalled stream (idle timeout), and a stream cut off after its first content (partial-stream
//   failure); one half-open trial; the canary's share; no replay on another endpoint; a client abort
//   that is not counted as an upstream failure;
// - real llama-server endpoints (two processes on 127.0.0.1 with a small GGUF on disk): the canary's
//   share, the canary's process killed (connection refused, rollback recommended), killed again in
//   the middle of a streamed answer (partial-stream failure), and recovery through one trial.
//   Skipped when llama-server or the model file is missing. Optional: ORVLET_ROW1546_GGUF (model
//   path), ORVLET_ROW1546_EVIDENCE (evidence JSON path).
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { resolve as resolvePath } from "node:path";
import test from "node:test";
import { ModelRetryBudget, runWithModelInvocationContext } from "../apps/orvlet-cli/packages/contracts/dist/index.js";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/runner.ts";
import { ApiKeyAccessConfig, createRegistryProviderConfig, ProviderApiConfig, ProviderConfig } from "../packages/provider/src/index.ts";
import { createProviderRequestAuthResolver } from "../packages/services/src/model-provider/providerRequestAuth.ts";
import { ProviderEndpointPoolState } from "../packages/services/src/model-provider/providerEndpointPool.v153Row1226.ts";
import {
  orvletProviderEndpointLeaseReleasedSchema,
  orvletProviderRuntimeHeadersRequestParamsSchema,
  type OrvletProviderEndpointLeaseReleased,
} from "../packages/shared/src/index.ts";

const MODEL = "pool-model";
const TIMEOUT_MS = 1_000;
// Varied words: a repeated phrase would trip the repetition guard instead.
const PARTIAL_TEXT = Array.from({ length: 70 }, (_, index) => `w${(index * 7_919) % 1_000}`).join(" ");
const REF_A = "provider:55555555-5555-4555-8555-555555555555";
const REF_B = "provider:66666666-6666-4666-8666-666666666666";
const LLAMA_SERVER = "/opt/homebrew/bin/llama-server";
const GGUF = process.env.ORVLET_ROW1546_GGUF?.trim() ||
  `${process.env.HOME}/.cache/huggingface/hub/models--Qwen--Qwen2.5-Coder-0.5B-Instruct-GGUF/snapshots/ebb2015119c907b064c512bf053e945850b5875f/qwen2.5-coder-0.5b-instruct-q8_0.gguf`;
const REAL_SKIP = existsSync(LLAMA_SERVER) && existsSync(GGUF) ? false : "needs /opt/homebrew/bin/llama-server and a small GGUF";

type Mode = { status: number; holdMs: number; partial: boolean; garbage: boolean; stall: boolean };
interface Fake { baseUrl: string; prompts: string[]; mode: Mode; server: Server }

async function startFake(): Promise<Fake> {
  const prompts: string[] = [];
  const mode: Mode = { status: 200, holdMs: 0, partial: false, garbage: false, stall: false };
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString() || "{}") as { messages?: Array<{ content?: string }> };
    prompts.push(String(body.messages?.at(-1)?.content ?? ""));
    if (mode.holdMs) await new Promise((done) => setTimeout(done, mode.holdMs));
    if (mode.status !== 200) {
      response.writeHead(mode.status, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "synthetic failure" } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const base = { id: "chatcmpl-row1546", model: MODEL, created: 1, object: "chat.completion.chunk" };
    if (mode.garbage) {
      response.end("data: {this is not json\n\n");
      return;
    }
    if (mode.stall) return; // headers sent, then nothing: the stream idle timeout ends it
    // More than the local think-tag parser holds back (256 characters), so it reaches the caller.
    response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: PARTIAL_TEXT }, finish_reason: null }] })}\n\n`);
    if (mode.partial) {
      setTimeout(() => response.socket?.destroy(), 50);
      return;
    }
    response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, prompts, mode, server };
}

/** The Host side: pool primary "a", member "b" as canary with `percent`, both keyless local endpoints. */
function host(aBaseUrl: string, bBaseUrl: string, percent: number, cooldownMs: number, keyless = false) {
  const providers: Record<string, unknown> = {
    a: { config: { access: { ...(keyless ? {} : { credentialRef: REF_A }), endpointPool: { providerIds: ["b"], canary: { providerId: "b", percent } } }, api: { type: "openai-chat-completions", baseUrl: aBaseUrl } } },
    b: { config: { access: keyless ? {} : { credentialRef: REF_B }, api: { type: "openai-chat-completions", baseUrl: bBaseUrl } } },
  };
  const pools = new ProviderEndpointPoolState(Date.now, undefined, cooldownMs);
  const models: Record<string, unknown> = { a: { config: { enabled: true } }, b: { config: { enabled: true } } };
  const assigned: Array<{ requestId: string; endpointId: string }> = [];
  const releases: OrvletProviderEndpointLeaseReleased[] = [];
  const resolve = createProviderRequestAuthResolver({
    start: async () => {},
    registry: {
      getProvider: (id: string) => providers[id],
      getModel: (providerId: string, modelId: string) => (modelId === MODEL ? models[providerId] : undefined),
    } as never,
    credentialStore: {
      load: async (ref: string) =>
        ref === REF_A ? JSON.stringify({ schemaVersion: 1, providerId: "a", apiKey: "synthetic-row1546-a" })
          : ref === REF_B ? JSON.stringify({ schemaVersion: 1, providerId: "b", apiKey: "synthetic-row1546-b" }) : null,
    },
    endpointPools: pools,
  });
  const workspace = { workspaceKey: "/qa", workspacePath: "/qa" };
  let counter = 0;
  const refreshRuntimeHeadersBeforeAttempt = async (input: {
    credentialBinding?: Record<string, unknown>;
    endpointLease?: { leaseId: string };
    providerId: string;
    modelId: string;
  }) => {
    const requestId = `r${counter++}`;
    const request = orvletProviderRuntimeHeadersRequestParamsSchema.parse({
      requestId, sessionId: "s", reason: "model-request", workspace,
      providerId: input.providerId, modelSelection: { providerId: input.providerId, modelId: input.modelId },
      ...(input.credentialBinding ? { credentialBinding: input.credentialBinding } : {}),
      ...(input.endpointLease ? { endpointLease: input.endpointLease } : {}),
    });
    const response = await resolve(request);
    if (!response.headersApplied) throw new Error(response.errorMessage ?? "no endpoint");
    if (response.endpointLease) assigned.push({ requestId, endpointId: response.endpointLease.endpointId });
    return response;
  };
  const releaseEndpointLease = async (input: { providerId: string; leaseId: string; outcome: string; retryAfterMs?: number }) => {
    const released = orvletProviderEndpointLeaseReleasedSchema.parse({ sessionId: "s", workspace, ...input });
    releases.push(released);
    pools.release({ poolId: released.providerId, leaseId: released.leaseId, outcome: released.outcome, ...(released.retryAfterMs === undefined ? {} : { retryAfterMs: released.retryAfterMs }) });
  };
  const canary = { endpointId: "b", percent };
  return {
    pools,
    assigned,
    releases,
    canary: () => pools.canaryStatus("a", canary),
    context: { refreshRuntimeHeadersBeforeAttempt, releaseEndpointLease },
  };
}

/** Adapter warnings (for example the repetition guard), kept for the evidence file. */
const adapterWarnings: string[] = [];
const warningLogger = {
  info: () => undefined,
  debug: () => undefined,
  error: (message: string) => adapterWarnings.push(message),
  warn: (message: string) => adapterWarnings.push(message),
  child: () => warningLogger,
} as never;

function createModel(baseUrl: string, responseTimeoutMs?: number, keyless = false) {
  const registry = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({ ...(keyless ? {} : { credentialRef: REF_A, hasApiKey: true }), endpointPool: { providerIds: ["b"], canary: { providerId: "b", percent: 50 } } } as never),
      api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl, ...(responseTimeoutMs ? { responseTimeoutMs } : {}) }),
    }),
  );
  if (!registry.ok) throw new Error(JSON.stringify(registry.issues));
  const adapter = new AiSdkModelAdapter({ env: {}, logger: warningLogger, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false } });
  return adapter.createModel({
    providerId: "a", modelId: MODEL, providerConfig: registry.config,
    modelConfig: {
      enabled: true,
      properties: { contextWindow: 2048, requiresMfjsToolSchema: false, inputFormat: { supportsText: true }, outputFormat: { supportsText: true }, supportsToolCall: false, supportsJsonSchemaOutput: false, supportsNativeWebSearch: false, supportsMidConversationSystem: true },
      optionSpecs: { maxOutputTokens: { max: 512, map: "{}" }, reasoningLevel: { values: ["default"], map: "{}" } },
    } as never,
    options: { maxOutputTokens: 48, reasoningLevel: "default" },
  });
}

async function send(model: ReturnType<typeof createModel>, context: Record<string, unknown>, prompt: string, options: { signal?: AbortSignal; onText?: () => void; maxOutputTokens?: number } = {}) {
  let text = "";
  let error: unknown;
  await runWithModelInvocationContext({ modelRetryBudget: ModelRetryBudget.Single, ...context } as never, async () => {
    try {
      for await (const event of model.streamText({ messages: [{ role: "user", content: prompt }], abortSignal: options.signal, ...(options.maxOutputTokens ? { options: { maxOutputTokens: options.maxOutputTokens } } : {}) } as never)) {
        const e = event as { type?: string; text?: string };
        if (process.env.ROW1546_DEBUG) console.log("EVENT", JSON.stringify(e).slice(0, 200));
        if (e.type === "text_delta") {
          text += e.text ?? "";
          options.onText?.();
        }
      }
    } catch (caught) {
      error = caught;
      if (process.env.ROW1546_DEBUG) console.log("ERROR", String(caught), String((caught as {cause?: unknown}).cause));
    }
  });
  return { text, error };
}

const close = (...servers: Fake[]) => {
  for (const fake of servers) {
    fake.server.closeAllConnections();
    fake.server.close();
  }
};

test("fake faults: HTTP 500, malformed stream and a stalled stream each open the canary's circuit once, with no replay", { timeout: 60_000 }, async () => {
  const a = await startFake();
  const b = await startFake();
  try {
    for (const [fault, apply] of [
      ["http-500", (mode: Mode) => { mode.status = 500; }],
      ["protocol", (mode: Mode) => { mode.garbage = true; }],
      ["timeout", (mode: Mode) => { mode.stall = true; }],
    ] as const) {
      const h = host(a.baseUrl, b.baseUrl, 50, 60_000);
      const model = createModel(a.baseUrl, TIMEOUT_MS);
      Object.assign(b.mode, { status: 200, garbage: false, stall: false, partial: false });
      apply(b.mode);
      const before = { a: a.prompts.length, b: b.prompts.length };
      const run = await send(model, h.context, `${fault} request`);
      assert.ok(run.error, `${fault}: the request fails`);
      assert.deepEqual(h.assigned.map((entry) => entry.endpointId), ["b"], `${fault}: the canary took the first request`);
      assert.equal(b.prompts.length - before.b, 1, `${fault}: sent once`);
      assert.equal(a.prompts.length - before.a, 0, `${fault}: not replayed on the primary`);
      assert.equal(h.releases.length, 1);
      assert.equal(h.pools.circuit("a", "b"), "open", `${fault}: the canary is paused`);
      assert.equal(h.canary()?.rollbackRecommended, true, `${fault}: rollback recommended`);
      // While open, every new request goes to the primary.
      Object.assign(b.mode, { status: 200, garbage: false, stall: false });
      const next = await send(model, h.context, `${fault} after`);
      assert.equal(next.error, undefined, String(next.error));
      assert.deepEqual(h.assigned.map((entry) => entry.endpointId), ["b", "a"]);
    }
  } finally {
    close(a, b);
  }
});

test("a stream cut off after content is a partial-stream failure; a client abort is a cancellation", { timeout: 30_000 }, async () => {
  const a = await startFake();
  const b = await startFake();
  try {
    const h = host(a.baseUrl, b.baseUrl, 50, 60_000);
    const model = createModel(a.baseUrl);
    b.mode.partial = true;
    const cut = await send(model, h.context, "cut off");
    assert.ok(cut.error, "the cut-off stream fails");
    assert.ok(cut.text.length > 0, "content was delivered before the failure");
    assert.deepEqual(h.releases.map((release) => release.outcome), ["partial-stream-failure"]);
    assert.equal(a.prompts.length, 0, "the incomplete turn is not replayed on the primary");
    assert.equal(h.canary()?.partialStreamFailures, 1);
    // A user abort on the primary: cancelled, the primary stays closed.
    a.mode.holdMs = 3_000;
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const aborted = await send(model, h.context, "abort me", { signal: controller.signal });
    assert.ok(aborted.error);
    assert.equal(h.releases.at(-1)!.outcome, "cancelled");
    assert.equal(h.pools.circuit("a", "a"), "closed");
  } finally {
    close(a, b);
  }
});

test("after the cooldown exactly one trial reaches the failed endpoint; its success closes the circuit", { timeout: 30_000 }, async () => {
  const a = await startFake();
  const b = await startFake();
  try {
    const h = host(a.baseUrl, b.baseUrl, 50, 300);
    const model = createModel(a.baseUrl);
    b.mode.status = 500;
    await send(model, h.context, "fail");
    assert.equal(h.pools.circuit("a", "b"), "open");
    b.mode.status = 200;
    await new Promise((done) => setTimeout(done, 350));
    assert.equal(h.pools.circuit("a", "b"), "half-open");
    b.mode.holdMs = 1_000;
    // Send until the half-open canary takes its one trial, then more while it runs.
    const pending: Array<Promise<unknown>> = [];
    for (let index = 0; index < 6; index += 1) {
      pending.push(send(model, h.context, `request ${index}`));
      await new Promise((done) => setTimeout(done, 60));
    }
    await Promise.all(pending);
    assert.equal(b.prompts.length, 2, `one trial only: ${JSON.stringify(b.prompts)}`);
    assert.equal(a.prompts.length, 5);
    assert.equal(h.pools.circuit("a", "b"), "closed");
  } finally {
    close(a, b);
  }
});

test("a keyless primary (a local Ollama-style endpoint) still routes through its pool and canary", { timeout: 30_000 }, async () => {
  const a = await startFake();
  const b = await startFake();
  try {
    const h = host(a.baseUrl, b.baseUrl, 50, 60_000, true);
    const model = createModel(a.baseUrl, undefined, true);
    for (const prompt of ["one", "two", "three", "four"]) {
      const run = await send(model, h.context, prompt);
      assert.equal(run.error, undefined, String(run.error));
    }
    assert.deepEqual(h.assigned.map((entry) => entry.endpointId).sort(), ["a", "a", "b", "b"]);
    assert.equal(b.prompts.length, 2, "the canary served its share without any credential");
    assert.equal(h.canary()?.succeeded, 2);
  } finally {
    close(a, b);
  }
});

// ---- Real llama-server endpoints ----

async function freePort(): Promise<number> {
  const server = createNetServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

interface Llama { port: number; baseUrl: string; child: ChildProcess; log: () => string }

async function startLlama(port: number, slow = false): Promise<Llama> {
  // `slow`: CPU only on one thread, so a long answer is still being generated when the process is
  // killed. On the GPU the whole answer can reach the client's socket buffer before the kill lands,
  // and the stream then ends normally (a race seen on a busy machine).
  const placement = slow ? ["-ngl", "0", "-t", "1", "-tb", "1"] : ["-ngl", "99"];
  const child = spawn(LLAMA_SERVER, ["-m", GGUF, "--host", "127.0.0.1", "--port", String(port), "-c", "2048", "-np", "2", "--alias", MODEL, ...placement], { stdio: ["ignore", "pipe", "pipe"], detached: true });
  let output = "";
  child.stdout?.on("data", (bytes: Buffer) => { output = `${output}${bytes}`.slice(-8_000); });
  child.stderr?.on("data", (bytes: Buffer) => { output = `${output}${bytes}`.slice(-8_000); });
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const started = Date.now();
  while (Date.now() - started < 120_000) {
    if (child.exitCode !== null) throw new Error(`llama-server exited: ${output}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) return { port, baseUrl, child, log: () => output };
    } catch {
      // not listening yet
    }
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error(`llama-server did not become healthy: ${output}`);
}

async function stopLlama(llama: Llama | undefined, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
  if (!llama || llama.child.exitCode !== null || llama.child.signalCode !== null) return;
  const exited = once(llama.child, "exit");
  try {
    process.kill(-llama.child.pid!, signal);
  } catch {
    llama.child.kill(signal);
  }
  let grace: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([exited, new Promise((done) => (grace = setTimeout(done, 10_000)))]);
  clearTimeout(grace);
  if (llama.child.exitCode === null && llama.child.signalCode === null) {
    try { process.kill(-llama.child.pid!, "SIGKILL"); } catch { llama.child.kill("SIGKILL"); }
    await exited;
  }
}

test("real llama-server endpoints: canary share, a killed canary, a stream killed mid-answer, and one-trial recovery", { skip: REAL_SKIP, timeout: 600_000 }, async () => {
  const portA = await freePort();
  const portB = await freePort();
  let a: Llama | undefined;
  let b: Llama | undefined;
  const evidence: Record<string, unknown> = { row: 1546, gguf: GGUF.split("/").at(-1), llamaServer: LLAMA_SERVER, startedAt: new Date().toISOString() };
  try {
    a = await startLlama(portA);
    b = await startLlama(portB);
    const h = host(a.baseUrl, b.baseUrl, 50, 1_500);
    const model = createModel(a.baseUrl);

    // 1. Share: four requests, two on the canary, each answered by a real model.
    const answers: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      const run = await send(model, h.context, `Say the word ${["apple", "river", "stone", "cloud"][index]}.`);
      assert.equal(run.error, undefined, String(run.error));
      answers.push(run.text);
    }
    // A tiny model may answer one prompt with only whitespace; the endpoints did answer.
    assert.ok(answers.some((text) => text.trim().length > 0), `real answers: ${JSON.stringify(answers)}`);
    assert.deepEqual(h.assigned.map((entry) => entry.endpointId).sort(), ["a", "a", "b", "b"]);
    const shared = h.canary()!;
    assert.equal(shared.admitted, 2);
    assert.equal(shared.succeeded, 2);
    assert.equal(shared.baseUrl, b.baseUrl, "exact backend identity");
    evidence.share = { assigned: h.assigned.map((entry) => entry.endpointId), canary: shared };

    // 2. The canary's process is gone: the canary-turn request fails (connection refused), once.
    await stopLlama(b, "SIGKILL");
    const refusedBefore = h.assigned.length;
    let refused: Awaited<ReturnType<typeof send>> | undefined;
    for (let index = 0; index < 4 && !refused; index += 1) {
      const run = await send(model, h.context, "Say yes.");
      if (h.assigned.at(-1)!.endpointId === "b") refused = run;
      else assert.equal(run.error, undefined, String(run.error));
    }
    assert.ok(refused?.error, "the request on the dead canary fails");
    assert.equal(h.releases.at(-1)!.outcome, "transient-failure");
    assert.equal(h.pools.circuit("a", "b"), "open");
    assert.equal(h.canary()!.rollbackRecommended, true);
    evidence.killed = { assignedAfter: h.assigned.slice(refusedBefore).map((entry) => entry.endpointId), canary: h.canary() };

    // 3. Restarted canary, cooldown over: the one trial is a long answer killed mid-stream.
    b = await startLlama(portB, true);
    await new Promise((done) => setTimeout(done, 1_600));
    assert.equal(h.pools.circuit("a", "b"), "half-open");
    // The canary's process is killed as soon as its answer's first content reaches the caller. A
    // tiny model sometimes answers in fewer than 256 characters, which the local think-tag parser
    // delivers only at the end of the stream: then the kill lands after a complete answer and the
    // attempt is inconclusive (counted as a success). The canary is restarted and the next canary
    // turn tries again.
    let trial: Awaited<ReturnType<typeof send>> | undefined;
    const inconclusive: number[] = [];
    for (let index = 0; index < 12 && !trial; index += 1) {
      let killed = false;
      const target = b;
      const run = await send(model, h.context, "Write a long story, at least 300 words, about a lighthouse keeper and a storm.", {
        maxOutputTokens: 500,
        onText: () => {
          if (killed || h.assigned.at(-1)?.endpointId !== "b") return;
          killed = true;
          void stopLlama(target, "SIGKILL");
        },
      });
      if (killed && run.error) {
        trial = run;
        break;
      }
      assert.equal(run.error, undefined, String(run.error));
      if (killed) {
        inconclusive.push(run.text.length);
        await stopLlama(target);
        b = await startLlama(portB, true);
      }
    }
    evidence.inconclusiveTrials = inconclusive;
    assert.ok(trial, `a request on the canary was cut off mid-answer (inconclusive attempts: ${JSON.stringify(inconclusive)})`);
    assert.equal(h.assigned.at(-1)!.endpointId, "b", "the cut-off request was the canary's");
    assert.ok(trial!.text.length > 0, "content arrived before the process died");
    assert.ok(trial!.error, `the cut-off answer fails (the answer had ${trial!.text.length} characters when the process was killed; adapter warnings: ${JSON.stringify(adapterWarnings)})`);
    assert.equal(h.releases.at(-1)!.outcome, "partial-stream-failure");
    assert.equal(h.pools.circuit("a", "b"), "open", "the partial-stream failure opens the circuit");
    evidence.partial = { warnings: [...adapterWarnings], textChars: trial!.text.length, outcome: h.releases.at(-1)!.outcome, canary: h.canary() };

    // 4. Restarted again; after the (doubled) cooldown one trial succeeds and closes the circuit.
    b = await startLlama(portB);
    await new Promise((done) => setTimeout(done, 3_100));
    assert.equal(h.pools.circuit("a", "b"), "half-open");
    let recovered = false;
    for (let index = 0; index < 4 && !recovered; index += 1) {
      const run = await send(model, h.context, "Say done.");
      assert.equal(run.error, undefined, String(run.error));
      recovered = h.assigned.at(-1)!.endpointId === "b";
    }
    assert.ok(recovered, "the trial reached the canary");
    assert.equal(h.pools.circuit("a", "b"), "closed");
    const final = h.canary()!;
    evidence.recovered = { canary: final };
    // Every request was assigned once: no request was re-placed on another endpoint.
    assert.equal(new Set(h.releases.map((release) => release.leaseId)).size, h.releases.length);
    evidence.releases = h.releases.map((release) => release.outcome);
    evidence.assigned = h.assigned.map((entry) => entry.endpointId);
  } finally {
    await stopLlama(a);
    await stopLlama(b);
    evidence.finishedAt = new Date().toISOString();
    const path = process.env.ORVLET_ROW1546_EVIDENCE;
    if (path) {
      await mkdir(resolvePath(path, ".."), { recursive: true });
      await writeFile(path, `${JSON.stringify(evidence, null, 2)}\n`);
    }
  }
});
