// MCP tools through the Engine API (specs/engine-api-mcp-tools.md): Main's router (key checks,
// routing across windows, claims that refuse late runs, cancellation, window loss, engine restarts,
// limits, per-key rules and block), the key store's tool access, and the window's pure helpers.
// Run: pnpm exec tsx --test tests/engine-api-mcp-tools.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ApiToolWindowRequest, OrvletEngineApiToolsEvent } from "../packages/shared/src/engine-api-tools.ts";
import { orvletEngineOutputMessageSchema } from "../packages/shared/src/orvlet-engine.ts";
import { OrvletEngineApiTools, fitApiToolsResult, dropInvalidApiToolExtras, type ApiToolsResult } from "../packages/desktop/src/main/orvletEngineApiTools.ts";
import { createOrvletEngineApiKeys } from "../packages/desktop/src/main/orvletEngineApiKeys.ts";
import {
  apiToolArgumentsPreview,
  apiToolResultText,
  findApiToolProject,
} from "../packages/ui/src/api-tools/apiToolApprovals.ts";

const KEY = "uk_00000000000000a1";
const workspace = { workspacePath: "/Users/me/project", name: "project" };
const id = (n: number) => `at_${String(n).padStart(24, "0")}`;
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

function harness(options: { access?: "none" | "ok" | "blocked"; windows?: number[]; timeoutMs?: number; runTimeoutMs?: number; allowed?: boolean;
  projectRules?: boolean } = {}) {
  const sent: Array<{ windowId: number; request: ApiToolWindowRequest }> = [];
  const cancelled: string[] = [];
  const replies: ApiToolsResult[] = [];
  const remembered: string[] = [];
  const dropped: string[] = [];
  const blocked: string[] = [];
  const notified: string[] = [];
  const windows = options.windows ?? [1];
  const tools = new OrvletEngineApiTools({
    keys: {
      toolAccess: async () =>
        options.access === "none"
          ? null
          : { name: "Editor", workspace, blocked: options.access === "blocked", useProjectRules: options.projectRules === true,
              allowRule: () => (options.allowed === true ? { fingerprint: "f".repeat(64) } : null) },
      rememberToolRule: async (_key, server, tool, fingerprint) => void remembered.push(`${server}/${tool}/${fingerprint.slice(0, 4)}`),
      dropToolRule: async (_key, server, tool) => void dropped.push(`${server}/${tool}`),
      blockTools: async (key) => void blocked.push(key),
    },
    windows: {
      order: () => windows,
      send: (windowId, request) => {
        sent.push({ windowId, request });
        return true;
      },
      cancel: (_windowId, requestId) => void cancelled.push(requestId),
    },
    reply: async (result) => void replies.push(result),
    notify: (keyName) => void notified.push(keyName),
    logger: { info() {}, warn() {} },
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.runTimeoutMs ? { runTimeoutMs: options.runTimeoutMs } : {}),
  });
  return { tools, sent, cancelled, replies, remembered, dropped, blocked, notified };
}

const call = (n: number): OrvletEngineApiToolsEvent => ({
  id: id(n), op: "call", keyId: KEY, requestId: "resp_1", server: "files", tool: "read_file", arguments: '{"path":"a.txt"}',
});

test("a key without MCP access is refused without asking a window", async () => {
  const { tools, sent, replies } = harness({ access: "none" });
  await tools.handle(call(1));
  assert.deepEqual(replies, [{ id: id(1), refused: "This API key may not use MCP tools." }]);
  assert.equal(sent.length, 0);
});

test("windows are asked front to back; not-here goes on; none left refuses", async () => {
  const { tools, sent, replies } = harness({ windows: [7, 8] });
  const pending = tools.handle({ id: id(2), op: "list", keyId: KEY, requestId: "resp_1", server: "files" });
  await tick();
  tools.resolve(7, { requestId: sent[0]!.request.requestId, outcome: "not-here" });
  await tick();
  assert.equal(sent[1]?.windowId, 8);
  tools.resolve(8, { requestId: sent[1]!.request.requestId, outcome: "done", tools: [{ name: "read_file", inputSchema: { type: "object" } }] });
  await pending;
  assert.deepEqual(replies[0], { id: id(2), tools: [{ name: "read_file", inputSchema: { type: "object" } }] });

  const empty = harness({ windows: [] });
  await empty.tools.handle(call(3));
  assert.equal(empty.replies[0]?.refused, "Open project in Orvlet to use its MCP servers from the API.");
});

