// Row 3105: `_x.ai/ask_user_question` validation and answer mapping, plus the real ACP client's
// admission over a synthetic stdio peer (no model, no provider).
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { buildMcpElicitationForm } from "@orvlet/shared/mcp-elicitation";
import type { ExternalAgentElicitationRequest } from "@orvlet/contracts";
import { AcpAgentConnection } from "../src/external-agent/acp-connection.ts";
import { askUserQuestionAsElicitation, askUserQuestionResponse, parseAskUserQuestion } from "../src/external-agent/acp-ask-user-question.ts";
import { JsonRpcResponseError } from "../src/external-agent/json-rpc-peer.ts";

const PARAMS = {
  sessionId: "s1",
  toolCallId: "t1",
  mode: "default",
  questions: [
    { id: "a", question: "Pick one", multiSelect: null, options: [{ label: "A", description: "first" }, { label: "B" }] },
    { question: "Pick many", multiSelect: true, options: [{ label: "X" }, { label: "Y" }] },
    { question: "Say something", options: [] },
  ],
};

test("both recorded shapes parse; the form is a standard bounded elicitation form", () => {
  const bare = parseAskUserQuestion(PARAMS);
  assert.deepEqual(parseAskUserQuestion({ method: "x.ai/ask_user_question", params: PARAMS }), bare);
  const params = askUserQuestionAsElicitation(bare);
  assert.equal(params.mode, "form");
  assert.equal(params.toolCallId, "t1");
  const form = buildMcpElicitationForm({ serverName: "Grok", message: params.message, requestedSchema: params.requestedSchema, source: "agent" });
  assert.deepEqual(form.fields.map((field) => [field.name, field.kind, field.required]), [["q1", "choice", true], ["q2", "multiChoice", true], ["q3", "text", true]]);
  assert.deepEqual(form.fields[0]!.kind === "choice" && form.fields[0]!.options, [{ value: "A", label: "A — first" }, { value: "B", label: "B" }]);
});

for (const [name, params] of [
  ["missing tool call", { ...PARAMS, toolCallId: undefined }],
  ["no questions", { ...PARAMS, questions: [] }],
  ["duplicate questions", { ...PARAMS, questions: [PARAMS.questions[0], PARAMS.questions[0]] }],
  ["duplicate labels", { ...PARAMS, questions: [{ question: "Q", options: [{ label: "A" }, { label: "A" }] }] }],
  ["bad mode", { ...PARAMS, mode: "auto" }],
  ["bad wrapper", { method: "x.ai/exit_plan_mode", params: PARAMS }],
  ["non-boolean multiSelect", { ...PARAMS, questions: [{ question: "Q", multiSelect: "yes", options: [{ label: "A" }] }] }],
] as const) {
  test(`refuses ${name} with -32602`, () => {
    assert.throws(() => parseAskUserQuestion(params), (error: unknown) => error instanceof JsonRpcResponseError && error.code === -32602);
  });
}

test("only offered labels form an answer; everything else is the cancelled acknowledgement", () => {
  const request = parseAskUserQuestion(PARAMS);
  assert.deepEqual(askUserQuestionResponse(request, { action: "accept", content: { q1: "B", q2: ["Y", "X"], q3: "hi" } }), {
    outcome: "accepted",
    answers: { "Pick one": ["B"], "Pick many": ["Y", "X"], "Say something": ["Other"] },
    annotations: { "Say something": { notes: "hi" } },
  });
  for (const content of [{ q1: "Z", q2: ["X"], q3: "hi" }, { q1: "A", q2: [], q3: "hi" }, { q1: "A", q2: ["X"], q3: "" }, { q1: "A", q2: "X", q3: "hi" }]) {
    assert.deepEqual(askUserQuestionResponse(request, { action: "accept", content }), { outcome: "cancelled" });
  }
  assert.deepEqual(askUserQuestionResponse(request, { action: "decline" }), { outcome: "cancelled" });
  assert.deepEqual(askUserQuestionResponse(request, { action: "cancel" }), { outcome: "cancelled" });
});

