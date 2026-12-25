/* oxlint-disable eslint(max-lines) -- One evaluation harness: model servers, the recording proxy and the measured run share their records. */
// Real local models for shadow-first adaptive routing (specs/shadow-adaptive-routing-row1545.md):
// two llama-server processes on 127.0.0.1 (a small model, the task's own, and a larger one, the
// planner), behind one recording proxy that routes by the request's model id and pins the sampling
// controls of every request (temperature 0, a fixed seed, no prompt cache) so paired runs are
// comparable. The real protocol agent runs over in-memory stdio in a home at a fixed path (the same
// path for every run, so prompts are byte-identical between arms). Approvals are answered Allow once
// for file tools only; anything else is denied. Nothing is downloaded and nothing leaves loopback.
import assert from "node:assert/strict";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createNetServer } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { taskPromptSha256 } from "../../packages/shared/src/paired-arm-evaluation.ts";
import { runOrvletProtocolAgent } from "../../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-entrypoint.ts";
import { FakeHost } from "../../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

const exec = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "../..");
export const SMALL_MODEL_ID = "small-model";
export const LARGE_MODEL_ID = "large-model";
export const SAMPLING = { temperature: 0, seed: 1545, cache_prompt: false } as const;
export const ARMS = ["static", "shadow", "route", "full"] as const;
export type Arm = (typeof ARMS)[number];

export interface WorkloadTask {
  id: string;
  prompt: string;
  files: Record<string, string>;
  /** A Node.js module run by the harness in the workspace after the turn; it throws on failure. */
  check: string;
}

async function freePort(): Promise<number> {
  return await new Promise((done) => {
    const server = createNetServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });
}

export interface LlamaServer {
  port: number;
  stop(): void;
}

export async function startLlama(gguf: string, context: number, server = process.env.ORVLET_TEST_LLAMA_SERVER ?? "/opt/homebrew/bin/llama-server"): Promise<LlamaServer> {
  const port = await freePort();
  const child: ChildProcess = spawn(server, ["-m", gguf, "--host", "127.0.0.1", "--port", String(port), "-c", String(context), "--jinja", "--offline", "-np", "1"], { stdio: "ignore", detached: true });
  const stop = () => {
    try {
      if (child.pid) process.kill(-child.pid, "SIGTERM");
    } catch {}
  };
  process.once("exit", stop);
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const ok = await fetch(`http://127.0.0.1:${port}/health`).then((response) => response.ok).catch(() => false);
    if (ok) return { port, stop };
    if (child.exitCode !== null) break;
    await new Promise((done) => setTimeout(done, 1_000));
  }
  stop();
  throw new Error(`llama-server for ${gguf} did not become healthy`);
}

export interface ExchangeRecord {
  model: string;
  requestHash: string;
  /** The same hash without the system message (which carries the date). */
  historyHash: string;
  /** Full SHA-256 of the same comparable history; the trace keeps the short form. */
  historySha256: string;
  /** SHA-256 of the task's own prompt (last user message, model and tools), ignoring warm-up turns. */
  taskPromptSha256: string;
  /** The system message with dates, times and generated ids masked (they differ between runs). */
  systemHash: string;
  systemText: string;
  /** Agent steps offer tools; titles and other side requests do not. */
  offersTools: boolean;
  messages: number;
  toolCalls: Array<{ name: string; arguments: string }>;
  promptTokens: number;
  completionTokens: number;
  ms: number;
}

export interface RecordingProxy {
  port: number;
  exchanges: ExchangeRecord[];
  close(): Promise<void>;
}

/** Parses an OpenAI-compatible SSE stream: tool calls and usage. */
function parseStream(text: string): { toolCalls: Array<{ name: string; arguments: string }>; promptTokens: number; completionTokens: number } {
  const calls = new Map<number, { name: string; arguments: string }>();
  let promptTokens = 0;
  let completionTokens = 0;
  for (const line of text.split("\n")) {
    if (!line.startsWith("data: ") || line.includes("[DONE]")) continue;
    let chunk: { choices?: Array<{ delta?: { tool_calls?: Array<{ index?: number; function?: { name?: string; arguments?: string } }> } }>; usage?: { prompt_tokens?: number; completion_tokens?: number } };
    try {
      chunk = JSON.parse(line.slice(6));
    } catch {
      continue;
    }
    for (const call of chunk.choices?.[0]?.delta?.tool_calls ?? []) {
      const entry = calls.get(call.index ?? 0) ?? { name: "", arguments: "" };
      entry.name += call.function?.name ?? "";
      entry.arguments += call.function?.arguments ?? "";
      calls.set(call.index ?? 0, entry);
    }
    if (chunk.usage) {
      promptTokens = chunk.usage.prompt_tokens ?? promptTokens;
      completionTokens = chunk.usage.completion_tokens ?? completionTokens;
    }
  }
  return { toolCalls: [...calls.values()], promptTokens, completionTokens };
}

