// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Run with: pnpm exec tsx --test sdk/node/test/client-protocol-rows1932-1863-1886.test.ts (from the
// repository root). specs/client-protocol-extensions.md in the Node SDK: capability negotiation and
// explicit unsupported-method errors (row 1932), verbatim prompts (row 1863), the caller's trace
// context (row 1886) and the typed `_orvlet/...` method groups. A tiny fake `orvlet acp` checks what
// the SDK sends; the real agent (the built CLI bundle with a scripted model) checks the whole path.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { CLI_BUNDLE, cliBundleAvailable, createTestHome, startFakeModel, type FakeModel, type TestHome } from "../../../tests/support/headlessServer.ts";
import { OrvletAcpClient, OrvletUnsupportedMethodError, activeTraceContext, parseServerCapabilities } from "../src/index.ts";
import { isValidTraceparent, promptTraceMeta } from "../src/client-protocol.ts";
import { promptMeta } from "../src/host-results.ts";

let dir: string;
let agentScript: string;
let logFile: string;

const FAKE_AGENT = `
const fs = require("node:fs");
const readline = require("node:readline");
const log = process.env.FAKE_AGENT_LOG;
const old = process.env.FAKE_AGENT_OLD === "1";
const write = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const STABLE = ["_orvlet/fs/read_file", "_orvlet/config/read"];
const EXPERIMENTAL = ["_orvlet/command/exec", "_orvlet/fs/watch"];
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  fs.appendFileSync(log, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
  const ok = (result) => write({ jsonrpc: "2.0", id: message.id, result });
  const fail = (code, text, data) => write({ jsonrpc: "2.0", id: message.id, error: { code, message: text, data } });
  switch (message.method) {
    case "initialize": {
      if (old) return ok({ protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
      const opt = (message.params._meta && message.params._meta.orvlet) || {};
      const experimental = opt.experimentalApi === true;
      return ok({ protocolVersion: 1, agentCapabilities: {}, authMethods: [], _meta: { orvlet: {
        serverVersion: "9.9.9", extensionVersion: 1, experimentalApi: experimental,
        methods: experimental ? [...STABLE, ...EXPERIMENTAL] : STABLE,
        experimentalMethods: experimental ? [] : EXPERIMENTAL,
        notifications: ["_orvlet/fs/changed"], optedOutNotifications: opt.optOutNotifications || [] } } });
    }
    case "session/new": return ok({ sessionId: "sess_one", modes: { currentModeId: "build" } });
    case "session/prompt":
      write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_one", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
      return ok({ stopReason: "end_turn" });
    case "_orvlet/fs/read_file":
      write({ jsonrpc: "2.0", method: "_orvlet/fs/changed", params: { sessionId: "sess_one", watchId: "w", paths: ["/x"] } });
      return ok({ content: "hello", encoding: "utf8", size: 5 });
    case "_orvlet/command/exec": return ok({ exitCode: 0, signal: null, truncated: false });
    case "_orvlet/fs/teleport": return fail(-32601, "Method not found: _orvlet/fs/teleport", { reason: "unsupported_method", method: "_orvlet/fs/teleport" });
    default: return fail(-32601, "Method not found: " + message.method, { reason: "unsupported_method", method: message.method });
  }
});
`;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "orvlet-sdk-proto-"));
  agentScript = join(dir, "fake-agent.cjs");
  logFile = join(dir, "requests.log");
  await writeFile(agentScript, FAKE_AGENT);
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("opentelemetry.js.api.1")];
});

