// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  InMemorySessionEventStore, SessionEventType, createSessionEvent, type Model,
  type SessionId, type MessageWithParts, type SessionStorePort,
} from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import { createSubagentCircuitGuard } from "../src/subagent/circuit-guard.ts";

test("a child preflight trip closes the pending assistant message before provider I/O", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "orvlet-preflight-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const id = "subagent-preflight" as SessionId;
  const abort = new AbortController();
  const guard = createSubagentCircuitGuard({ limits: { maxTurns: 1 }, onTrip: () => abort.abort() });
  guard.observe(createSessionEvent(SessionEventType.ModelComplete, id, { usage: { outputTokens: 1 } }, {} as never));
  let calls = 0;
  const attempted = () => { calls++; throw new Error("Unexpected provider call"); };
  const model = {
    providerId: "fixture", modelId: "child", options: {}, promptProfile: "full",
    properties: { contextWindow: 131072, supportsToolCall: true, supportsMidConversationSystem: true,
      inputFormat: { supportsImage: false }, outputFormat: {} },
    optionSpecs: { maxOutputTokens: { max: 2048 } }, bind: () => model,
    generateText: attempted, streamText: attempted,
  } as unknown as Model;
  const writes: MessageWithParts["info"][] = [];
  const sessionStore = {
    saveMessage: async (info: MessageWithParts["info"]) => { writes.push(structuredClone(info)); },
    savePart: async () => {}, saveSessionEntry: async () => {}, appendSessionEntryOnce: async () => {},
    messages: async () => [], sessionEntries: async () => [], getSession: async () => ({ id, directory: workspace, time: { created: 1, updated: 1 } }),
    createSession: async () => ({ id, time: { created: 1, updated: 1 } }),
    touchSession: async () => {}, updateSession: async () => {},
  } as unknown as SessionStorePort;
  const runtime = new AgentRuntime(id, {
    mcp: { enabled: false }, workingDirectory: workspace, promptProfile: "full", mode: "full",
    modelSelection: { providerId: "fixture", modelId: "child" }, modelStreaming: "off",
  } as never, {
    sessionStore, eventStore: new InMemorySessionEventStore(), modelFactory: () => model,
    eventSink: { onSessionEvent: async (event) => { guard.observe(event); } },
    fileSystemPort: new NodeFileSystemAdapter(),
  });
  t.after(() => runtime.beginShutdown());
  await assert.rejects(runtime.executeTurn("Continue.", undefined, { abortSignal: abort.signal }), { code: "TURN_CANCELLED" });
  assert.equal(guard.tripped?.turns, 1);
  assert.equal(calls, 0);
  const assistant = writes.filter(m => m.role === "assistant");
  assert.ok(assistant.length >= 2);
  const last = assistant.at(-1)!;
  assert.equal(last.id, assistant[0].id);
  assert.equal(assistant[0].time.completed, undefined);
  assert.ok(last.time.completed! >= last.time.created);
  assert.equal(last.error?.data?.turnResult, "cancelled");
});