test("literal prototype-like question names survive answer JSON serialization", () => {
  const request = parseAskUserQuestion({ ...PARAMS, questions: [
    { question: "__proto__", options: [{ label: "A" }] },
    { question: "constructor", options: [] },
  ] });
  const result = JSON.parse(JSON.stringify(askUserQuestionResponse(request, {
    action: "accept", content: { q1: "A", q2: "literal note" },
  })));
  assert.equal(result.outcome, "accepted");
  assert.equal(Object.hasOwn(result.answers, "__proto__"), true);
  assert.deepEqual(result.answers.__proto__, ["A"]);
  assert.deepEqual(result.answers.constructor, ["Other"]);
  assert.deepEqual(result.annotations.constructor, { notes: "literal note" });
});

const PEER = `
import { appendFile } from "node:fs/promises";
import { createInterface } from "node:readline";
const [log, sessionOverride] = process.argv.slice(2);
const send = (v) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...v }) + "\\n");
let promptId;
createInterface({ input: process.stdin }).on("line", async (line) => {
  const m = JSON.parse(line);
  await appendFile(log, JSON.stringify(m) + "\\n");
  if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (m.method === "session/new") send({ id: m.id, result: { sessionId: "s1" } });
  else if (m.method === "session/prompt") {
    promptId = m.id;
    send({ id: "q", method: "_x.ai/ask_user_question", params: { method: "x.ai/ask_user_question", params: { sessionId: sessionOverride || "s1", toolCallId: "t1", mode: "plan", questions: [{ question: "Pick", options: [{ label: "A" }] }] } } });
  } else if (!m.method && m.id === "q") send({ id: promptId, result: { stopReason: "end_turn" } });
});
`;

for (const [name, elicitation, session, expectCode] of [
  ["no explicit-answer handler keeps method-not-found", false, "", -32601],
  ["a question for another session is refused", true, "other", -32602],
] as const) {
  test(`ACP client: ${name}`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "acp-xai-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const script = join(dir, "peer.mjs");
    const log = join(dir, "wire.jsonl");
    await writeFile(script, PEER);
    const connection = await AcpAgentConnection.start({ agentId: "peer", title: "Peer", command: process.execPath, args: [script, log, session], cwd: dir, env: {}, clientVersion: "test", installHint: "synthetic", elicitation });
    t.after(() => connection.close());
    const sessionId = await connection.newSession(dir);
    let asked = 0;
    await connection.prompt({ sessionId, prompt: [{ type: "text", text: "ask" }], signal: new AbortController().signal, handlers: {
      onUpdate: () => undefined, onNotice: () => undefined, requestPermission: async () => "reject",
      requestElicitation: async () => { asked++; return { action: "accept", content: { q1: "A" } }; },
    } });
    assert.equal(asked, 0);
    const wire = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(wire.find((message) => message.id === "q")?.error?.code, expectCode);
  });
}

test("ACP client: an accepted answer returns the offered labels with the native identity", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "acp-xai-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, "peer.mjs");
  const log = join(dir, "wire.jsonl");
  await writeFile(script, PEER);
  const connection = await AcpAgentConnection.start({ agentId: "peer", title: "Peer", command: process.execPath, args: [script, log, ""], cwd: dir, env: {}, clientVersion: "test", installHint: "synthetic", elicitation: true });
  t.after(() => connection.close());
  const sessionId = await connection.newSession(dir);
  let seen: ExternalAgentElicitationRequest | undefined;
  await connection.prompt({ sessionId, prompt: [{ type: "text", text: "ask" }], signal: new AbortController().signal, handlers: {
    onUpdate: () => undefined, onNotice: () => undefined, requestPermission: async () => "reject",
    requestElicitation: async (request) => { seen = request; return { action: "accept", content: { q1: "A" } }; },
  } });
  assert.equal(seen?.mode, "form");
  assert.equal(seen?.correlation?.sessionId, "s1");
  assert.equal(seen?.correlation?.toolCallId, "t1");
  assert.equal(seen?.correlation?.rpcId, "q");
  const wire = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(wire.find((message) => message.id === "q")?.result, { outcome: "accepted", answers: { Pick: ["A"] } });
});