test("an approved call is claimed once, run, and 'Allow for this key' is remembered", async () => {
  const { tools, sent, replies, remembered, notified } = harness();
  const pending = tools.handle(call(4));
  await tick();
  const request = sent[0]!.request;
  assert.deepEqual(request.arguments, { path: "a.txt" });
  assert.equal(request.allowForKey, false);
  assert.deepEqual(notified, ["Editor"], "the user is told a call waits");
  assert.equal(tools.claim(2, request.requestId), false, "another window cannot claim it");
  assert.equal(tools.claim(1, request.requestId), true);
  assert.equal(tools.claim(1, request.requestId), false, "a claim is granted once");
  tools.resolve(1, { requestId: request.requestId, outcome: "done", output: "hello", remember: "allow", ruleFingerprint: "a".repeat(64) });
  await pending;
  assert.deepEqual(replies, [{ id: id(4), output: "hello" }]);
  assert.deepEqual(remembered, ["files/read_file/aaaa"], "the rule keeps what the server offered");
});

test("an unanswered call is refused at the timeout, and a late approval never runs", async () => {
  const { tools, sent, replies, cancelled } = harness({ timeoutMs: 30 });
  await tools.handle(call(5));
  assert.deepEqual(replies, [{ id: id(5), refused: "Nobody approved it in time." }]);
  const request = sent[0]!.request;
  assert.deepEqual(cancelled, [request.requestId], "the window drops its approval");
  assert.equal(tools.claim(1, request.requestId), false);
  tools.resolve(1, { requestId: request.requestId, outcome: "done", output: "late" });
  assert.equal(replies.length, 1);
});

test("a cancelled API request, a closed window and an engine restart refuse what waits", async () => {
  const cancelledRequest = harness();
  const pending = cancelledRequest.tools.handle(call(6));
  await tick();
  await cancelledRequest.tools.handle({ id: id(6), op: "cancel" });
  await pending;
  assert.equal(cancelledRequest.tools.claim(1, cancelledRequest.sent[0]!.request.requestId), false);
  assert.equal(cancelledRequest.replies.length, 0, "the engine no longer waits, so nothing is sent back");

  const closed = harness();
  const waiting = closed.tools.handle(call(7));
  await tick();
  closed.tools.forgetWindow(1);
  await waiting;
  assert.equal(closed.replies[0]?.refused, "Nobody approved it in time.");

  const restarted = harness();
  const before = restarted.tools.handle(call(8));
  await tick();
  restarted.tools.reset();
  await before;
  assert.equal(restarted.tools.claim(1, restarted.sent[0]!.request.requestId), false);
});

test("blocking, per-key limits and argument checks", async () => {
  const blocking = harness();
  const pending = blocking.tools.handle(call(9));
  await tick();
  blocking.tools.resolve(1, { requestId: blocking.sent[0]!.request.requestId, outcome: "refused", message: "Blocked.", remember: "block" });
  await pending;
  assert.deepEqual(blocking.blocked, [KEY]);

  const blocked = harness({ access: "blocked" });
  await blocked.tools.handle(call(10));
  assert.equal(blocked.replies[0]?.refused, "Tool calls from this key are blocked in Orvlet.");

  const busy = harness();
  const first = busy.tools.handle(call(11));
  const second = busy.tools.handle(call(12));
  await tick();
  await busy.tools.handle(call(13));
  assert.equal(busy.replies.find((reply) => reply.id === id(13))?.refused, "Too many tool calls from this key.");
  busy.tools.reset();
  await Promise.all([first, second]);

  const bad = harness();
  await bad.tools.handle({ ...call(14), arguments: "[1,2]" } as OrvletEngineApiToolsEvent);
  assert.equal(bad.replies[0]?.refused, "The tool's arguments are not a JSON object.");

  const ruled = harness({ allowed: true });
  const auto = ruled.tools.handle(call(15));
  await tick();
  assert.equal(ruled.sent[0]?.request.allowForKey, true);
  assert.equal(ruled.sent[0]?.request.ruleFingerprint, "f".repeat(64));
  assert.deepEqual(ruled.notified, [], "a per-key rule asks nobody");
  ruled.tools.resolve(1, { requestId: ruled.sent[0]!.request.requestId, outcome: "done", output: "ok", dropRule: true });
  await auto;
  assert.deepEqual(ruled.dropped, ["files/read_file"], "a rule for a changed server is dropped");
});

