// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Deterministic loopback gated-SSE upstream replay server with native builders & matching for
// anthropic-messages, openai-chat-completions, and openai-responses plus teardown checks (row 3323).
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import {
  assertLoopbackHost, computeFixtureDigest, computeRecordDigest, parseSseEvents, redactHeaders,
  redactJsonValue, redactSseTimeline, redactTextSecrets, writeJsonFileAtomically,
  type CapturedWireRequest, type NetworkCaptureArtifact,
} from "./network-capture-proxy.ts";
import {
  detectWireProtocol, extractLatestUserMessageText, extractToolResults, jsonContainsText, type WireProtocol,
} from "./conversation-network-assertions.ts";

export interface ReplayChunk { chunk: string; delayMs?: number }
export interface ReplayToolUseSpec { id?: string; name: string; input: Record<string, unknown> }
export interface ReplayFixtureMatch {
  protocol?: Exclude<WireProtocol, "unknown">; method?: string; pathIncludes?: string;
  bodyIncludes?: readonly string[]; bodyExcludes?: readonly string[];
  lastUserMessageIncludes?: readonly string[]; lastUserMessageExcludes?: readonly string[]; toolResultCallId?: string;
}
export interface ReplayFixtureResponse {
  statusCode: number; statusMessage?: string; headers?: Record<string, string>; body?: string;
  chunks?: readonly ReplayChunk[]; closeMode?: "end" | "destroy"; releaseAfterChunks?: number | readonly number[];
}
export interface ReplayFixture {
  id: string; protocol?: Exclude<WireProtocol, "unknown">; description?: string; match: ReplayFixtureMatch;
  consumeOnce?: boolean; maxMatches?: number; required?: boolean; response: ReplayFixtureResponse;
}
export interface ProtocolFixtureInput {
  id: string; protocol: Exclude<WireProtocol, "unknown">; match?: ReplayFixtureMatch; model?: string;
  textChunks?: readonly string[]; text?: string; thinking?: string; toolUses?: readonly ReplayToolUseSpec[];
  stream?: boolean; usage?: { inputTokens?: number; outputTokens?: number }; statusCode?: number;
  headers?: Record<string, string>; closeMode?: "end" | "destroy"; releaseAfterChunks?: number | readonly number[];
  consumeOnce?: boolean; maxMatches?: number; required?: boolean;
}
export interface GateRegistrationRequest { gateId?: string; fixtureId: string; chunkIndex?: number; eventMatch?: string; timeoutMs?: number }
export type GateState = "armed" | "waiting" | "released" | "aborted" | "errored";
export interface GateStatusSnapshot { gateId: string; fixtureId: string; chunkIndex?: number; eventMatch?: string; state: GateState; waitingSince?: string; chunksDelivered: number }
export interface ReleaseGateOptions { gateId?: string; mode?: "step" | "flush" | "abort" | "error"; statusCode?: number; errorMessage?: string }
export interface ControlledReplayServerOptions { fixtures: readonly ReplayFixture[]; host?: string; port?: number; artifactPath?: string; defaultGateTimeoutMs?: number }
export interface ControlledReplayServer {
  readonly host: "127.0.0.1"; readonly port: number; readonly baseUrl: string; readonly artifactPath?: string;
  armGate(spec: GateRegistrationRequest): GateStatusSnapshot;
  getGates(): { gates: GateStatusSnapshot[]; waitingFixtureIds: string[] };
  releaseGate(fixtureId: string, options?: ReleaseGateOptions): { released: boolean; gateId?: string; mode: string };
  getCapturedRequests(): CapturedWireRequest[];
  getArtifact(): NetworkCaptureArtifact;
  reset(): void;
  assertCleanTeardown(): void;
  stop(options?: { assertClean?: boolean }): Promise<void>;
}

type Protocol = Exclude<WireProtocol, "unknown">;
type GateDecision = { mode: "step" | "flush" | "abort" | "error"; statusCode?: number; errorMessage?: string };
interface InternalGate extends GateStatusSnapshot { timeoutMs: number; resolveWait?: (d: GateDecision) => void; timer?: ReturnType<typeof setTimeout> }

