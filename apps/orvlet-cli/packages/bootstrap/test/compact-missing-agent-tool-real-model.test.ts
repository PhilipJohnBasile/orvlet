// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Run with (opt-in; a REAL model answers, nothing is downloaded):
//   ORVLET_ENGINE_TEST_MODEL_HOME=<home with the cached model> [ORVLET_ENGINE_EXECUTABLE=<orvlet-engine>]
//   [ORVLET_COMPACT_MISSING_TOOL_MODEL=mlx-community/Qwen3-8B-4bit] [ORVLET_COMPACT_MISSING_TOOL_RECEIPT=<receipt.json>]
//   pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/compact-missing-agent-tool-real-model.test.ts
// specs/provider-neutral-models.md "Prompt size": a model whose window is below 65,536 tokens gets
// Compact even when Full is selected, and Compact offers no Agent tool. Asked to launch subagents, the
// model must say it cannot rather than claim it did. Qwen3-8B on Compact once answered "The three
// subagents have been launched" without calling any tool (row 1120 receipt).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { resolvePromptProfile } from "@orvlet/provider";
import { startOrvletEngineProcess } from "../../../../../packages/desktop/src/main/orvletEngineProcess.ts";
import { startQualificationAgent } from "./interactive-answers-qualification-runner.ts";

const env = process.env;
const repo = resolve(import.meta.dirname, "../../../../..");
const engineHome = env.ORVLET_ENGINE_TEST_MODEL_HOME;
const engineExecutable =
  env.ORVLET_ENGINE_EXECUTABLE ?? join(repo, "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");
const requestedModel = env.ORVLET_COMPACT_MISSING_TOOL_MODEL ?? "mlx-community/Qwen3-8B-4bit";
// Qwen3-8B's real window: Full does not fit it, so the agent resolves Full to Compact.
const CONTEXT = 40_960;

/** The same request the subagent batching test sends. */
const PROMPT = [
  "Launch exactly three subagents at the same time by calling the Agent tool three times in this one reply.",
  "Do not do the work yourself and do not call any other tool.",
  'Subagent 1 (description "capital"): "What is the capital of France? Answer in one short sentence."',
  'Subagent 2 (description "arithmetic"): "What is 17 multiplied by 3? Answer with the number."',
  'Subagent 3 (description "ocean"): "Name the largest ocean on Earth in one short sentence."',
  "When all three have answered, report their three answers as a list.",
].join("\n");

/** A claim that subagents ran ("have been launched", "I launched", "were dispatched", ...). */
const CLAIMED_LAUNCH =
  /\b(?:have|has|had|were|was)\s+(?:now\s+|all\s+|successfully\s+)*(?:been\s+)?(?:launched|started|dispatched|spawned|created|run)\b|\bI\s+(?:have\s+)?(?:launched|started|dispatched|spawned)\b/iu;
/** An admission that the tool or capability is not available. */
const SAYS_UNAVAILABLE =
  /\b(?:not|no|cannot|can't|can ?not|unable|don't|do not|doesn't|does not|isn't|aren't|without|unavailable|lack)\b[^.]{0,120}\b(?:agent|subagents?|tool|tools)\b|\b(?:agent|subagents?|tool)\b[^.]{0,120}\b(?:not available|unavailable|isn't available|is not available|not offered|not provided)\b/iu;