const requests = async () =>
  (await readFile(logFile, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { method: string; params: Record<string, any> });

async function fake(options: Parameters<typeof OrvletAcpClient.start>[0] = {}, old = false) {
  await writeFile(logFile, "");
  return OrvletAcpClient.start({ command: [process.execPath, agentScript], env: { ...process.env, FAKE_AGENT_LOG: logFile, FAKE_AGENT_OLD: old ? "1" : "0" }, ...options });
}

function installOpenTelemetry(traceId: string, spanId: string, flags = 1, traceState?: string) {
  const SPAN_KEY = Symbol.for("OpenTelemetry Context Key SPAN");
  (globalThis as Record<symbol, unknown>)[Symbol.for("opentelemetry.js.api.1")] = {
    version: "1.9.0",
    context: {
      active: () => ({
        getValue: (key: symbol) => (key === SPAN_KEY ? { spanContext: () => ({ traceId, spanId, traceFlags: flags, ...(traceState ? { traceState: { serialize: () => traceState } } : {}) }) } : undefined),
      }),
    },
  };
}

test("start sends the negotiation options and exposes what the server offers", async () => {
  const client = await fake({ experimentalApi: true, optOutNotifications: ["_orvlet/fs/changed"], requireMethods: ["_orvlet/fs/read_file"] });
  try {
    const [init] = await requests();
    assert.deepEqual(init!.params._meta, { orvlet: { experimentalApi: true, optOutNotifications: ["_orvlet/fs/changed"], requireMethods: ["_orvlet/fs/read_file"] } });
    assert.equal(client.serverCapabilities?.serverVersion, "9.9.9");
    assert.equal(client.serverCapabilities?.experimentalApi, true);
    assert.deepEqual(client.serverCapabilities?.optedOutNotifications, ["_orvlet/fs/changed"]);
    assert.equal(client.supports("_orvlet/command/exec"), true);
    assert.equal(client.supports("_orvlet/nothing"), false);
    const exec = await client.protocol.commands.exec({ sessionId: "sess_one", processId: "p1", argv: ["true"] });
    assert.deepEqual(exec, { exitCode: 0, signal: null, truncated: false });
  } finally {
    await client.close();
  }
  const plain = await fake();
  try {
    assert.equal((await requests())[0]!.params._meta, undefined, "no options, no _meta");
    assert.equal(plain.supports("_orvlet/fs/read_file"), true);
    assert.equal(plain.supports("_orvlet/command/exec"), false, "experimental methods are not callable without the opt-in");
  } finally {
    await plain.close();
  }
});

test("a method the connection cannot call raises OrvletUnsupportedMethodError and is not sent", async () => {
  const client = await fake();
  try {
    const before = (await requests()).length;
    await assert.rejects(
      client.protocol.commands.exec({ sessionId: "sess_one", processId: "p1", argv: ["true"] }),
      (error: unknown) => error instanceof OrvletUnsupportedMethodError && error.reason === "experimental_opt_in_required" && error.method === "_orvlet/command/exec" && error.code === -32601,
    );
    await assert.rejects(client.protocol.plugins.reload("sess_one"), (error: unknown) => error instanceof OrvletUnsupportedMethodError);
    assert.equal((await requests()).length, before, "nothing was sent for a method the server does not offer");
    // The server's own unsupported-method answer maps to the same error type.
    await assert.rejects(
      client.protocol.resources.list("/work", "sess_one"),
      (error: unknown) => error instanceof OrvletUnsupportedMethodError && error.reason === "unsupported_method" && error.method === "_orvlet/session/resources/list",
    );
  } finally {
    await client.close();
  }
});

test("an older server (no capabilities in initialize) degrades with explicit errors, not silent ignoring", async () => {
  await assert.rejects(
    fake({ requireMethods: ["_orvlet/fs/read_file"] }, true),
    (error: unknown) => error instanceof OrvletUnsupportedMethodError && error.reason === "server_too_old" && error.method === "_orvlet/fs/read_file",
  );
  await assert.rejects(fake({ experimentalApi: true }, true), (error: unknown) => error instanceof OrvletUnsupportedMethodError && error.reason === "server_too_old");
  const client = await fake({}, true);
  try {
    assert.equal(client.serverCapabilities, undefined);
    assert.equal(client.supports("_orvlet/fs/read_file"), false);
    const before = (await requests()).length;
    await assert.rejects(client.protocol.fs.readFile("sess_one", "/work/a.txt"), (error: unknown) => error instanceof OrvletUnsupportedMethodError && error.reason === "server_too_old");
    assert.equal((await requests()).length, before);
    // Ordinary ACP use is unaffected.
    const session = await client.newSession({ cwd: "/work" });
    assert.equal(session.sessionId, "sess_one");
  } finally {
    await client.close();
  }
});

test("server notifications reach listeners and the typed groups send the documented requests", async () => {
  const client = await fake();
  try {
    const changes: unknown[] = [];
    const stop = client.onNotification("_orvlet/fs/changed", (params) => changes.push(params));
    const read = await client.protocol.fs.readFile("sess_one", "/work/a.txt");
    assert.deepEqual(read, { content: "hello", encoding: "utf8", size: 5 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(changes, [{ sessionId: "sess_one", watchId: "w", paths: ["/x"] }]);
    stop();
    const request = (await requests()).find((entry) => entry.method === "_orvlet/fs/read_file")!;
    assert.deepEqual(request.params, { sessionId: "sess_one", path: "/work/a.txt", encoding: "utf8" });
    parseServerCapabilities({ _meta: { orvlet: { serverVersion: "1", methods: ["a", 5], notifications: [] } } });
    assert.equal(parseServerCapabilities({}), undefined);
    assert.equal(parseServerCapabilities({ _meta: { orvlet: { serverVersion: 7 } } }), undefined);
  } finally {
    await client.close();
  }
});

test("prompt options: verbatim and the trace context ride in _meta; an active OpenTelemetry span is picked up", async () => {
  const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
  const spanId = "00f067aa0ba902b7";
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("opentelemetry.js.api.1")];
  assert.equal(activeTraceContext(), undefined, "no OpenTelemetry, no trace context");
  assert.deepEqual(promptTraceMeta(undefined), {});
  assert.deepEqual(promptMeta(undefined), {});
  assert.deepEqual(promptMeta({ verbatim: true }), { verbatim: true });
  assert.deepEqual(promptTraceMeta({ traceContext: { traceparent: `00-${traceId}-${spanId}-01`, tracestate: "a=b" } }), { traceparent: `00-${traceId}-${spanId}-01`, tracestate: "a=b" });
  assert.equal(isValidTraceparent(`00-${traceId}-${spanId}-01`), true);
  assert.equal(isValidTraceparent(`00-${"0".repeat(32)}-${spanId}-01`), false);
  assert.equal(isValidTraceparent("garbage"), false);

  installOpenTelemetry(traceId, spanId, 1, "vendor=one");
  assert.deepEqual(activeTraceContext(), { traceparent: `00-${traceId}-${spanId}-01`, tracestate: "vendor=one" });
  installOpenTelemetry("0".repeat(32), spanId);
  assert.equal(activeTraceContext(), undefined, "an invalid (all zero) span context is not sent");
  installOpenTelemetry(traceId, spanId, 0);
  assert.equal(activeTraceContext()?.traceparent, `00-${traceId}-${spanId}-00`, "unsampled spans keep their flags");

  installOpenTelemetry(traceId, spanId, 1);
  const client = await fake();
  try {
    await client.newSession({ cwd: "/work" });
    await client.prompt("sess_one", "traced prompt");
    await client.prompt("sess_one", "explicit override", undefined, { traceContext: { traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01` } });
    await client.prompt("sess_one", "no trace wanted", undefined, { traceContext: false });
    await client.prompt("sess_one", "/literal", undefined, { verbatim: true, traceContext: false });
    const prompts = (await requests()).filter((entry) => entry.method === "session/prompt");
    assert.equal(prompts[0]!.params._meta.traceparent, `00-${traceId}-${spanId}-01`, "the caller's active span is sent");
    assert.equal(prompts[1]!.params._meta.traceparent, `00-${"a".repeat(32)}-${"b".repeat(16)}-01`);
    assert.equal(prompts[2]!.params._meta.traceparent, undefined);
    assert.deepEqual(prompts[3]!.params._meta, { orvlet: { verbatim: true } });
  } finally {
    await client.close();
    delete (globalThis as Record<symbol, unknown>)[Symbol.for("opentelemetry.js.api.1")];
  }
});

// ---- the real agent -------------------------------------------------------------------------------

const skip = !cliBundleAvailable;
let model: FakeModel;
let home: TestHome;

test("against the real agent: negotiation, filesystem, verbatim text and the caller's trace id in the run's logs", { skip, timeout: 240_000 }, async () => {
  model = await startFakeModel([]);
  home = await createTestHome(model.port, "orvlet-sdk-proto-real-");
  const traceId = "0af7651916cd43dd8448eb211c80319c";
  const spanId = "b7ad6b7169203331";
  installOpenTelemetry(traceId, spanId, 1);
  const client = await OrvletAcpClient.start({ command: [process.execPath, CLI_BUNDLE], env: home.env, cwd: home.workspace, experimentalApi: true, requireMethods: ["_orvlet/fs/read_file", "_orvlet/command/exec"] });
  try {
    assert.ok(client.serverCapabilities && client.serverCapabilities.methods.includes("_orvlet/plugins/reload"));
    const { sessionId } = await client.newSession({ cwd: home.workspace });
    await client.setMode(sessionId, "edit");

    // Filesystem through the typed group.
    await client.protocol.fs.writeFile(sessionId, join(home.workspace, "note.txt"), "written through the SDK");
    assert.equal((await client.protocol.fs.readFile(sessionId, join(home.workspace, "note.txt"))).content, "written through the SDK");
    assert.deepEqual((await client.protocol.fs.readDirectory(sessionId, home.workspace)).map((entry) => entry.name), ["note.txt"]);
    await assert.rejects(client.protocol.fs.readFile(sessionId, "/etc/hosts"), (error: unknown) => (error as { code?: number }).code === -32003);

    // Verbatim: the model gets the text, not the expanded command.
    model.script.push({ text: ["got it"] }, { text: ["got it again"] });
    const verbatim = await client.prompt(sessionId, "!echo composer-should-not-run", undefined, { verbatim: true });
    assert.equal(verbatim.stopReason, "end_turn");
    assert.equal(verbatim.updates.some((update) => update.sessionUpdate === "tool_call"), false, "no command was run for a verbatim prompt");
    assert.match(JSON.stringify(model.turnRequests.at(-1)), /!echo composer-should-not-run/u);

    // The active OpenTelemetry span became the run's trace: the agent's local logs carry its ids.
    const lines: Array<Record<string, any>> = [];
    const walk = async (folder: string, depth = 0) => {
      if (depth > 5) return;
      for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
        const path = join(folder, entry.name);
        if (entry.isDirectory()) await walk(path, depth + 1);
        else if (/\.(jsonl|log)$/u.test(entry.name))
          for (const line of (await readFile(path, "utf8").catch(() => "")).split("\n")) if (line.includes(traceId)) lines.push(JSON.parse(line.slice(line.indexOf("{"))));
      }
    };
    await walk(join(home.home, ".orvlet"));
    assert.ok(lines.length > 0, "the agent's logs contain the caller's trace");
    assert.ok(lines.some((line) => line.parentSpanId === spanId), "and name the caller's span as parent");
  } finally {
    await client.close();
    delete (globalThis as Record<symbol, unknown>)[Symbol.for("opentelemetry.js.api.1")];
    await model.close();
    await home.cleanup();
  }
});
