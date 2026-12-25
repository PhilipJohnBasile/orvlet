// Actual ACP client with a synthetic JSON-RPC stdio peer: admission, cancellation and wire identity.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { ExternalAgentElicitationRequest, ExternalAgentTurnHandlers } from "@orvlet/contracts";
import { AcpAgentConnection } from "../src/external-agent/acp-connection.ts";

const peer = fileURLToPath(new URL("../../bootstrap/test/fixtures/acp-reissue.row3105.mjs", import.meta.url));
for (const mode of ["wrong-session", "request-scope", "bad-tool", "unknown-mode", "no-handler"] as const) {
  test(`ACP refuses ${mode} before invoking the runtime handler`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "acp-correlation-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const logPath = join(dir, "wire.jsonl");
    const connection = await AcpAgentConnection.start({ agentId: "peer", title: "Peer", command: process.execPath, args: [peer, logPath, mode], cwd: dir, env: {}, clientVersion: "test", installHint: "synthetic", elicitation: mode !== "no-handler" });
    t.after(() => connection.close());
    let count = 0;
    const sessionId = await connection.newSession(dir);
    await connection.prompt({ sessionId, prompt: [{ type: "text", text: "ask" }], signal: new AbortController().signal, handlers: {
      onUpdate: () => undefined, onNotice: () => undefined, requestPermission: async () => "reject",
      requestElicitation: async () => { count++; return { action: "accept", content: {} }; },
    } });
    assert.equal(count, 0);
    const wire = (await readFile(logPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(wire.find((message) => message.error)?.error.code, -32602);
    assert.equal(wire.filter((message) => message.result?.action === "accept").length, 0);
  });
}

test("load reissue cancellation fences a late accepted answer on the old process", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "acp-cancel-load-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logPath = join(dir, "wire.jsonl");
  const connection = await AcpAgentConnection.start({ agentId: "peer", title: "Peer", command: process.execPath, args: [peer, logPath], cwd: dir, env: {}, clientVersion: "test", installHint: "synthetic", elicitation: true });
  t.after(() => connection.close());
  let received!: (request: ExternalAgentElicitationRequest) => void;
  const requested = new Promise<ExternalAgentElicitationRequest>((resolve) => { received = resolve; });
  let answer!: (answer: { action: "accept"; content: Record<string, unknown> }) => void;
  const handlers: ExternalAgentTurnHandlers = { onUpdate: () => undefined, onNotice: () => undefined, requestPermission: async () => "reject", requestElicitation: (request) => { received(request); return new Promise((resolve) => { answer = resolve; }); } };
  const controller = new AbortController();
  const load = connection.loadSession("native-session-retained", dir, handlers, controller.signal);
  const request = await requested;
  assert.equal(request.correlation?.sessionId, "native-session-retained");
  assert.equal(request.correlation?.toolCallId, "tool-retained");
  assert.equal(request.correlation?.rpcId, `question-${connection.pid}`);
  assert.ok(request.correlation?.connectionId);
  controller.abort();
  answer({ action: "accept", content: { strategy: "LATE" } });
  await load;
  const wire = (await readFile(logPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(wire.find((message) => message.id === request.correlation?.rpcId)?.result, { action: "cancel" });
  assert.doesNotMatch(JSON.stringify(wire), /LATE/u);
});

test("setup deadlines pause only for nested questions, resume once, and retain timeout failure", async () => {
  const { JsonRpcPeer, JsonRpcTimeoutError } = await import("../src/external-agent/json-rpc-peer.ts");
  const peer = new JsonRpcPeer(() => undefined, { onRequest: async () => null, onNotification: () => undefined });
  const request = peer.request("session/load", {}, { timeoutMs: 100 });
  const failed = assert.rejects(request, JsonRpcTimeoutError);
  const first = peer.pauseRequestTimeout("session/load");
  const second = peer.pauseRequestTimeout("session/load");
  await new Promise((resolve) => setTimeout(resolve, 120));
  first(); first();
  let settled = false;
  void request.catch(() => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(settled, false, "another nested question still holds the deadline");
  second();
  // Keep the event loop alive while the peer's unref'ed deadline expires.
  await Promise.all([failed, new Promise((resolve) => setTimeout(resolve, 150))]);
  assert.equal(settled, true);
  peer.close();
});