const DEFAULT_PATH: Record<Protocol, string> = { "anthropic-messages": "/messages", "openai-chat-completions": "/chat/completions", "openai-responses": "/responses" };
const SSE_HDR = { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" };
const JSON_HDR = { "content-type": "application/json; charset=utf-8" };
const sseFrame = (event: string | undefined, data: unknown) => `${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
const asChunk = (event: string | undefined, data: unknown): ReplayChunk => ({ chunk: sseFrame(event, data) });

function prepInput(input: Omit<ProtocolFixtureInput, "protocol">, defaultModel: string) {
  return {
    model: input.model ?? defaultModel,
    textParts: input.textChunks ?? (input.text !== undefined ? [input.text] : []),
    tools: input.toolUses ?? [],
    inTok: input.usage?.inputTokens ?? 32,
    outTok: input.usage?.outputTokens ?? 16,
  };
}

function wrapFixture(input: Omit<ProtocolFixtureInput, "protocol">, protocol: Protocol, payload: { body?: string; chunks?: ReplayChunk[] }): ReplayFixture {
  const baseHeaders = payload.chunks ? SSE_HDR : JSON_HDR;
  return {
    id: input.id, protocol, match: { protocol, method: "POST", pathIncludes: DEFAULT_PATH[protocol], ...input.match },
    consumeOnce: input.consumeOnce, maxMatches: input.maxMatches, required: input.required,
    response: { statusCode: input.statusCode ?? 200, headers: { ...baseHeaders, ...input.headers }, closeMode: input.closeMode, ...(payload.chunks ? { chunks: payload.chunks, releaseAfterChunks: input.releaseAfterChunks } : { body: payload.body }) },
  };
}

export function buildAnthropicFixture(input: Omit<ProtocolFixtureInput, "protocol">): ReplayFixture {
  const { model, textParts, tools, inTok, outTok } = prepInput(input, "claude-sonnet-fixture");
  const stopReason = tools.length ? "tool_use" : "end_turn";
  const usage = { input_tokens: inTok, output_tokens: outTok };
  if (input.stream === false) {
    const content: unknown[] = [
      ...(input.thinking ? [{ type: "thinking", thinking: input.thinking, signature: `sig_${input.id}` }] : []),
      ...(textParts.length ? [{ type: "text", text: textParts.join("") }] : []),
      ...tools.map((t, i) => ({ type: "tool_use", id: t.id ?? `toolu_${input.id}_${i}`, name: t.name, input: t.input })),
    ];
    return wrapFixture(input, "anthropic-messages", { body: JSON.stringify({ id: `msg_${input.id}`, type: "message", role: "assistant", model, content, stop_reason: stopReason, stop_sequence: null, usage }) });
  }
  const chunks: ReplayChunk[] = [asChunk("message_start", { type: "message_start", message: { id: `msg_${input.id}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inTok, output_tokens: 0 } } })];
  let idx = 0;
  if (input.thinking) {
    chunks.push(asChunk("content_block_start", { type: "content_block_start", index: idx, content_block: { type: "thinking", thinking: "", signature: "" } }), asChunk("content_block_delta", { type: "content_block_delta", index: idx, delta: { type: "thinking_delta", thinking: input.thinking } }), asChunk("content_block_stop", { type: "content_block_stop", index: idx }));
    idx += 1;
  }
  if (textParts.length) {
    chunks.push(asChunk("content_block_start", { type: "content_block_start", index: idx, content_block: { type: "text", text: "" } }), ...textParts.map((text) => asChunk("content_block_delta", { type: "content_block_delta", index: idx, delta: { type: "text_delta", text } })), asChunk("content_block_stop", { type: "content_block_stop", index: idx }));
    idx += 1;
  }
  for (const [i, t] of tools.entries()) {
    chunks.push(asChunk("content_block_start", { type: "content_block_start", index: idx, content_block: { type: "tool_use", id: t.id ?? `toolu_${input.id}_${i}`, name: t.name, input: {} } }), asChunk("content_block_delta", { type: "content_block_delta", index: idx, delta: { type: "input_json_delta", partial_json: JSON.stringify(t.input) } }), asChunk("content_block_stop", { type: "content_block_stop", index: idx }));
    idx += 1;
  }
  chunks.push(asChunk("message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: outTok } }), asChunk("message_stop", { type: "message_stop" }));
  return wrapFixture(input, "anthropic-messages", { chunks });
}

export function buildOpenAIChatFixture(input: Omit<ProtocolFixtureInput, "protocol">): ReplayFixture {
  const { model, textParts, tools, inTok, outTok } = prepInput(input, "gpt-chat-fixture");
  const finish = tools.length ? "tool_calls" : "stop";
  const usage = { prompt_tokens: inTok, completion_tokens: outTok, total_tokens: inTok + outTok };
  if (input.stream === false) {
    const toolCalls = tools.map((t, i) => ({ id: t.id ?? `call_${input.id}_${i}`, type: "function", function: { name: t.name, arguments: JSON.stringify(t.input) } }));
    return wrapFixture(input, "openai-chat-completions", { body: JSON.stringify({ id: `chatcmpl_${input.id}`, object: "chat.completion", created: 1, model, choices: [{ index: 0, message: { role: "assistant", content: textParts.length ? textParts.join("") : null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, finish_reason: finish }], usage }) });
  }
  const base = { id: `chatcmpl_${input.id}`, object: "chat.completion.chunk", created: 1, model };
  const chunks: ReplayChunk[] = textParts.map((part, i) => asChunk(undefined, { ...base, choices: [{ index: 0, delta: i === 0 ? { role: "assistant", content: part } : { content: part }, finish_reason: null }] }));
  for (const [i, t] of tools.entries()) {
    chunks.push(asChunk(undefined, { ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: i, id: t.id ?? `call_${input.id}_${i}`, type: "function", function: { name: t.name, arguments: "" } }] }, finish_reason: null }] }), asChunk(undefined, { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: i, function: { arguments: JSON.stringify(t.input) } }] }, finish_reason: null }] }));
  }
  chunks.push(asChunk(undefined, { ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }], usage }), asChunk(undefined, "[DONE]"));
  return wrapFixture(input, "openai-chat-completions", { chunks });
}