test("claims: never after the deadline; given back, the call waits again; a claimed run that overstays is unknown", async () => {
  const late = harness({ timeoutMs: 40 });
  const expired = late.tools.handle(call(20));
  await tick();
  const request = late.sent[0]!.request;
  assert.equal(late.sent[0]!.request.useProjectRules, false, "project rules apply only with the key's opt-in");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(late.tools.claim(1, request.requestId), false);
  await expired;

  const back = harness({ timeoutMs: 80 });
  const waiting = back.tools.handle(call(21));
  await tick();
  const second = back.sent[0]!.request;
  assert.equal(back.tools.claim(1, second.requestId), true);
  back.tools.unclaim(1, second.requestId);
  await waiting;
  assert.equal(back.replies[0]?.refused, "Nobody approved it in time.", "given back, the call timed out like any approval");

  const slow = harness({ runTimeoutMs: 30 });
  const running = slow.tools.handle(call(22));
  await tick();
  const third = slow.sent[0]!.request;
  assert.equal(slow.tools.claim(1, third.requestId), true);
  await running;
  assert.match(slow.replies[0]?.refused ?? "", /outcome is unknown/u);
  assert.deepEqual(slow.cancelled, [third.requestId]);
});

test("tool lists count toward the per-minute limit", async () => {
  const lists = harness();
  for (let n = 0; n < 30; n += 1) {
    const pending = lists.tools.handle({ id: id(100 + n), op: "list", keyId: KEY, requestId: "r", server: "files" });
    await tick();
    lists.tools.resolve(1, { requestId: lists.sent.at(-1)!.request.requestId, outcome: "done", tools: [] });
    await pending;
  }
  await lists.tools.handle({ id: id(200), op: "list", keyId: KEY, requestId: "r", server: "files" });
  assert.equal(lists.replies.at(-1)?.refused, "Too many tool calls from this key.");
});

