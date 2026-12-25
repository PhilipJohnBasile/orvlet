import assert from "node:assert/strict";
import type { ModelRequest, SessionEntryInfo } from "@orvlet/contracts";
import { briefState } from "../../src/runtime/turn-briefs/state.ts";
import type { AgentRuntimeInternal } from "../../src/runtime/internal.ts";
export function fixture(generate: (request: ModelRequest) => Promise<unknown>) {
  const entries = new Map<string, SessionEntryInfo>();
  const usage: unknown[] = [];
  const events: Array<{ type: string; payload: unknown }> = [];
  const requests: ModelRequest[] = [];
  const messages = [
    { info: { id: "u", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "Fix it" }] },
    { info: { id: "a", role: "assistant", providerId: "chosen", modelId: "m", anchor: { turnId: "t" }, time: { created: 2, completed: 3 } }, parts: [{ type: "text", text: "Fixed it" }] },
  ];
  const model = {
    providerId: "chosen", modelId: "m", options: {}, properties: {},
    optionSpecs: { reasoningLevel: { values: ["none"] }, maxOutputTokens: { max: 4096 } },
    bind() { return this; },
    async generateText(request: ModelRequest) { requests.push(request); return generate(request); },
  };
  const telemetry = { run: async (fn: () => Promise<unknown>) => fn(), setResultType() {}, finishCompleted() {}, finishFailed() {}, finishCancelled() {} };
  const runtime = {
    sessionId: "s", config: { taskType: "interactive" }, branchGeneration: 0, shuttingDown: false,
    rootTraceContext: { traceId: "trace", spanId: "root" },
    logger: { debug() {}, warn() {} }, agentTelemetry: { detached: () => telemetry },
    modelCatalogPort: { listModels: () => [
      { providerId: "chosen", modelId: "m", reasoningLevels: ["none"], current: true },
      { providerId: "different", modelId: "other", reasoningLevels: ["none"], current: false },
    ] },
    modelFactory: (input: { selection: { options?: { reasoningLevel?: string } } }) => {
      assert.equal(input.selection.options?.reasoningLevel, "none", "real provider factories require complete execution selections");
      return model;
    }, extractToolCallsFromResult: () => [],
    getSessionModelSelection: () => ({ providerId: "different", modelId: "other" }),
    hasActiveOrQueuedTurnWork: () => false,
    trackResidencyBlockingWork: <T>(work: Promise<T>) => work,
    createEvent: (type: string, payload: unknown) => ({ type, payload, timestamp: new Date() }),
    appendEvent: async (event: { type: string; payload: unknown }) => { events.push(event); },
    sessionStore: {
      getSession: async () => null, messages: async () => messages, readTarget: async () => null,
      sessionEntries: async () => [...entries.values()], saveSessionEntry: async (entry: SessionEntryInfo) => { entries.set(entry.id, structuredClone(entry)); },
      recordModelUsage: async (fact: unknown) => { const at = usage.findIndex((old) => (old as { id: string }).id === (fact as { id: string }).id); if (at < 0) usage.push(fact); else usage[at] = fact; }, upsertTurnUsage: async () => {}, upsertToolUsage: async () => {}, pruneUsage: async () => {},
    },
  } as unknown as AgentRuntimeInternal;
  const drain = async () => { await Promise.all([...briefState(runtime).jobs.values()].map((job) => job.promise)); await briefState(runtime).writes; };
  return { runtime, entries, usage, events, requests, drain, messages };
}
export const success = async () => ({ text: "Fixed the reported error.", finishReason: "stop", usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17 } });