export function buildOpenAIResponsesFixture(input: Omit<ProtocolFixtureInput, "protocol">): ReplayFixture {
  const { model, textParts, tools, inTok, outTok } = prepInput(input, "gpt-responses-fixture");
  const usage = { input_tokens: inTok, output_tokens: outTok, total_tokens: inTok + outTok };
  const output: unknown[] = [
    ...(textParts.length ? [{ type: "message", id: `msg_${input.id}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: textParts.join(""), annotations: [] }] }] : []),
    ...tools.map((t, i) => ({ type: "function_call", id: `fc_${input.id}_${i}`, call_id: t.id ?? `call_${input.id}_${i}`, name: t.name, arguments: JSON.stringify(t.input), status: "completed" })),
  ];
  const completed = { id: `resp_${input.id}`, object: "response", created_at: 1, model, status: "completed", output, usage };
  if (input.stream === false) return wrapFixture(input, "openai-responses", { body: JSON.stringify(completed) });
  const chunks: ReplayChunk[] = [asChunk("response.created", { type: "response.created", response: { ...completed, status: "in_progress", output: [] } })];
  let outIdx = 0;
  if (textParts.length) {
    chunks.push(asChunk("response.output_item.added", { type: "response.output_item.added", output_index: outIdx, item: { type: "message", id: `msg_${input.id}`, role: "assistant", status: "in_progress", content: [] } }), ...textParts.map((delta) => asChunk("response.output_text.delta", { type: "response.output_text.delta", item_id: `msg_${input.id}`, output_index: outIdx, content_index: 0, delta })), asChunk("response.output_item.done", { type: "response.output_item.done", output_index: outIdx, item: output[0] }));
    outIdx += 1;
  }
  for (const [i, t] of tools.entries()) {
    const callId = t.id ?? `call_${input.id}_${i}`;
    const itemId = `fc_${input.id}_${i}`;
    const argsJson = JSON.stringify(t.input);
    chunks.push(asChunk("response.output_item.added", { type: "response.output_item.added", output_index: outIdx, item: { type: "function_call", id: itemId, call_id: callId, name: t.name, arguments: "", status: "in_progress" } }), asChunk("response.function_call_arguments.delta", { type: "response.function_call_arguments.delta", item_id: itemId, output_index: outIdx, delta: argsJson }), asChunk("response.output_item.done", { type: "response.output_item.done", output_index: outIdx, item: { type: "function_call", id: itemId, call_id: callId, name: t.name, arguments: argsJson, status: "completed" } }));
    outIdx += 1;
  }
  chunks.push(asChunk("response.completed", { type: "response.completed", response: completed }));
  return wrapFixture(input, "openai-responses", { chunks });
}

export function buildProtocolReplayFixture(input: ProtocolFixtureInput): ReplayFixture {
  return input.protocol === "anthropic-messages" ? buildAnthropicFixture(input) : input.protocol === "openai-chat-completions" ? buildOpenAIChatFixture(input) : buildOpenAIResponsesFixture(input);
}

export function buildFixturesFromCaptureArtifact(artifact: NetworkCaptureArtifact): ReplayFixture[] {
  return artifact.records.filter((r) => r.status === "complete" && r.statusCode !== undefined).map((r, i) => {
    const protocol = detectWireProtocol(r.path, r.requestJson);
    return {
      id: `captured-${String(i + 1).padStart(3, "0")}-${r.contentHash.slice(0, 8)}`,
      ...(protocol !== "unknown" ? { protocol } : {}),
      match: { method: r.method, pathIncludes: r.path.split("?")[0] ?? r.path },
      consumeOnce: true, required: true,
      response: { statusCode: r.statusCode ?? 200, statusMessage: r.statusMessage, headers: r.responseHeaders, ...(r.responseChunkTimeline?.length ? { chunks: r.responseChunkTimeline.map((c) => ({ chunk: c.chunk, delayMs: c.delayMs })) } : { body: r.responseTextPreview ?? "" }) },
    };
  });
}

function matchesFixture(fixture: ReplayFixture, method: string, path: string, reqText: string, reqJson: unknown, count: number): boolean {
  if ((fixture.maxMatches !== undefined && count >= fixture.maxMatches) || (fixture.consumeOnce && count >= 1)) return false;
  if (fixture.match.method && fixture.match.method.toUpperCase() !== method.toUpperCase()) return false;
  const expectedPath = fixture.match.pathIncludes ?? (fixture.match.protocol ? DEFAULT_PATH[fixture.match.protocol] : undefined);
  if ((expectedPath && !path.includes(expectedPath)) || (fixture.match.protocol && detectWireProtocol(path, reqJson) !== fixture.match.protocol)) return false;
  if ((fixture.match.bodyIncludes ?? []).some((n) => !reqText.includes(n) && !jsonContainsText(reqJson, n)) || (fixture.match.bodyExcludes ?? []).some((n) => reqText.includes(n) || jsonContainsText(reqJson, n))) return false;
  if (fixture.match.lastUserMessageIncludes?.length || fixture.match.lastUserMessageExcludes?.length) {
    const latest = extractLatestUserMessageText(reqJson);
    if ((fixture.match.lastUserMessageIncludes ?? []).some((n) => !latest.includes(n)) || (fixture.match.lastUserMessageExcludes ?? []).some((n) => latest.includes(n))) return false;
  }
  return !fixture.match.toolResultCallId || extractToolResults(reqJson).some((r) => r.callId === fixture.match.toolResultCallId);
}

async function readBody(req: IncomingMessage): Promise<Buffer> { const bufs: Buffer[] = []; for await (const chunk of req) bufs.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); return Buffer.concat(bufs); }
const writeChunk = (res: ServerResponse, chunk: string) => new Promise<void>((ok, err) => res.write(chunk, (e) => (e ? err(e) : ok())));

function pauseAtGate(gate: InternalGate, deliveredCount: number, res: ServerResponse): Promise<GateDecision> {
  return new Promise((resolveWait) => {
    gate.state = "waiting"; gate.waitingSince = new Date().toISOString(); gate.chunksDelivered = deliveredCount;
    const finish = (state: GateState, decision: GateDecision) => {
      if (gate.state !== "waiting") return;
      clearTimeout(gate.timer); res.off("close", onClose); gate.state = state; gate.resolveWait = undefined; resolveWait(decision);
    };
    const onClose = () => finish("aborted", { mode: "abort", errorMessage: "Client closed stream while waiting at gate" });
    gate.timer = setTimeout(() => finish("errored", { mode: "abort", errorMessage: `Gate "${gate.gateId}" timed out after ${gate.timeoutMs}ms` }), gate.timeoutMs);
    gate.resolveWait = (decision) => { res.off("close", onClose); resolveWait(decision); };
    res.once("close", onClose);
  });
}

export async function startControlledReplayServer(options: ControlledReplayServerOptions): Promise<ControlledReplayServer> {
  const host = assertLoopbackHost(options.host ?? "127.0.0.1");
  const requestedPort = options.port ?? 0;
  const defaultTimeout = options.defaultGateTimeoutMs ?? 30_000;
  const artifactPath = options.artifactPath ? resolve(options.artifactPath) : undefined;
  const initialFixtures = options.fixtures.map((f) => ({ ...f }));
  let fixtures = initialFixtures.map((f) => ({ ...f }));
  const matchCounts = new Map<string, number>();
  const captured: CapturedWireRequest[] = [];
  const gates = new Map<string, InternalGate>();
  const flushedFixtures = new Set<string>();
  let port = requestedPort;
  let baseUrl = `http://${host}:${port}`;
  let writeChain = Promise.resolve();

  const snapshotGate = (g: InternalGate): GateStatusSnapshot => ({
    gateId: g.gateId, fixtureId: g.fixtureId, state: g.state, chunksDelivered: g.chunksDelivered,
    ...(g.chunkIndex !== undefined ? { chunkIndex: g.chunkIndex } : {}), ...(g.eventMatch !== undefined ? { eventMatch: g.eventMatch } : {}), ...(g.waitingSince ? { waitingSince: g.waitingSince } : {}),
  });
  const armGate = (spec: GateRegistrationRequest): GateStatusSnapshot => {
    if (!spec.fixtureId || (spec.chunkIndex === undefined && !spec.eventMatch)) throw new Error("Gate registration requires fixtureId and either chunkIndex or eventMatch.");
    const gateId = spec.gateId ?? `${spec.fixtureId}@${spec.chunkIndex !== undefined ? `chunk:${spec.chunkIndex}` : `event:${spec.eventMatch}`}`;
    const gate: InternalGate = { gateId, fixtureId: spec.fixtureId, chunkIndex: spec.chunkIndex, eventMatch: spec.eventMatch, timeoutMs: spec.timeoutMs ?? defaultTimeout, state: "armed", chunksDelivered: 0 };
    gates.set(gateId, gate); return snapshotGate(gate);
  };
  const seedGates = () => { for (const f of fixtures) if (f.response.releaseAfterChunks !== undefined) for (const chunkIndex of Array.isArray(f.response.releaseAfterChunks) ? f.response.releaseAfterChunks : [f.response.releaseAfterChunks]) armGate({ fixtureId: f.id, chunkIndex }); };
  seedGates();
  const buildArtifact = (): NetworkCaptureArtifact => ({ version: 1, generatedAt: new Date().toISOString(), fixtureHash: computeFixtureDigest(captured), proxy: { host, port, proxyUrl: baseUrl }, records: captured.map((r) => ({ ...r })) });
  const persist = () => { if (artifactPath) writeChain = writeChain.catch(() => undefined).then(() => writeJsonFileAtomically(artifactPath, buildArtifact())); };
  const getGates = () => { const list = [...gates.values()].map(snapshotGate); return { gates: list, waitingFixtureIds: [...new Set(list.filter((g) => g.state === "waiting").map((g) => g.fixtureId))] }; };
  const releaseGate = (fixtureId: string, opts: ReleaseGateOptions = {}) => {
    const mode = opts.mode ?? "step";
    const gate = [...gates.values()].find((g) => g.state === "waiting" && g.fixtureId === fixtureId && (!opts.gateId || g.gateId === opts.gateId));
    if (!gate?.resolveWait) return { released: false, mode };
    if (mode === "flush") flushedFixtures.add(fixtureId);
    clearTimeout(gate.timer); gate.state = mode === "abort" ? "aborted" : mode === "error" ? "errored" : "released";
    const resolveWait = gate.resolveWait; gate.resolveWait = undefined;
    resolveWait({ mode, statusCode: opts.statusCode, errorMessage: opts.errorMessage });
    return { released: true, gateId: gate.gateId, mode };
  };
  const cancelWaitingGates = (reason: string) => { for (const g of gates.values()) { clearTimeout(g.timer); if (g.state === "waiting" && g.resolveWait) { g.state = "aborted"; g.resolveWait({ mode: "abort", errorMessage: reason }); } } };
  const unconsumedRequiredIds = () => fixtures.filter((f) => f.required !== false && (matchCounts.get(f.id) ?? 0) === 0).map((f) => f.id);
  const reset = () => { cancelWaitingGates("Replay server reset"); gates.clear(); flushedFixtures.clear(); matchCounts.clear(); captured.length = 0; fixtures = initialFixtures.map((f) => ({ ...f })); seedGates(); persist(); };
  const assertCleanTeardown = () => {
    const waiting = [...gates.values()].filter((g) => g.state === "waiting").map((g) => g.gateId);
    const unconsumed = unconsumedRequiredIds();
    const unmatched = captured.filter((r) => !r.replay?.fixtureId).map((r) => `${r.method} ${r.path}`);
    const issues = [...(waiting.length ? [`Dangling waiting gates: ${waiting.join(", ")}`] : []), ...(unconsumed.length ? [`Unconsumed required fixtures: ${unconsumed.join(", ")}`] : []), ...(unmatched.length ? [`Unmatched wire requests: ${unmatched.join(", ")}`] : [])];
    if (issues.length) throw new Error(`Controlled replay server teardown check failed:\n- ${issues.join("\n- ")}`);
  };

  async function handleControl(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    const sendJson = (code: number, payload: unknown) => { res.writeHead(code, JSON_HDR); res.end(JSON.stringify(payload)); };
    if (req.method === "GET" && pathname === "/__e2e__/gates") return sendJson(200, getGates());
    if (req.method === "POST" && pathname === "/__e2e__/gates") return sendJson(201, armGate(JSON.parse((await readBody(req)).toString("utf8") || "{}") as GateRegistrationRequest));
    if (req.method === "POST" && pathname.startsWith("/__e2e__/release/")) {
      const fixtureId = decodeURIComponent(pathname.slice("/__e2e__/release/".length));
      const outcome = releaseGate(fixtureId, JSON.parse((await readBody(req)).toString("utf8") || "{}") as ReleaseGateOptions);
      return sendJson(outcome.released ? 200 : 409, { fixtureId, ...outcome });
    }
    if (req.method === "GET" && pathname === "/__e2e__/captured-requests") return sendJson(200, { requests: captured, fixtureMatchCounts: Object.fromEntries(matchCounts), unconsumedRequiredFixtureIds: unconsumedRequiredIds() });
    if (req.method === "POST" && pathname === "/__e2e__/reset") { reset(); return sendJson(200, { reset: true }); }
    sendJson(404, { error: `Unknown control endpoint: ${req.method} ${pathname}` });
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawPath = req.url ?? "/";
    const parsedUrl = new URL(rawPath, baseUrl);
    if (parsedUrl.pathname.startsWith("/__e2e__/")) return handleControl(req, res, parsedUrl.pathname);
    const startedAtMs = Date.now();
    const reqBuf = await readBody(req);
    const reqText = reqBuf.toString("utf8");
    let reqJson: unknown;
    try { reqJson = reqText.trim() ? JSON.parse(reqText) : undefined; } catch { reqJson = undefined; }
    const method = req.method ?? "GET";
    const fixture = fixtures.find((f) => matchesFixture(f, method, rawPath, reqText, reqJson, matchCounts.get(f.id) ?? 0));
    const record: CapturedWireRequest = {
      id: randomUUID(), contentHash: "", method, protocol: "http", host: `${host}:${port}`, path: rawPath, url: parsedUrl.toString(),
      requestHeaders: redactHeaders(req.headers), requestBodyBytes: reqBuf.length,
      ...(reqJson !== undefined ? { requestJson: redactJsonValue(reqJson) } : reqText ? { requestTextPreview: redactTextSecrets(reqText) } : {}),
      responseHeaders: {}, responseBodyBytes: 0, status: "pending", startedAt: new Date(startedAtMs).toISOString(),
    };
    captured.push(record);
    if (!fixture) {
      const errBody = JSON.stringify({ error: { message: `No replay fixture matched ${method} ${rawPath}` } });
      Object.assign(record, { statusCode: 500, statusMessage: "Missing Fixture", responseHeaders: JSON_HDR, responseBodyBytes: Buffer.byteLength(errBody, "utf8"), responseTextPreview: errBody, status: "error", error: `Unmatched replay request: ${method} ${rawPath}`, completedAt: new Date().toISOString(), durationMs: Math.max(0, Date.now() - startedAtMs) });
      record.contentHash = computeRecordDigest(record);
      res.writeHead(500, "Missing Fixture", JSON_HDR); res.end(errBody); persist();
      return;
    }
    matchCounts.set(fixture.id, (matchCounts.get(fixture.id) ?? 0) + 1);
    record.replay = { fixtureId: fixture.id, closeMode: fixture.response.closeMode ?? "end" };
    const chunks = fixture.response.chunks ?? (fixture.response.body !== undefined ? [{ chunk: fixture.response.body }] : []);
    let headersSent = false;
    const ensureHeaders = (code = fixture.response.statusCode, msg = fixture.response.statusMessage ?? "OK", extra?: Record<string, string>) => {
      if (headersSent) return;
      headersSent = true;
      const merged = { ...fixture.response.headers, ...extra };
      Object.assign(record, { statusCode: code, statusMessage: msg, responseHeaders: redactHeaders(merged) });
      res.writeHead(code, msg, merged); res.flushHeaders();
    };
    const delivered: string[] = [];
    const timeline: NonNullable<CapturedWireRequest["responseChunkTimeline"]> = [];
    let lastMs = startedAtMs;
    let faulted = false;
    for (let i = 0; i < chunks.length; i += 1) {
      const entry = chunks[i]!;
      const gate = !flushedFixtures.has(fixture.id) ? [...gates.values()].find((g) => g.state === "armed" && g.fixtureId === fixture.id && (g.chunkIndex === i || (g.eventMatch !== undefined && entry.chunk.includes(g.eventMatch)))) : undefined;
      if (gate) {
        const decision = await pauseAtGate(gate, i, res);
        if (decision.mode === "abort" || decision.mode === "error") {
          faulted = true;
          const message = decision.errorMessage ?? `Injected ${decision.mode} at gate "${gate.gateId}"`;
          record.status = "error"; record.error = message; record.replay.closeMode = decision.mode === "abort" ? "destroy" : "error";
          if (decision.mode === "abort") { if (!headersSent) ensureHeaders(); res.destroy(); }
          else if (!headersSent) { const p = JSON.stringify({ type: "error", error: { type: "api_error", message } }); ensureHeaders(decision.statusCode ?? 500, "Injected Error", JSON_HDR); delivered.push(p); res.end(p); }
          else { const e = sseFrame("error", { type: "error", error: { type: "stream_error", message } }); delivered.push(e); await writeChunk(res, e).catch(() => undefined); res.end(); }
          break;
        }
      }
      if (entry.delayMs && entry.delayMs > 0) await new Promise((done) => setTimeout(done, entry.delayMs));
      ensureHeaders();
      const nowMs = Date.now();
      await writeChunk(res, entry.chunk);
      delivered.push(entry.chunk);
      timeline.push({ delayMs: Math.max(0, nowMs - lastMs), offsetMs: Math.max(0, nowMs - startedAtMs), byteLength: Buffer.byteLength(entry.chunk, "utf8"), chunk: entry.chunk });
      lastMs = nowMs;
    }
    if (!faulted) {
      ensureHeaders();
      if (fixture.response.closeMode === "destroy") { record.status = "error"; record.error = "Replay fixture destroyed response stream"; res.destroy(); }
      else { record.status = "complete"; res.end(); }
    }
    const combined = delivered.join("");
    record.responseBodyBytes = Buffer.byteLength(combined, "utf8");
    record.responseTextPreview = redactTextSecrets(combined);
    if ((record.responseHeaders["content-type"] ?? "").toLowerCase().includes("text/event-stream")) { record.responseChunkTimeline = redactSseTimeline(timeline); record.responseEvents = parseSseEvents(record.responseTextPreview); }
    record.completedAt = new Date().toISOString(); record.durationMs = Math.max(0, Date.now() - startedAtMs); record.contentHash = computeRecordDigest(record);
    persist();
  }

  const server: Server = createServer((req, res) => {
    void handleRequest(req, res).catch((err: unknown) => {
      if (!res.headersSent) res.writeHead(500, JSON_HDR);
      if (!res.writableEnded && !res.destroyed) res.end(JSON.stringify({ error: { message: err instanceof Error ? err.message : String(err) } }));
    });
  });
  server.listen(requestedPort, host);
  await once(server, "listening");
  const address = server.address() as AddressInfo | null;
  if (!address) throw new Error("Controlled replay server did not expose a loopback TCP address.");
  port = address.port; baseUrl = `http://${host}:${port}`;
  persist(); await writeChain;

  return {
    host, port, baseUrl, artifactPath, armGate, getGates, releaseGate, reset, assertCleanTeardown,
    getCapturedRequests: () => captured.map((r) => ({ ...r })),
    getArtifact: buildArtifact,
    async stop(stopOpts: { assertClean?: boolean } = {}) {
      let teardownError: Error | undefined;
      if (stopOpts.assertClean) { try { assertCleanTeardown(); } catch (e) { teardownError = e instanceof Error ? e : new Error(String(e)); } }
      cancelWaitingGates("Replay server stopped");
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      persist(); await writeChain;
      if (teardownError) throw teardownError;
    },
  };
}

async function controlFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Replay control call failed (${response.status}) at ${url}: ${await response.text()}`);
  return (await response.json()) as T;
}
export const armReplayGate = (baseUrl: string, spec: GateRegistrationRequest) => controlFetch<GateStatusSnapshot>(`${baseUrl}/__e2e__/gates`, { method: "POST", headers: JSON_HDR, body: JSON.stringify(spec) });
export const getReplayGates = (baseUrl: string) => controlFetch<{ gates: GateStatusSnapshot[]; waitingFixtureIds: string[] }>(`${baseUrl}/__e2e__/gates`);
export const releaseReplayGate = (baseUrl: string, fixtureId: string, options: ReleaseGateOptions = {}) => controlFetch<{ released: boolean; fixtureId: string; gateId?: string; mode: string }>(`${baseUrl}/__e2e__/release/${encodeURIComponent(fixtureId)}`, { method: "POST", headers: JSON_HDR, body: JSON.stringify(options) });
export const fetchCapturedRequests = (baseUrl: string) => controlFetch<{ requests: CapturedWireRequest[]; fixtureMatchCounts: Record<string, number>; unconsumedRequiredFixtureIds: string[] }>(`${baseUrl}/__e2e__/captured-requests`);
export const resetReplayServer = async (baseUrl: string): Promise<void> => { await controlFetch<{ reset: boolean }>(`${baseUrl}/__e2e__/reset`, { method: "POST" }); };
export async function waitForReplayGate(baseUrl: string, fixtureId: string, options: { gateId?: string; timeoutMs?: number; pollIntervalMs?: number } = {}): Promise<GateStatusSnapshot> {
  const deadline = Date.now() + (options.timeoutMs ?? 10_000);
  while (Date.now() <= deadline) {
    const { gates } = await getReplayGates(baseUrl);
    const hit = gates.find((g) => g.state === "waiting" && g.fixtureId === fixtureId && (!options.gateId || g.gateId === options.gateId));
    if (hit) return hit;
    await new Promise((done) => setTimeout(done, options.pollIntervalMs ?? 20));
  }
  throw new Error(`Timed out waiting for replay gate on fixture "${fixtureId}"`);
}