test("the key store grants tool access only with the mcp scope and a project", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-api-tools-"));
  try {
    const engine = { apiKeys: async () => undefined };
    const keys = createOrvletEngineApiKeys({ engine, filePath: join(home, "engine-api-keys.json"), logger: { info() {}, warn() {} } });
    await assert.rejects(keys.create({ name: "No project", scopes: ["inference", "mcp"] }), /Choose the project/u);
    const plain = await keys.create({ name: "Plain", scopes: ["inference"] });
    assert.equal(await keys.toolAccess(plain.view.keys[0]!.id), null);
    const created = await keys.create({ name: "Tools", scopes: ["inference", "mcp"], workspace });
    const toolKey = created.view.keys.find((key) => key.name === "Tools")!;
    const access = await keys.toolAccess(toolKey.id);
    assert.deepEqual(access?.workspace, workspace);
    assert.equal(access?.allowRule("files", "read_file"), null);
    await keys.rememberToolRule(toolKey.id, "files", "read_file", "b".repeat(64));
    await keys.blockTools(toolKey.id);
    const later = await keys.toolAccess(toolKey.id);
    assert.deepEqual(later?.allowRule("files", "read_file"), { fingerprint: "b".repeat(64) });
    assert.equal(later?.allowRule("files", "write_file"), null);
    assert.equal(later?.useProjectRules, false, "off unless the key opts in");
    assert.equal(later?.blocked, true);
    const listed = (await keys.view()).keys.find((key) => key.id === toolKey.id)!;
    assert.deepEqual(listed.toolRules, ["files / read_file"]);
    assert.equal(listed.toolsBlocked, true);
    const reset = await keys.resetTools(toolKey.id);
    const cleared = reset.keys.find((key) => key.id === toolKey.id)!;
    assert.deepEqual(cleared.toolRules, []);
    assert.equal(cleared.toolsBlocked, false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("protocol shapes and the window's helpers", () => {
  assert.ok(orvletEngineOutputMessageSchema.safeParse({ type: "event", event: "apiTools", apiTools: { id: id(1), op: "cancel" } }).success);
  assert.ok(!orvletEngineOutputMessageSchema.safeParse({ type: "event", event: "apiTools", apiTools: { id: id(1), op: "call", keyId: "ak_00000000000000a1",
    requestId: "r", server: "s", tool: "t", arguments: "{}" } }).success, "agent keys never ask for tools");
  const projects = [
    { workspacePath: "/Users/me/project", endpointKey: "remote-1" },
    { workspacePath: "/Users/me/project" },
  ];
  assert.equal(findApiToolProject(projects, { workspacePath: "/Users/me/project" }), projects[1], "a remote project with the same path never matches");
  assert.equal(findApiToolProject([{ workspacePath: "/a", workspaceIdentity: "id-1" }], { workspacePath: "/a" }), undefined);
  assert.equal(apiToolResultText({ content: [{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }] }), "a\nb");
  assert.equal(apiToolResultText({ content: [], structuredContent: { x: 1 }, isError: true }), 'Error: {"x":1}');
  assert.ok(apiToolArgumentsPreview({ text: "x".repeat(5_000) }).endsWith("… (cut)"));
});

const sha = (c: string) => c.repeat(64);
const lineLength = (result: ApiToolsResult) =>
  Buffer.byteLength(JSON.stringify({ type: "request", id: "00000000-0000-0000-0000-000000000000", method: "apiToolsResult", params: { apiToolsResult: result } })) + 1;

test("fitApiToolsResult drops artifact data first (largest first), then cuts the output, then drops sources", () => {
  const big = "A".repeat(40_000);
  const small = "B".repeat(8_000);
  const artifacts = [
    { type: "image" as const, mimeType: "image/png", sha256: sha("a"), bytes: 30_000, data: small },
    { type: "audio" as const, mimeType: "audio/wav", sha256: sha("b"), bytes: 30_000, data: big },
  ];
  const sources = [{ type: "resource_link" as const, uri: "https://example.com/a", title: "A" }];
  const limit = 40_000;
  // 1. dropping the largest artifact's data is enough.
  const first = fitApiToolsResult({ id: id(1), output: "hi", sources, artifacts }, limit);
  assert.ok(lineLength(first) <= limit);
  assert.equal(first.output, "hi");
  assert.equal(first.artifacts?.[1]?.data, undefined);
  assert.equal(first.artifacts?.[1]?.dataOmitted, true);
  assert.equal(first.artifacts?.[1]?.sha256, sha("b"));
  assert.equal(first.artifacts?.[0]?.data, small, "the smaller artifact keeps its data");
  assert.equal(first.sources?.length, 1);
  // 2. all data dropped, output still too long: it is cut and marked, sources stay.
  const second = fitApiToolsResult({ id: id(2), output: "x".repeat(120_000), sources, artifacts }, limit);
  assert.ok(lineLength(second) <= limit);
  assert.ok(second.output?.endsWith("(cut: the tool's output was longer)"));
  assert.ok(artifacts.every((_, index) => second.artifacts?.[index]?.dataOmitted === true));
  assert.equal(second.sources?.length, 1);
  // 3. sources too big for even the cut mark: dropped from the end.
  const many = Array.from({ length: 32 }, (_, index) => ({ type: "resource_link" as const, uri: `https://example.com/${index}/${"u".repeat(3_000)}` }));
  const third = fitApiToolsResult({ id: id(3), output: "text", sources: many }, 20_000);
  assert.ok(lineLength(third) <= 20_000);
  assert.ok((third.sources?.length ?? 0) < 32 && (third.sources?.length ?? 0) > 0);
  assert.deepEqual(third.sources, many.slice(0, third.sources?.length));
  // no extras: unchanged shape
  assert.deepEqual(fitApiToolsResult({ id: id(4), output: "ok" }), { id: id(4), output: "ok" });
});

test("sources and artifacts pass from the window response to the engine result; invalid entries are dropped", async () => {
  const { tools, sent, replies } = harness();
  const pending = tools.handle(call(40));
  await tick();
  const request = sent[0]!.request;
  assert.equal(tools.claim(1, request.requestId), true);
  const source = { type: "resource_link", uri: "https://example.com/x", title: "X" };
  const artifact = { type: "image", mimeType: "image/png", sha256: sha("c"), bytes: 3, data: "AAEC" };
  const response = dropInvalidApiToolExtras({
    requestId: request.requestId, outcome: "done", output: "found",
    sources: [source, { type: "bogus", uri: "z" }],
    artifacts: [artifact, { type: "image", mimeType: "image/png", sha256: "short", bytes: 3 }],
  }) as Parameters<typeof tools.resolve>[1];
  tools.resolve(1, response);
  await pending;
  assert.deepEqual(replies, [{ id: id(40), output: "found", sources: [source], artifacts: [artifact] }]);
});
