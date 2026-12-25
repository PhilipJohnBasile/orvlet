// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Run with (opt-in; a REAL model answers, nothing is downloaded):
//   ORVLET_ENGINE_TEST_MODEL_HOME=<home with the cached model> [ORVLET_ENGINE_EXECUTABLE=<orvlet-engine>]
//   [ORVLET_SUBAGENT_BATCHING_MODEL=mlx-community/Qwen3-4B-Instruct-2507-4bit] [ORVLET_SUBAGENT_BATCHING_RECEIPT=<receipt.json>]
//   pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/subagent-batching-real-model.test.ts
// specs/orvlet-engine-mlx-continuous-batching-v153-row-1120.md, "Concurrent agent tasks": the real
// protocol agent launches parallel subagents against the real engine loaded with `parallel: 3`. The
// receipt counts overlapping model requests at a loopback relay and the engine's own multi-row
// forwards. Overlapping HTTP requests alone are not counted as batching; the engine's shared-forward
// counter must rise while two or more agent requests are in flight.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { FULL_PROMPT_CONTEXT_WINDOW_MIN, resolvePromptProfile } from "@orvlet/provider";
import { startOrvletEngineProcess } from "../../../../../packages/desktop/src/main/orvletEngineProcess.ts";
import { startQualificationAgent } from "./interactive-answers-qualification-runner.ts";

const env = process.env;
const repo = resolve(import.meta.dirname, "../../../../..");
const engineHome = env.ORVLET_ENGINE_TEST_MODEL_HOME;
const engineExecutable =
  env.ORVLET_ENGINE_EXECUTABLE ?? join(repo, "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");
const requestedModel = env.ORVLET_SUBAGENT_BATCHING_MODEL ?? "mlx-community/Qwen3-4B-Instruct-2507-4bit";
const SLOTS = 3;
// The Agent tool is part of the Full prompt, and Full needs a known window of at least 65,536 tokens
// (specs/provider-neutral-models.md "Prompt size"); a smaller window resolves to Compact, which offers
// no Agent tool. The engine loads the model at exactly this window and the agent is told the same
// window, so the model must really support it: Qwen3-4B-Instruct-2507 is trained for 262,144 tokens.
// (Qwen3-8B's 40,960-token window cannot run this test.)
const CONTEXT = FULL_PROMPT_CONTEXT_WINDOW_MIN;

interface Batching {
  slots: number;
  running: number;
  peak: number;
  steps: number;
  sharedSteps: number;
  decodeRows?: number;
}

interface CountingRelay {
  port: number;
  /** Chat completion requests forwarded, with start/end times in ms since the relay started. */
  chats: Array<{ start: number; end: number | null; status: number | null; error?: string }>;
  maxInFlight: number;
  /** Tool names offered to the model across all chat requests. */
  toolsOffered: Set<string>;
  close(): Promise<void>;
}

/** Forwards to the engine unchanged, adding the engine token, and records chat-request overlap. */
async function startCountingRelay(upstream: URL, token: string): Promise<CountingRelay> {
  const origin = performance.now();
  const relay: CountingRelay = { port: 0, chats: [], maxInFlight: 0, toolsOffered: new Set(), close: async () => undefined };
  let inFlight = 0;
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const isChat = String(req.url).includes("/chat/completions");
      const entry: CountingRelay["chats"][number] = { start: performance.now() - origin, end: null, status: null };
      if (isChat) {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { tools?: Array<{ function?: { name?: string } }> };
          for (const tool of body.tools ?? []) if (tool.function?.name) relay.toolsOffered.add(tool.function.name);
        } catch {
          // The body is forwarded unchanged either way.
        }
        relay.chats.push(entry);
        inFlight++;
        relay.maxInFlight = Math.max(relay.maxInFlight, inFlight);
      }
      let finished = false;
      const finish = (status: number | null) => {
        if (!isChat || finished) return;
        finished = true;
        inFlight--;
        entry.end = performance.now() - origin;
        entry.status = status;
      };
      const path = `/v1${String(req.url).replace(/^\/v1(?=\/|$)/u, "")}`;
      const headers = { ...req.headers, host: upstream.host, authorization: `Bearer ${token}` };
      const forward = httpRequest(
        { host: upstream.hostname, port: upstream.port, path, method: req.method, headers },
        (reply) => {
          res.writeHead(reply.statusCode ?? 502, reply.headers);
          if (isChat && (reply.statusCode ?? 502) >= 400) {
            // Keep the start of an error body for the receipt; the response is still forwarded unchanged.
            let text = "";
            reply.on("data", (chunk: Buffer) => {
              if (text.length < 600) text += chunk.toString("utf8");
            });
            reply.on("end", () => (entry.error = text.slice(0, 600)));
          }
          reply.pipe(res);
          reply.on("end", () => finish(reply.statusCode ?? null));
          reply.on("error", () => finish(null));
        },
      );
      forward.on("error", () => {
        finish(null);
        if (res.headersSent) res.destroy();
        else res.writeHead(502).end();
      });
      res.on("close", () => finish(entry.status));
      forward.end(Buffer.concat(chunks));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  relay.port = (server.address() as AddressInfo).port;
  relay.close = () =>
    new Promise<void>((done) => {
      server.closeAllConnections();
      server.close(() => done());
    });
  return relay;
}

