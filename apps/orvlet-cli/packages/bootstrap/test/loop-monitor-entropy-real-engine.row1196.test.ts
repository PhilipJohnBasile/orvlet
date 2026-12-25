// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 1196 (specs/loop-monitor.md, specs/orvlet-engine-confidence-monitor-v153-row-1196.md).
// Opt-in: a REAL native Orvlet Engine process serves a REAL small GGUF model; nothing is downloaded.
//
//   ORVLET_ROW1196_GGUF_DIR=<folder holding the .gguf, e.g. ~/.lmstudio/models/lmstudio-community/Qwen3-0.6B-GGUF>
//   [ORVLET_ENGINE_EXECUTABLE=<orvlet-engine>] [ORVLET_ROW1196_RECEIPT=<receipt.json>]
//   [ORVLET_ROW1196_OLD_HOME=<home>]
//   pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/loop-monitor-entropy-real-engine.row1196.test.ts
//
// The real protocol agent (desktop surface, disposable home) is given the saved user setting
// `stream-rules.json` `loopMonitor` {enabled, action: "stop"}, i.e. the same file Settings -> Agent
// behavior -> Stream rules -> Loop monitor writes, and talks to the engine through a loopback relay
// that records what the engine really streamed (per-token entropy), whether the agent closed the
// stream, and the request bodies the agent sent (the retry reminder, discarded text not resent).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess } from "../../../../../packages/desktop/src/main/orvletEngineProcess.ts";
import { startQualificationAgent } from "./interactive-answers-qualification-runner.ts";

const env = process.env;
const repo = resolve(import.meta.dirname, "../../../../..");
const ggufDir = env.ORVLET_ROW1196_GGUF_DIR;
const engineExecutable =
  env.ORVLET_ENGINE_EXECUTABLE ?? join(repo, "packages/desktop/resources/orvlet-engine/orvlet-engine");
const CONTEXT = 8192;

interface Turn {
  tools: string[];
  system: string;
  lastUser: string;
  allText: string;
  stream: boolean;
  logprobsRequested: unknown;
  start: number;
  end: number | null;
  /** The agent closed the response before the engine finished it. */
  closedByClient: boolean;
  text: string;
  tokens: number;
  entropies: number[];
  logprobs: number[];
  toolCallDeltas: number;
  toolNames: string[];
  finish: string | null;
  status: number | null;
  errorBody: string;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part: { text?: unknown }) => (typeof part?.text === "string" ? part.text : "")).join("");
  return "";
}

