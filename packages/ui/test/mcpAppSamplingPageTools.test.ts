/**
 * Row 1621 sampling + page-registered tools: pure protocol validation and the
 * namespace/registry owner (specs/mcp-apps.md, "Sampling and page-registered
 * tools"). Parent-authored replacement for a lane-reported suite that never
 * existed in the tree; covers the pure modules only — bridge handler behavior
 * is exercised by the mcpAppBridge/coedit suites.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  McpAppPageToolRegistry,
  mcpAppPageToolExposedName,
  mcpAppPageToolNamespace,
  pageToolErrorResult,
  parsePageToolRegistration,
  parsePageToolResult,
  parsePageToolUnregistration,
  previewPageToolArguments,
  serializePageToolArguments,
} from "../src/artifacts/mcpAppPageTools.js";
import {
  buildSamplingResult,
  parseMcpAppSamplingRequest,
  summarizeSamplingRequest,
} from "../src/artifacts/mcpAppSampling.js";

const text = (value: string) => ({ type: "text", text: value });

test("sampling: a bounded text-only request parses with its character count", () => {
  const parsed = parseMcpAppSamplingRequest({
    messages: [
      { role: "user", content: text("hello") },
      { role: "assistant", content: [text("hi"), text("there")] },
    ],
    systemPrompt: "be brief",
    maxTokens: 256,
    temperature: 0.5,
    stopSequences: ["END"],
  });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.value.messages.length, 2);
  assert.equal(parsed.value.messages[1]?.text, "hi\nthere");
  assert.equal(parsed.value.textCharacters, "hello".length + "hi\nthere".length);
  assert.equal(parsed.value.maxTokens, 256);
  assert.deepEqual(parsed.value.stopSequences, ["END"]);
});

test("sampling: tools, non-text content, and out-of-bound requests refuse whole", () => {
  const base = { messages: [{ role: "user", content: text("x") }], maxTokens: 10 };
  assert.equal(parseMcpAppSamplingRequest({ ...base, tools: [] }).ok, false);
  assert.equal(parseMcpAppSamplingRequest({ ...base, toolChoice: "auto" }).ok, false);
  assert.equal(
    parseMcpAppSamplingRequest({
      messages: [{ role: "user", content: { type: "image", data: "…" } }],
      maxTokens: 10,
    }).ok,
    false,
  );
  assert.equal(parseMcpAppSamplingRequest({ messages: [], maxTokens: 10 }).ok, false);
  assert.equal(
    parseMcpAppSamplingRequest({
      messages: Array.from({ length: 17 }, () => ({ role: "user", content: text("x") })),
      maxTokens: 10,
    }).ok,
    false,
  );
  assert.equal(parseMcpAppSamplingRequest({ ...base, maxTokens: 0 }).ok, false);
  assert.equal(parseMcpAppSamplingRequest({ ...base, maxTokens: 2049 }).ok, false);
  assert.equal(parseMcpAppSamplingRequest({ ...base, maxTokens: 1.5 }).ok, false);
  assert.equal(parseMcpAppSamplingRequest({ ...base, temperature: 2.5 }).ok, false);
  assert.equal(
    parseMcpAppSamplingRequest({
      messages: [{ role: "user", content: text("x".repeat(32_001)) }],
      maxTokens: 10,
    }).ok,
    false,
  );
  assert.equal(
    parseMcpAppSamplingRequest({ ...base, messages: [{ role: "system", content: text("x") }] }).ok,
    false,
  );
});

test("sampling: the approval summary names counts and bounds; the result is an MCP CreateMessageResult", () => {
  const parsed = parseMcpAppSamplingRequest({
    messages: [{ role: "user", content: text("question?") }],
    maxTokens: 128,
  });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const summary = summarizeSamplingRequest({ serverName: "demo", request: parsed.value });
  assert.match(summary.title, /demo/);
  assert.match(summary.description, /1 message/);
  assert.match(summary.description, /128 output tokens/);
  assert.deepEqual(buildSamplingResult("some-model", "answer"), {
    model: "some-model",
    role: "assistant",
    content: { type: "text", text: "answer" },
    stopReason: "endTurn",
  });
});

test("page tools: exposed names are namespaced and cannot shadow a built-in", () => {
  assert.equal(mcpAppPageToolNamespace("My Server!"), "mcpapp__My_Server___");
  const exposed = mcpAppPageToolExposedName("demo", "read_file");
  assert.equal(exposed, "mcpapp__demo__read_file");
  assert.notEqual(exposed, "read_file");
  // Sanitization collapses repeated underscores; two page names exposing the
  // same name (a__b and a_b) refuse at registration.
  const clash = parsePageToolRegistration(
    {
      tools: [
        { name: "a__b", inputSchema: { type: "object" } },
        { name: "a_b", inputSchema: { type: "object" } },
      ],
    },
    "demo",
  );
  assert.equal(clash.ok, false);
});

test("page tools: registration is all-or-nothing and bounded", () => {
  const good = parsePageToolRegistration(
    { tools: [{ name: "ping", description: "Ping.", inputSchema: { type: "object", properties: {} } }] },
    "demo",
  );
  assert.equal(good.ok, true);
  if (good.ok) {
    assert.equal(good.value[0]?.exposedName, "mcpapp__demo__ping");
    assert.equal(good.value[0]?.description, "Ping.");
  }
  assert.equal(
    parsePageToolRegistration(
      {
        tools: [
          { name: "ok", inputSchema: { type: "object" } },
          { name: "1bad", inputSchema: { type: "object" } },
        ],
      },
      "demo",
    ).ok,
    false,
  );
  assert.equal(
    parsePageToolRegistration(
      {
        tools: [
          { name: "dup", inputSchema: { type: "object" } },
          { name: "dup", inputSchema: { type: "object" } },
        ],
      },
      "demo",
    ).ok,
    false,
  );
  assert.equal(
    parsePageToolRegistration({ tools: [{ name: "x", inputSchema: { type: "array" } }] }, "demo").ok,
    false,
  );
  assert.equal(
    parsePageToolRegistration(
      { tools: Array.from({ length: 17 }, (_, i) => ({ name: `t${i}`, inputSchema: { type: "object" } })) },
      "demo",
    ).ok,
    false,
  );
});

test("page tools: the registry is the single owner — atomic replace, subset remove, clear, lookup", () => {
  const registry = new McpAppPageToolRegistry();
  const parsed = parsePageToolRegistration(
    {
      tools: [
        { name: "one", inputSchema: { type: "object" } },
        { name: "two", inputSchema: { type: "object" } },
      ],
    },
    "demo",
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  registry.replace(parsed.value);
  assert.equal(registry.list().length, 2);
  assert.equal(registry.byExposedName("mcpapp__demo__one")?.name, "one");
  assert.equal(registry.byExposedName("mcpapp__demo__nope"), null);
  const unreg = parsePageToolUnregistration({ names: ["one"] });
  assert.equal(unreg.ok, true);
  if (unreg.ok) registry.remove(unreg.value);
  assert.deepEqual(registry.list().map((tool) => tool.name), ["two"]);
  const all = parsePageToolUnregistration({});
  assert.equal(all.ok, true);
  if (all.ok) registry.remove(all.value);
  assert.equal(registry.list().length, 0);
});

test("page tools: invocation arguments and page results validate bounded text only", () => {
  assert.equal(serializePageToolArguments({ a: 1 }).ok, true);
  assert.equal(serializePageToolArguments("nope").ok, false);
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.equal(serializePageToolArguments(circular).ok, false);
  assert.match(previewPageToolArguments({ big: "x".repeat(600) }), /characters in total\)$/);

  const ok = parsePageToolResult({ content: [text("done")] });
  assert.equal(ok.ok, true);
  assert.equal(parsePageToolResult({ content: [] }).ok, false);
  assert.equal(parsePageToolResult({ content: [{ type: "image", data: "…" }] }).ok, false);
  assert.equal(
    parsePageToolResult({ content: Array.from({ length: 17 }, () => text("x")) }).ok,
    false,
  );
  assert.deepEqual(pageToolErrorResult("boom"), { content: [{ type: "text", text: "boom" }], isError: true });
});