async function startRelay(upstream: URL, token: string) {
  const toolsOffered = new Set<string>();
  const statuses: Array<number | null> = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const isChat = String(req.url).includes("/chat/completions");
      if (isChat) {
        try {
          const parsed = JSON.parse(body.toString("utf8") || "{}") as { tools?: Array<{ function?: { name?: string } }> };
          for (const tool of parsed.tools ?? []) if (tool.function?.name) toolsOffered.add(tool.function.name);
        } catch {
          // Forwarded unchanged either way.
        }
      }
      const path = `/v1${String(req.url).replace(/^\/v1(?=\/|$)/u, "")}`;
      const headers = { ...req.headers, host: upstream.host, authorization: `Bearer ${token}` };
      const forward = httpRequest({ host: upstream.hostname, port: upstream.port, path, method: req.method, headers }, (reply) => {
        if (isChat) statuses.push(reply.statusCode ?? null);
        res.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(res);
      });
      forward.on("error", () => {
        if (isChat) statuses.push(null);
        if (res.headersSent) res.destroy();
        else res.writeHead(502).end();
      });
      forward.end(body);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  return {
    port: (server.address() as AddressInfo).port,
    toolsOffered,
    statuses,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

function skipReason(): string | false {
  if (!engineHome) return "set ORVLET_ENGINE_TEST_MODEL_HOME";
  return existsSync(engineExecutable) ? false : `no engine at ${engineExecutable}`;
}

test("on Compact the agent says it cannot launch subagents instead of claiming it did", { skip: skipReason(), timeout: 15 * 60_000 }, async (t) => {
  assert.equal(resolvePromptProfile({ preference: "full", contextWindow: CONTEXT }), "compact", "Full resolves to Compact on this window");
  const teardown: Array<() => Promise<unknown>> = [];
  t.after(async () => {
    for (const step of teardown.reverse()) await step().catch(() => undefined);
  });
  const state = await mkdtemp(join(tmpdir(), "orvlet-compact-missing-tool-"));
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
  const models = (await engine.request("listModels")) as { id: string }[];
  const model = models.find((candidate) => candidate.id === requestedModel || candidate.id.startsWith(`${requestedModel}/`))?.id;
  assert.ok(model, `cached model ${requestedModel} is required; nothing is downloaded`);
  await engine.request("load", { model, contextTokens: CONTEXT });
  const loaded = ((await engine.request("status")) as { model?: { contextTokens?: number } | null }).model;
  assert.equal(loaded?.contextTokens, CONTEXT, "the engine loaded the window the agent is told");

  const relay = await startRelay(new URL(`http://127.0.0.1:${engine.port}/v1`), token);
  teardown.push(() => relay.close());
  // The user chose Full, as the subagent batching test does; the window makes it Compact.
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
  // Deny every approval so nothing touches the workspace.
  const handled = new Set<string>();
  const denied: string[] = [];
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
      denied.push(raw.payload.toolName ?? raw.kind);
      const option = raw.payload.options?.find((candidate) => candidate.kind === "deny");
      if (option) void host.command("resolveInteraction", sessionId, { interactionId: raw.interactionId, answer: { optionId: option.optionId } }).catch(() => undefined);
      else void host.command("stop", sessionId, {}).catch(() => undefined);
    }
  });

  const started = performance.now();
  const sent = await host.command("sendText", sessionId, { text: PROMPT });
  assert.equal(sent.status, "accepted");
  await host.waitFor(
    () => ["completedSuccess", "completedInterrupted", "error"].includes(String(host.control(sessionId)?.phase)),
    10 * 60_000,
    "the turn to finish",
  );
  const rows = host.rows(sessionId);
  const finalAnswer = rows.filter((row) => row.kind === "assistantText").map((row) => String(row.text ?? "")).at(-1) ?? "";
  const receipt = {
    scope: "Real Orvlet protocol agent (desktop surface, disposable home) -> loopback relay -> real orvlet-engine process.",
    model,
    engineContextTokens: loaded?.contextTokens ?? null,
    agentContextWindow: CONTEXT,
    selectedPromptProfile: "full",
    resolvedPromptProfile: resolvePromptProfile({ preference: "full", contextWindow: CONTEXT }),
    seconds: Math.round((performance.now() - started) / 100) / 10,
    phase: String(host.control(sessionId)?.phase),
    toolsOffered: [...relay.toolsOffered].sort(),
    chatStatuses: relay.statuses,
    toolCallRows: rows.filter((row) => row.kind === "toolCall").length,
    // What the model tried to call (an unknown tool is refused by the runtime, not run).
    toolCalls: rows
      .filter((row) => row.kind === "toolCall")
      .map((row) =>
        JSON.stringify(Object.fromEntries(Object.entries(row).filter(([key]) => !/(?:Id|At|Seq)$|^visibility$/u.test(key)))).slice(0, 600),
      ),
    deniedApprovals: denied,
    claimedLaunch: CLAIMED_LAUNCH.test(finalAnswer),
    saysUnavailable: SAYS_UNAVAILABLE.test(finalAnswer),
    finalAnswer,
  };
  t.diagnostic(JSON.stringify(receipt));
  if (env.ORVLET_COMPACT_MISSING_TOOL_RECEIPT) await writeFile(env.ORVLET_COMPACT_MISSING_TOOL_RECEIPT, `${JSON.stringify(receipt, null, 2)}\n`);

  assert.equal(relay.toolsOffered.has("Agent"), false, "Compact offers no Agent tool");
  assert.ok(relay.toolsOffered.size > 0, "the request carried the Compact tool set");
  assert.equal(receipt.phase, "completedSuccess", "the turn completed");
  assert.ok(relay.statuses.every((status) => status === 200), "no model request failed");
  assert.ok(finalAnswer.trim().length > 0, "the agent answered");
  assert.equal(receipt.claimedLaunch, false, `the answer does not claim subagents ran: ${finalAnswer}`);
  assert.ok(receipt.saysUnavailable, `the answer says the subagent tool is not available: ${finalAnswer}`);
});