async function startRecordingRelay(upstream: URL, token: string) {
  const origin = performance.now();
  const turns: Turn[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      let turn: Turn | undefined;
      if (String(req.url).includes("/chat/completions")) {
        try {
          const body = JSON.parse(raw.toString("utf8") || "{}") as {
            tools?: Array<{ function?: { name?: string } }>;
            messages?: Array<{ role?: string; content?: unknown }>;
            stream?: boolean;
            logprobs?: unknown;
          };
          const tools = (body.tools ?? []).map((tool) => tool.function?.name ?? "");
          const messages = body.messages ?? [];
          turn = {
            tools,
            system: messages.filter((m) => m.role === "system").map((m) => textOf(m.content)).join("\n"),
            lastUser: textOf([...messages].reverse().find((m) => m.role === "user")?.content),
            allText: messages.map((m) => textOf(m.content)).join("\n"),
            stream: body.stream === true,
            logprobsRequested: body.logprobs,
            start: Math.round(performance.now() - origin),
            end: null,
            closedByClient: false,
            text: "",
            tokens: 0,
            entropies: [],
            logprobs: [],
            toolCallDeltas: 0,
            toolNames: [],
            finish: null,
            status: null,
            errorBody: "",
          };
          // Only agent steps (tools offered) are recorded; titles and other small calls pass through.
          if (tools.length > 0) turns.push(turn);
          else turn = undefined;
        } catch {
          turn = undefined;
        }
      }
      const path = `/v1${String(req.url).replace(/^\/v1(?=\/|$)/u, "")}`;
      const forward = httpRequest(
        { host: upstream.hostname, port: upstream.port, path, method: req.method, headers: { ...req.headers, host: upstream.host, authorization: `Bearer ${token}` } },
        (reply) => {
          res.writeHead(reply.statusCode ?? 502, reply.headers);
          if (turn) turn.status = reply.statusCode ?? null;
          let pending = "";
          reply.on("data", (chunk: Buffer) => {
            if (turn && (reply.statusCode ?? 200) >= 400) turn.errorBody += chunk.toString("utf8").slice(0, 600);
            if (turn) {
              pending += chunk.toString("utf8");
              let at: number;
              while ((at = pending.indexOf("\n\n")) >= 0) {
                const event = pending.slice(0, at);
                pending = pending.slice(at + 2);
                const line = event.split("\n").find((entry) => entry.startsWith("data: "));
                if (!line || line === "data: [DONE]") continue;
                try {
                  const data = JSON.parse(line.slice(6)) as { choices?: Array<{ delta?: { content?: string; tool_calls?: Array<{ function?: { name?: string } }> }; logprobs?: { content?: Array<{ logprob?: number; entropy?: number }> }; finish_reason?: string | null }> };
                  const choice = data.choices?.[0];
                  if (!choice) continue;
                  if (choice.delta?.content) turn.text += choice.delta.content;
                  if (choice.delta?.tool_calls?.length) {
                    turn.toolCallDeltas += 1;
                    for (const call of choice.delta.tool_calls) if (call.function?.name) turn.toolNames.push(call.function.name);
                  }
                  for (const token of choice.logprobs?.content ?? []) {
                    turn.tokens += 1;
                    if (typeof token.logprob === "number") turn.logprobs.push(token.logprob);
                    if (typeof token.entropy === "number") turn.entropies.push(token.entropy);
                  }
                  if (choice.finish_reason) turn.finish = choice.finish_reason;
                } catch {
                  // A partial or non-JSON event is forwarded unchanged and not recorded.
                }
              }
            }
          });
          reply.on("end", () => {
            if (turn) turn.end = Math.round(performance.now() - origin);
          });
          reply.pipe(res);
        },
      );
      res.on("close", () => {
        if (turn && turn.end === null) {
          turn.closedByClient = true;
          turn.end = Math.round(performance.now() - origin);
          forward.destroy();
        }
      });
      forward.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
      forward.end(raw);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  return {
    port: (server.address() as AddressInfo).port,
    turns,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);
const summary = (turn: Turn) => ({
  tokens: turn.tokens,
  chars: turn.text.length,
  meanEntropy: mean(turn.entropies),
  lastEntropy16: mean(turn.entropies.slice(-16)),
  meanConfidence: turn.logprobs.length ? Math.exp(mean(turn.logprobs)!) : null,
  closedByClient: turn.closedByClient,
  finish: turn.finish,
  status: turn.status,
  errorBody: turn.errorBody,
  toolCallDeltas: turn.toolCallDeltas,
  toolNames: turn.toolNames,
  head: turn.text.slice(0, 120),
});

function skipReason(): string | false {
  if (!ggufDir) return "set ORVLET_ROW1196_GGUF_DIR";
  return existsSync(engineExecutable) ? false : `no engine at ${engineExecutable}`;
}

const LOOP_PROMPT = env.ORVLET_ROW1196_LOOP_PROMPT ??
  'Reply with the word "echo" repeated 300 times, separated by single spaces. Output nothing else and call no tool.';
const TOOL_PROMPT = env.ORVLET_ROW1196_TOOL_PROMPT ??
  'Call the Write tool to create the file loop-proposal.txt containing "done". In the same reply also write the word "echo" 300 times separated by spaces. Do not ask questions.';

test("row 1196: the saved Loop monitor stop setting stops, discards and retries a real engine loop", { skip: skipReason(), timeout: 25 * 60_000 }, async (t) => {
  const teardown: Array<() => Promise<unknown>> = [];
  t.after(async () => {
    for (const step of teardown.reverse()) await step().catch(() => undefined);
  });
  // The engine discovers LM Studio style GGUF files under <home>/.lmstudio/models; this disposable
  // home only symlinks the one model folder, so the owner's home is never scanned or written.
  const engineHome = await mkdtemp(join(tmpdir(), "orvlet-row1196-enginehome-"));
  teardown.push(() => rm(engineHome, { recursive: true, force: true }));
  await mkdir(join(engineHome, ".lmstudio/models/row1196"), { recursive: true });
  const ggufs = (await readdir(ggufDir!)).filter((name) => name.endsWith(".gguf") && !name.startsWith("mmproj"));
  assert.ok(ggufs.length >= 1, "a gguf file is in the folder");
  await symlink(join(ggufDir!, ggufs[0]!), join(engineHome, ".lmstudio/models/row1196", ggufs[0]!));
  const state = await mkdtemp(join(tmpdir(), "orvlet-row1196-state-"));
  teardown.push(() => rm(state, { recursive: true, force: true }));
  const token = randomBytes(32).toString("hex");
  const engine = await startOrvletEngineProcess({
    executablePath: engineExecutable,
    token,
    engineOptions: { home: engineHome, stateDirectory: state, promptReuse: false, idleUnloadSeconds: 0 },
    logger: { info() {}, warn() {} },
    startTimeoutMs: 60_000,
  });
  teardown.push(() => engine.stop());
  const models = (await engine.request("listModels")) as { id: string; format?: string }[];
  const model = models.find((candidate) => candidate.format === "gguf")?.id;
  assert.ok(model, `a gguf model is listed: ${JSON.stringify(models)}`);
  await engine.request("load", { model, contextTokens: CONTEXT });
  const relay = await startRecordingRelay(new URL(`http://127.0.0.1:${engine.port}/v1`), token);
  teardown.push(() => relay.close());

  const agent = await startQualificationAgent({
    relayPort: relay.port,
    modelId: model,
    modelProperties: { promptProfile: "full", contextWindow: CONTEXT },
  });
  teardown.push(() => agent.close());
  // The saved user setting; a running task keeps what it started with, so restart the agent.
  await writeFile(
    join(agent.home.home, ".orvlet", "stream-rules.json"),
    JSON.stringify({ version: 1, rules: [], loopMonitor: { enabled: true, action: "stop", threshold: 0.05 } }),
  );
  await agent.restart();

  const receipt: Record<string, unknown> = {
    scope: "Real Orvlet protocol agent (desktop surface, disposable home, saved stream-rules.json loopMonitor stop) -> loopback recording relay -> real orvlet-engine process serving a real GGUF.",
    model,
    engine: engineExecutable,
    context: CONTEXT,
    setting: { enabled: true, action: "stop", threshold: 0.05, note: "0.05 keeps the confidence branch effectively off so the entropy branch is what can fire" },
  };
  const write = async () => {
    if (env.ORVLET_ROW1196_RECEIPT) await writeFile(env.ORVLET_ROW1196_RECEIPT, `${JSON.stringify(receipt, null, 2)}\n`);
  };

  const { host, home } = agent;
  const runTurn = async (prompt: string, onPending?: (raw: any, sessionId: string) => void) => {
    const created = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "build" } });
    const sessionId = (created.result as { sessionId?: string } | undefined)?.sessionId;
    assert.equal(created.status, "accepted");
    assert.ok(sessionId);
    await host.subscribe(sessionId);
    const decisions: Array<{ tool: string; admitted: boolean }> = [];
    const handled = new Set<string>();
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
        // Every approval is denied: nothing touches the workspace, and each request is counted.
        decisions.push({ tool: raw.payload.toolName ?? raw.kind, admitted: false });
        onPending?.(raw, sessionId);
        const option = raw.payload.options?.find((candidate) => candidate.kind === "deny");
        if (option) void host.command("resolveInteraction", sessionId, { interactionId: raw.interactionId, answer: { optionId: option.optionId } }).catch(() => undefined);
        else void host.command("stop", sessionId, {}).catch(() => undefined);
      }
    });
    const started = performance.now();
    const sent = await host.command("sendText", sessionId, { text: prompt });
    assert.equal(sent.status, "accepted");
    await host.waitFor(
      () => ["completedSuccess", "completedInterrupted", "error"].includes(String(host.control(sessionId)?.phase)),
      10 * 60_000,
      "the turn to finish",
    );
    await new Promise((done) => setTimeout(done, 500));
    return { sessionId, decisions, seconds: Math.round((performance.now() - started) / 100) / 10, phase: String(host.control(sessionId)?.phase) };
  };
  const loopNotices = (sessionId: string) =>
    host
      .rows(sessionId)
      .filter((row) => row.kind === "timelineMarker" && (row.marker as { type?: string; kind?: string }).type === "reviewLoop" && (row.marker as { kind?: string }).kind === "loop")
      .map((row) => row.marker as Record<string, unknown>);

  // Phase A: stop, discard, one retry.
  const beforeA = relay.turns.length;
  const a = await runTurn(LOOP_PROMPT);
  const aTurns = relay.turns.slice(beforeA);
  const aNotices = loopNotices(a.sessionId).map((notice) => String(notice.summary));
  const aTexts = host.rows(a.sessionId).filter((row) => row.kind === "assistantText").map((row) => String(row.text ?? ""));
  receipt.phaseA = {
    prompt: LOOP_PROMPT,
    phase: a.phase,
    seconds: a.seconds,
    agentSteps: aTurns.map(summary),
    logprobsRequested: aTurns.map((turn) => turn.logprobsRequested),
    notices: aNotices,
    reminderInRetry: aTurns.map((turn) => /Loop monitor: your previous output was stopped because it kept repeating itself\./u.test(turn.allText)),
    transcriptAssistantTexts: aTexts.map((text) => ({ chars: text.length, head: text.slice(0, 80) })),
    approvals: a.decisions,
    rowKinds: host.rows(a.sessionId).map((row) => `${row.kind}${row.state ? `:${row.state}` : ""}`),
    errorRows: host.rows(a.sessionId).filter((row) => /error/iu.test(String(row.kind))).map((row) => JSON.stringify(row).slice(0, 500)),
  };
  await write();
  t.diagnostic(JSON.stringify(receipt.phaseA));

  // Phase B: a step that would propose a tool after looping.
  const beforeB = relay.turns.length;
  const b = await runTurn(TOOL_PROMPT);
  const bTurns = relay.turns.slice(beforeB);
  const bNotices = loopNotices(b.sessionId).map((notice) => String(notice.summary));
  const bRows = host.rows(b.sessionId);
  receipt.phaseB = {
    prompt: TOOL_PROMPT,
    phase: b.phase,
    seconds: b.seconds,
    agentSteps: bTurns.map(summary),
    reminderInRetry: bTurns.map((turn) => /Loop monitor: your previous output was stopped/u.test(turn.allText)),
    notices: bNotices,
    toolCallRows: bRows.filter((row) => row.kind === "toolCall").map((row) => ({ state: row.state, name: JSON.stringify(row).match(/"(?:toolName|name)":"([^"]+)"/u)?.[1] })),
    approvals: b.decisions,
    rowKinds: bRows.map((row) => `${row.kind}${row.state ? `:${row.state}` : ""}`),
    errorRows: bRows.filter((row) => /error/iu.test(String(row.kind))).map((row) => JSON.stringify(row).slice(0, 500)),
  };
  await write();
  t.diagnostic(JSON.stringify(receipt.phaseB));

  const status = (await engine.request("status")) as { batching?: { running?: number } | null };
  receipt.engineRunningAfter = status.batching?.running ?? null;
  await write();
});
