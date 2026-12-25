import assert from "node:assert/strict";
import test from "node:test";
import type { Model, ModelToolContract } from "@orvlet/contracts";
import { createMessageHistory } from "../src/agent/message-history.js";
import { ProjectInterviewGuard } from "../src/project-interview/guard.js";
import { projectInterviewTools, clearProjectInterview } from "../src/project-interview/runtime.js";
import { runModelTextRequest } from "../src/runtime/methods/model.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import type { RegularTurnLoopState } from "../src/runtime/methods/turn-loop-state.js";

async function fixture(stage: "research" | "research-save" | "paused" | "done") {
  const guard = new ProjectInterviewGuard("old", "/fixture", async () => "");
  guard.stage = stage;
  const state = { ...guard.snapshot(), writingSkillLoaded: true };
  // A synthetic session checkpoint exercises production request construction, not model quality.
  const entries: any[] = [{ data: { version: 1, sessionId: "session", directory: "/fixture", workspaceKey: "/fixture", branchGeneration: 0, revision: 1, state } }];
  const runtime = {
    config: {}, branchGeneration: 0, sessionId: "session", workspaceRoot: "/fixture", agentTelemetry: { actorKind: "main" },
    messageHistory: createMessageHistory(), fileSystemPort: { readTextFile: async () => ({ content: "" }) },
    sessionStore: { getSession: async () => ({ id: "session", directory: "/fixture" }), sessionEntries: async () => entries,
      appendSessionEntryOnce: async ({ entry }: any, preparation: any) => { preparation.assertCurrent(); entries.push(entry); return true; } },
    getPlanEnabled: () => false, shouldStreamModelText: () => false, createModelStatusSink: () => undefined,
    buildContextUsageSnapshot: () => ({}), buildContextUsageBreakdownFromSnapshot: () => [], logContextUsageSnapshot() {},
  } as unknown as AgentRuntimeInternal;
  let choice: unknown;
  const model = { providerId: "fixture", modelId: "fixture", promptProfile: "full", properties: { inputFormat: { supportsImage: false }, contextWindow: 10000 },
    generateText: async (request: any) => { choice = request.toolChoice; return { text: choice === "required" ? "" : "A prose shortlist instead of a call", finishReason: "stop", usage: { outputTokens: 1 } }; },
  } as unknown as Model;
  const turn = { turnId: "turn", input: "continue", model, turnTraceContext: {}, turnRequestState: { entries: [] } } as unknown as RegularTurnLoopState;
  const all = ["AskUserQuestion", "Write", "Read", "WebFetch"].map(name => ({ name })) as ModelToolContract[];
  const offered = await projectInterviewTools(runtime, turn, all);
  async function request(turnId = "turn", tools = offered) {
    await runModelTextRequest.call(runtime, { model, messages: [{ role: "user", content: "continue" }], tools,
      traceContext: { traceId: "trace", spanId: "span", turnId, sessionId: "session" }, events: [], assistantMessageId: "assistant" } as never);
    return choice;
  }
  return { runtime, request, offered };
}

for (const stage of ["research", "research-save"] as const) test(`${stage}: main request requires a tool even when web tools are unavailable`, async () => {
  const h = await fixture(stage);
  assert.equal(await h.request(), "required");
  assert.equal(await h.request("turn", h.offered.filter(tool => tool.name !== "WebFetch")), "required");
  assert.equal(await h.request("auxiliary"), undefined, "auxiliary model calls do not inherit the policy");
  clearProjectInterview(h.runtime);
  assert.equal(await h.request(), undefined, "retired turn has no live request policy");
});

test("completed interviews leave ordinary response choice unchanged", async () => {
  const h = await fixture("done"); assert.equal(await h.request(), undefined);
});

test("an explicit Stop ends the required-action policy in the current turn", async () => {
  const h = await fixture("research");
  const { projectInterviewSequencePort } = await import("../src/project-interview/runtime.js");
  const questions = [{ header: "Research", question: "Research is unavailable. Continue?", multiSelect: false,
    options: ["Continue without research", "Keep researching", "Stop interview"].map(label => ({ label, description: label })) }];
  const input = { questions };
  const lease = await projectInterviewSequencePort(h.runtime).admit({ name: "AskUserQuestion", input }, "turn");
  await lease!.check(input);
  await lease!.complete({ success: true, output: { questions, answers: { [questions[0]!.question]: "Stop interview" } } } as never);
  lease!.release();
  assert.equal(await h.request(), undefined);
});