const PROMPT = [
  "Launch exactly three subagents at the same time by calling the Agent tool three times in this one reply.",
  "Do not do the work yourself and do not call any other tool.",
  'Subagent 1 (description "capital"): "What is the capital of France? Answer in one short sentence."',
  'Subagent 2 (description "arithmetic"): "What is 17 multiplied by 3? Answer with the number."',
  'Subagent 3 (description "ocean"): "Name the largest ocean on Earth in one short sentence."',
  "When all three have answered, report their three answers as a list.",
].join("\n");

function skipReason(): string | false {
  if (!engineHome) return "set ORVLET_ENGINE_TEST_MODEL_HOME";
  return existsSync(engineExecutable) ? false : `no engine at ${engineExecutable}`;
}

test("parallel subagents of a real agent share engine batch forwards", { skip: skipReason(), timeout: 30 * 60_000 }, async (t) => {
  const teardown: Array<() => Promise<unknown>> = [];
  t.after(async () => {
    for (const step of teardown.reverse()) await step().catch(() => undefined);
  });
  const state = await mkdtemp(join(tmpdir(), "orvlet-subagent-batching-"));
  teardown.push(() => rm(state, { recursive: true, force: true }));
  const token = randomBytes(32).toString("hex");
  const engine = await startOrvletEngineProcess({
    executablePath: engineExecutable,
    token,
    engineOptions: { home: engineHome!, stateDirectory: state, promptReuse: false, idleUnloadSeconds: 0 },
    logger: { info() {}, warn() {} },
    startTimeoutMs: 30_000,
  });
  teardown.push(() => engine.stop());
  const models = (await engine.request("listModels")) as { id: string; format?: string }[];
  const model = models.find((candidate) => candidate.id === requestedModel || candidate.id.startsWith(`${requestedModel}/`))?.id;
  assert.ok(model, `cached model ${requestedModel} is required; nothing is downloaded`);
  assert.equal(
    resolvePromptProfile({ preference: "full", contextWindow: CONTEXT }),
    "full",
    "the agent's window holds the Full prompt, which offers the Agent tool",
  );
  await engine.request("load", { model, parallel: SLOTS, contextTokens: CONTEXT });
  type Status = {
    batching?: Batching | null;
    memory?: { reservedBytes?: number };
    model?: { contextTokens?: number; trainedContextTokens?: number } | null;
  };
  const statusOf = async () => (await engine.request("status")) as Status;
  const loaded = (await statusOf()).model;
  // The window the agent is told is the window the engine really loaded, within the model's trained window.
  assert.equal(loaded?.contextTokens, CONTEXT, "the engine loaded the window the agent is told");
  assert.ok((loaded?.trainedContextTokens ?? 0) >= CONTEXT, `the model is trained for the window: ${loaded?.trainedContextTokens}`);
  const batchingOf = async () => (await statusOf()).batching ?? null;
  const before = await batchingOf();
  const reservedBaseline = (await statusOf()).memory?.reservedBytes ?? null;
  assert.equal(before?.slots, SLOTS, "the engine reports the loaded shared-batch capacity");

  const relay = await startCountingRelay(new URL(`http://127.0.0.1:${engine.port}/v1`), token);
  teardown.push(() => relay.close());

  // Engine samples while the agent runs: the running row count and shared-forward counter, paired
  // with how many agent requests were in flight at the relay at that moment.
  const samples: Array<{ ms: number; inFlight: number; running: number; sharedSteps: number; peak: number }> = [];
  const origin = performance.now();
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const batching = await batchingOf().catch(() => null);
      if (batching) {
        const inFlight = relay.chats.filter((chat) => chat.end === null).length;
        samples.push({ ms: Math.round(performance.now() - origin), inFlight, running: batching.running, sharedSteps: batching.sharedSteps, peak: batching.peak });
      }
      await new Promise((done) => setTimeout(done, 50));
    }
  })();

  // The compact profile that Auto picks for local models does not offer the Agent tool; a user who
  // wants subagents on a local model selects the Full profile for it (specs/provider-neutral-models.md),
  // which needs a window of at least 65,536 tokens.
  const agent = await startQualificationAgent({
    relayPort: relay.port,
    modelId: model,
    modelProperties: { promptProfile: "full", contextWindow: CONTEXT },
  });
  teardown.push(() => agent.close());
  const { host, home } = agent;
  const created = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "build" } });
  const sessionId = (created.result as { sessionId?: string } | undefined)?.sessionId;
  assert.equal(created.status, "accepted");
  assert.ok(sessionId);
  await host.subscribe(sessionId);

  // Allow only the Agent tool; any other approval is denied so nothing touches the workspace.
  const handled = new Set<string>();
  const decisions: Array<{ tool: string; allowed: boolean }> = [];
  host.frameListeners.add((wire: { topic?: string; frame?: { payload?: Record<string, unknown> } }) => {
    if (wire.topic !== `conversation/${sessionId}`) return;
    const payload = wire.frame?.payload;
    const pending: unknown[] = [];
    const snapshot = payload?.snapshot as Record<string, unknown> | undefined;
    if (payload?.kind === "snapshot" && Array.isArray(snapshot?.pendingInteractions)) pending.push(...snapshot.pendingInteractions);
    for (const delta of (payload?.deltas ?? []) as Array<{ op?: string; patch?: Record<string, unknown> }>) {
      if (delta.op === "state.updated" && Array.isArray(delta.patch?.pendingInteractions)) pending.push(...delta.patch.pendingInteractions);
    }
    for (const raw of pending as Array<{ interactionId: string; kind: string; payload: { toolName?: string; options?: Array<{ optionId: string; kind?: string }> } }>) {
      if (handled.has(raw.interactionId)) continue;
      handled.add(raw.interactionId);
      const allowed = raw.kind === "permission" && raw.payload.toolName === "Agent";
      const option = raw.payload.options?.find((candidate) => (allowed ? candidate.kind === "allow_once" : candidate.kind === "deny"));
      decisions.push({ tool: raw.payload.toolName ?? raw.kind, allowed });
      if (option) void host.command("resolveInteraction", sessionId, { interactionId: raw.interactionId, answer: { optionId: option.optionId } }).catch(() => undefined);
      else void host.command("stop", sessionId, {}).catch(() => undefined);
    }
  });

  const started = performance.now();
  const sent = await host.command("sendText", sessionId, { text: PROMPT });
  assert.equal(sent.status, "accepted");
  await host.waitFor(
    () => ["completedSuccess", "completedInterrupted", "error"].includes(String(host.control(sessionId)?.phase)),
    20 * 60_000,
    "the parent turn to finish",
  );
  const seconds = Math.round((performance.now() - started) / 100) / 10;
  sampling = false;
  await sampler;
  const after = await batchingOf();
  const phase = String(host.control(sessionId)?.phase);
  const rows = host.rows(sessionId);
  const agentCalls = rows.filter((row) => row.kind === "toolCall" && JSON.stringify(row).includes('"Agent"')).length;
  const finalText = rows.filter((row) => row.kind === "assistantText").map((row) => String(row.text ?? "")).at(-1) ?? "";
  // A shared forward that happened while at least two agent requests were in flight.
  const overlappedShared = samples.some((sample, index) => index > 0 && sample.inFlight >= 2 && sample.running >= 2 && sample.sharedSteps > samples[index - 1]!.sharedSteps);

  const receipt = {
    scope: "Real Orvlet protocol agent (desktop surface, disposable home) -> loopback relay -> real orvlet-engine process.",
    model,
    slots: SLOTS,
    engineContextTokens: loaded?.contextTokens ?? null,
    trainedContextTokens: loaded?.trainedContextTokens ?? null,
    agentContextWindow: CONTEXT,
    seconds,
    phase,
    agentToolRows: agentCalls,
    approvals: decisions,
    agentToolOffered: relay.toolsOffered.has("Agent"),
    toolsOffered: [...relay.toolsOffered].sort(),
    chatRequests: relay.chats.length,
    chatStatuses: relay.chats.map((chat) => chat.status),
    chatErrors: relay.chats.flatMap((chat) => (chat.error ? [chat.error] : [])),
    maxInFlightAtRelay: relay.maxInFlight,
    maxRunningRows: Math.max(0, ...samples.map((sample) => sample.running)),
    sharedForwardsAddedByThisRun: (after?.sharedSteps ?? 0) - (before?.sharedSteps ?? 0),
    stepsAddedByThisRun: (after?.steps ?? 0) - (before?.steps ?? 0),
    enginePeakRows: after?.peak ?? null,
    overlappedSharedForwardObserved: overlappedShared,
    finalAnswer: finalText,
    samples: samples.filter((sample, index) => index === 0 || sample.running !== samples[index - 1]!.running || sample.inFlight !== samples[index - 1]!.inFlight),
  };
  t.diagnostic(JSON.stringify({ ...receipt, samples: receipt.samples.length }));
  if (env.ORVLET_SUBAGENT_BATCHING_RECEIPT) await writeFile(env.ORVLET_SUBAGENT_BATCHING_RECEIPT, `${JSON.stringify(receipt, null, 2)}\n`);

  assert.ok(receipt.agentToolOffered, `the Agent tool was offered: ${receipt.toolsOffered.join(", ")}`);
  assert.equal(phase, "completedSuccess", "the parent turn completed");
  // A request the client closed early (a cancelled title or stopped stream) has no status.
  assert.ok(relay.chats.every((chat) => chat.status === null || chat.status === 200), "no model request failed");
  assert.ok(receipt.agentToolRows >= 3, `the agent launched the three requested subagents: ${receipt.agentToolRows}`);
  // The parent reports what the three subagents answered: Paris, 51 and the Pacific Ocean.
  for (const expected of [/paris/iu, /\b51\b/u, /pacific/iu]) assert.match(finalText, expected, "the final answer reports every subagent's answer");
  assert.ok(relay.maxInFlight >= 2, "subagents sent overlapping model requests");
  assert.ok(receipt.maxRunningRows >= 2 && receipt.maxRunningRows <= SLOTS, "the engine ran several agent rows within its capacity");
  assert.ok(receipt.sharedForwardsAddedByThisRun > 0, "agent requests shared real multi-row forwards");
  assert.ok(overlappedShared, "a shared forward advanced while two or more agent requests were in flight");
  // A request the agent closed at the end of the turn is cancelled in the engine; its row and its
  // reservation must be released once its in-flight forward has synchronized.
  const drainStart = performance.now();
  let drained: Status = await statusOf();
  while ((drained.batching?.running ?? 0) > 0 && performance.now() - drainStart < 30_000) {
    await new Promise((done) => setTimeout(done, 100));
    drained = await statusOf();
  }
  const drain = {
    runningAtTurnEnd: samples.at(-1)?.running ?? null,
    drainMs: Math.round(performance.now() - drainStart),
    runningAfter: drained.batching?.running ?? null,
    reservedBaselineBytes: reservedBaseline,
    reservedAfterBytes: drained.memory?.reservedBytes ?? null,
  };
  t.diagnostic(JSON.stringify(drain));
  if (env.ORVLET_SUBAGENT_BATCHING_RECEIPT) await writeFile(env.ORVLET_SUBAGENT_BATCHING_RECEIPT, `${JSON.stringify({ ...receipt, drain }, null, 2)}\n`);
  assert.equal(drain.runningAfter, 0, "no row is left behind after the turn");
  assert.equal(drain.reservedAfterBytes, reservedBaseline, "every agent request's reservation was released");
});