/**
 * The history without the system message (it carries the date) and with tool call ids replaced by
 * their order: llama-server invents a random id for every tool call, which the next request echoes.
 */
export function comparableHistory(messages: unknown): unknown[] {
  if (!Array.isArray(messages)) return [];
  const ids = new Map<string, string>();
  const idOf = (id: unknown) => {
    const key = String(id);
    if (!ids.has(key)) ids.set(key, `call-${ids.size}`);
    return ids.get(key)!;
  };
  return messages
    .filter((message: { role?: string }) => message.role !== "system")
    .map((message: Record<string, unknown>) => ({
      ...message,
      ...(Array.isArray(message.tool_calls)
        ? { tool_calls: (message.tool_calls as Array<Record<string, unknown>>).map((call) => ({ ...call, id: idOf(call.id) })) }
        : {}),
      ...(message.tool_call_id !== undefined ? { tool_call_id: idOf(message.tool_call_id) } : {}),
    }));
}

/** The system message text with dates, clock times, UUIDs and session ids masked. */
export function maskedSystem(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  return messages
    .filter((message: { role?: string }) => message.role === "system")
    .map((message: { content?: unknown }) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "")))
    .join("\n")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, "<uuid>")
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/gu, "<date>")
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/gu, "<time>");
}

export async function startRecordingProxy(upstreams: Record<string, number>): Promise<RecordingProxy> {
  const exchanges: ExchangeRecord[] = [];
  const server: Server = createServer((request, response) => void handle(request, response).catch(() => response.destroy()));
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: Record<string, unknown> = {};
    try {
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {}
    const model = typeof body.model === "string" ? body.model : SMALL_MODEL_ID;
    const port = upstreams[model] ?? upstreams[SMALL_MODEL_ID]!;
    const isChat = String(request.url).includes("/chat/completions");
    const forwarded = isChat ? JSON.stringify({ ...body, ...SAMPLING }) : raw;
    const started = Date.now();
    const upstream = httpRequest(
      { host: "127.0.0.1", port, path: request.url, method: request.method, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(forwarded) } },
      (reply) => {
        response.writeHead(reply.statusCode ?? 502, reply.headers);
        const parts: Buffer[] = [];
        reply.on("data", (part: Buffer) => {
          parts.push(part);
          response.write(part);
        });
        reply.on("end", () => {
          response.end();
          if (!isChat) return;
          const text = Buffer.concat(parts).toString("utf8");
          let parsed = parseStream(text);
          if (!body.stream) {
            try {
              const json = JSON.parse(text) as { choices?: Array<{ message?: { tool_calls?: Array<{ function?: { name?: string; arguments?: string } }> } }>; usage?: { prompt_tokens?: number; completion_tokens?: number } };
              parsed = {
                toolCalls: (json.choices?.[0]?.message?.tool_calls ?? []).map((call) => ({ name: call.function?.name ?? "", arguments: call.function?.arguments ?? "" })),
                promptTokens: json.usage?.prompt_tokens ?? 0,
                completionTokens: json.usage?.completion_tokens ?? 0,
              };
            } catch {}
          }
          exchanges.push({
            model,
            requestHash: createHash("sha256").update(JSON.stringify({ model, messages: body.messages, tools: body.tools })).digest("hex").slice(0, 16),
            historyHash: createHash("sha256")
              .update(JSON.stringify({ model, messages: comparableHistory(body.messages), tools: body.tools }))
              .digest("hex")
              .slice(0, 16),
            historySha256: createHash("sha256")
              .update(JSON.stringify({ model, messages: comparableHistory(body.messages), tools: body.tools }))
              .digest("hex"),
            taskPromptSha256: taskPromptSha256({ model, messages: body.messages, tools: body.tools }),
            messages: Array.isArray(body.messages) ? body.messages.length : 0,
            systemHash: createHash("sha256").update(maskedSystem(body.messages)).digest("hex").slice(0, 16),
            systemText: maskedSystem(body.messages),
            offersTools: Array.isArray(body.tools) && body.tools.length > 0,
            ...parsed,
            ms: Date.now() - started,
          });
        });
      },
    );
    upstream.on("error", () => response.destroy());
    upstream.end(forwarded);
  }
  server.listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  return {
    port: (server.address() as { port: number }).port,
    exchanges,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

interface FixedHome {
  home: string;
  workspace: string;
  env: NodeJS.ProcessEnv;
}

/** A home at a fixed path (removed and created again), with the two models as one provider. */
async function prepareHome(base: string, proxyPort: number, context: number): Promise<FixedHome> {
  const home = join(base, "home");
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  const workspace = join(home, "project");
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  const personal = join(home, ".orvlet", "v2", "provider_config.json");
  const properties = { contextWindow: context, promptProfile: "compact" };
  await writeFile(
    personal,
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: "local",
              templateId: "local-openai-compatible",
              providerName: "Local models",
              enabled: true,
              config: {
                group: "standard-personal",
                access: { type: "api-key" },
                api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${proxyPort}/v1` },
                personalModelIds: [SMALL_MODEL_ID, LARGE_MODEL_ID],
              },
            },
          ],
        },
        modelConfigRules: {
          providerModelRules: [SMALL_MODEL_ID, LARGE_MODEL_ID].map((modelId) => ({ providerId: "local", modelId, config: { properties } })),
          manualProviderModelRules: [],
        },
        defaultModelSelection: { providerId: "local", modelId: SMALL_MODEL_ID },
      },
    }),
  );
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    ORVLET_DATA_BASE_DIR: home,
    ORVLET_STORAGE_DIR: join(home, ".orvlet"),
    ORVLET_SESSION_DB_PATH: join(home, ".orvlet", "sessions.db"),
    ORVLET_BUILTIN_PROVIDER_CONFIG_FILE: join(REPO_ROOT, "config", "provider", "orvlet-builtin.json"),
    ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: personal,
  };
  Object.assign(process.env, env);
  return { home, workspace, env };
}

function routingFor(arm: Arm): Record<string, unknown> {
  const planner = { model: { providerId: "local", modelId: LARGE_MODEL_ID } };
  if (arm === "static") return { planner };
  if (arm === "shadow") return { planner, adaptive: { arm: "shadow" } };
  return { planner, adaptive: { arm, maxSwitchesPerTurn: 2, promotion: { confirmed: true, at: 1, note: "row 1545 evaluation" } } };
}

export interface RunResult {
  task: string;
  arm: Arm;
  passed: boolean;
  checkOutput: string;
  phase: string;
  timedOut: boolean;
  seconds: number;
  steps: number;
  stepsByModel: Record<string, number>;
  promptTokens: number;
  completionTokens: number;
  failedToolSteps: number;
  repairSteps: number;
  /** Full SHA-256 of the first exchange's comparable request history (row 2361 pairing). */
  firstPromptSha256: string;
  adaptiveSwitches: number;
  fallbackSwitches: number;
  approvals: Array<{ tool: string; decision: string }>;
  adaptiveSummary: Record<string, number> | null;
  /** Authorized actions: per request, its model and the tool calls the answer made. */
  trace: Array<{ model: string; requestHash: string; historyHash: string; systemHash: string; toolCalls: Array<{ name: string; arguments: string }> }>;
  answer: string;
  /** The distinct masked system messages of the run's steps, by hash (for diagnosing a mismatch). */
  systemTexts: Record<string, string>;
}

function markerRules(host: FakeHost, sessionId: string): string[] {
  const rules: string[] = [];
  for (const wire of host.frames) {
    if (wire.topic !== `conversation/${sessionId}`) continue;
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    for (const delta of (payload?.deltas ?? []) as Array<{ op?: string; row?: { kind?: string; marker?: { type?: string; rule?: string } } }>) {
      if (delta.op === "row.appended" && delta.row?.kind === "timelineMarker" && delta.row.marker?.type) rules.push(`${delta.row.marker.type}:${delta.row.marker.rule ?? ""}`);
    }
  }
  return rules;
}

function configOf(host: FakeHost, sessionId: string): Record<string, unknown> | undefined {
  let value: unknown;
  for (const wire of host.frames) {
    if (wire.topic !== `conversation/${sessionId}`) continue;
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    if (!payload) continue;
    const snapshot = payload.snapshot as Record<string, unknown> | undefined;
    if (payload.kind === "snapshot" && snapshot && "config" in snapshot) value = snapshot.config;
    for (const delta of (payload.deltas ?? []) as Array<{ op?: string; patch?: Record<string, unknown> }>) {
      if (delta.op === "state.updated" && delta.patch && "config" in delta.patch) value = delta.patch.config;
    }
  }
  return value as Record<string, unknown> | undefined;
}

type PendingInteraction = { interactionId: string; kind: string; payload: { toolName?: string; options?: Array<{ optionId: string; kind?: string }> } };

const FILE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "Read", "ApplyPatch", "HashlineEdit"]);

/** Runs one task under one arm in a fresh fixed-path home and returns the measured run. */
export async function runArm(options: { base: string; proxy: RecordingProxy; context: number; task: WorkloadTask; arm: Arm; timeoutMs: number }): Promise<RunResult> {
  const { proxy, task, arm } = options;
  const home = await prepareHome(options.base, proxy.port, options.context);
  for (const [relative, text] of Object.entries(task.files)) {
    await mkdir(join(home.workspace, relative, ".."), { recursive: true });
    await writeFile(join(home.workspace, relative), text);
  }
  const host = new FakeHost();
  host.heldServerRequestMethods.add("interaction/requestPermission");
  host.heldServerRequestMethods.add("interaction/requestUserInput");
  const approvals: RunResult["approvals"] = [];
  const handled = new Set<string>();
  host.frameListeners.add((wire) => {
    const topic = String(wire.topic ?? "");
    if (!topic.startsWith("conversation/")) return;
    const sessionId = topic.slice("conversation/".length);
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    let value: unknown;
    const snapshot = payload?.snapshot as Record<string, unknown> | undefined;
    if (payload?.kind === "snapshot" && snapshot && "pendingInteractions" in snapshot) value = snapshot.pendingInteractions;
    for (const delta of (payload?.deltas ?? []) as Array<{ op?: string; patch?: Record<string, unknown> }>) {
      if (delta.op === "state.updated" && delta.patch && "pendingInteractions" in delta.patch) value = delta.patch.pendingInteractions;
    }
    for (const interaction of (Array.isArray(value) ? value : []) as PendingInteraction[]) {
      if (handled.has(interaction.interactionId)) continue;
      handled.add(interaction.interactionId);
      const tool = interaction.payload.toolName ?? interaction.kind;
      const allow = interaction.payload.options?.find((option) => option.kind === "allowOnce");
      const deny = interaction.payload.options?.find((option) => option.kind === "deny");
      if (interaction.kind === "permission" && allow && FILE_TOOLS.has(tool)) {
        approvals.push({ tool, decision: "allowOnce" });
        void host.command("resolveInteraction", sessionId, { interactionId: interaction.interactionId, answer: { optionId: allow.optionId } }).catch(() => undefined);
      } else if (interaction.kind === "permission" && deny) {
        approvals.push({ tool, decision: "deny" });
        void host.command("resolveInteraction", sessionId, { interactionId: interaction.interactionId, answer: { optionId: deny.optionId, freeText: "This evaluation allows file tools only." } }).catch(() => undefined);
      } else {
        approvals.push({ tool, decision: "stopped" });
        void host.command("stop", sessionId, {}).catch(() => undefined);
      }
    }
  });
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "orvlet_desktop", version: "row1545-eval" });
  const started = Date.now();
  try {
    const ack = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "build" } });
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await host.subscribe(sessionId);
    const settled = (from: number) => () =>
      host.rows(sessionId).slice(from).some((row) => row.kind === "assistantText" && row.state === "complete") &&
      ["completedSuccess", "completedInterrupted", "error"].includes(String(host.control(sessionId)?.phase));
    // The task exists after its first message; routing is offered from then on, as in the composer.
    let rows = host.rows(sessionId).length;
    await host.command("sendText", sessionId, { text: "Reply with the single word OK." });
    await host.waitFor(settled(rows), 180_000, "the first message");
    const set = await host.command("setTaskRouting", sessionId, { routing: routingFor(arm) });
    assert.equal(set.status, "accepted", JSON.stringify(set));
    const firstExchange = proxy.exchanges.length;
    rows = host.rows(sessionId).length;
    await host.command("sendText", sessionId, { text: task.prompt });
    let timedOut = false;
    try {
      await host.waitFor(settled(rows), options.timeoutMs, `${task.id} under ${arm}`);
    } catch {
      timedOut = true;
      await host.command("stop", sessionId, {}).catch(() => undefined);
    }
    const exchanges = proxy.exchanges.slice(firstExchange).filter((exchange) => exchange.offersTools);
    const turnRows = host.rows(sessionId).slice(rows);
    const toolRows = turnRows.filter((row) => row.kind === "toolCall");
    const failedToolSteps = toolRows.filter((row) => String(row.status) === "failed").length;
    let repairSteps = 0;
    let afterFailure = false;
    for (const row of toolRows) {
      if (afterFailure) repairSteps += 1;
      if (String(row.status) === "failed") afterFailure = true;
    }
    const rules = markerRules(host, sessionId);
    const check = await exec(process.execPath, ["--input-type=module", "-e", task.check], { cwd: home.workspace, timeout: 30_000 }).then(
      (result) => ({ ok: true, output: result.stdout.trim() }),
      (error: { stdout?: string; stderr?: string }) => ({ ok: false, output: `${error.stdout ?? ""}${error.stderr ?? ""}`.trim().slice(0, 600) }),
    );
    const stepsByModel: Record<string, number> = {};
    for (const exchange of exchanges) stepsByModel[exchange.model] = (stepsByModel[exchange.model] ?? 0) + 1;
    const summary = (configOf(host, sessionId)?.taskRouting as { adaptiveSummary?: Record<string, number> } | undefined)?.adaptiveSummary ?? null;
    const assistantTexts = turnRows.filter((row) => row.kind === "assistantText").map((row) => String(row.text ?? ""));
    return {
      task: task.id,
      arm,
      passed: check.ok && !timedOut,
      checkOutput: check.output,
      phase: String(host.control(sessionId)?.phase ?? "unknown"),
      timedOut,
      seconds: Math.round((Date.now() - started) / 1000),
      steps: exchanges.length,
      stepsByModel,
      promptTokens: exchanges.reduce((sum, exchange) => sum + exchange.promptTokens, 0),
      completionTokens: exchanges.reduce((sum, exchange) => sum + exchange.completionTokens, 0),
      firstPromptSha256: exchanges[0]?.taskPromptSha256 ?? "",
      failedToolSteps,
      repairSteps,
      adaptiveSwitches: rules.filter((rule) => rule === "modelRouted:adaptive").length,
      fallbackSwitches: rules.filter((rule) => /fallback/iu.test(rule)).length,
      approvals,
      adaptiveSummary: summary,
      trace: exchanges.map((exchange) => ({ model: exchange.model, requestHash: exchange.requestHash, historyHash: exchange.historyHash, systemHash: exchange.systemHash, toolCalls: exchange.toolCalls })),
      answer: assistantTexts.filter((text) => text.trim()).at(-1)?.slice(0, 300) ?? "",
      systemTexts: Object.fromEntries(exchanges.map((exchange) => [exchange.systemHash, exchange.systemText])),
    };
  } finally {
    host.input.end();
    await agent.catch(() => undefined);
  }
}

/** The arm order for task `index`: a rotation of the four arms (a Latin square over tasks). */
export function armOrder(index: number, arms: readonly Arm[] = ARMS): Arm[] {
  return arms.map((_, position) => arms[(position + index) % arms.length]!);
}

/** Whether two runs authorized the same actions: the same requests (model, messages, tools) and the same tool calls. */
export function sameAuthorizedActions(left: RunResult, right: RunResult): { requests: boolean; actions: boolean } {
  const actions = (run: RunResult) => JSON.stringify(run.trace.map((entry) => [entry.model, entry.systemHash, entry.historyHash, entry.toolCalls]));
  return { requests: JSON.stringify(left.trace) === JSON.stringify(right.trace), actions: actions(left) === actions(right) };
}
