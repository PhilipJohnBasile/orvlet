// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test apps/orvlet-cli/packages/core/test/tool-reflection-recovery-row1985.test.ts
// specs/tool-reflection.md acceptance scenarios 5-6: real runtime, scripted model, loopback MCP fixture.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemorySessionEventStore, type Model, type ModelRequest, type ModelTextResult, type SessionId } from "@orvlet/contracts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import { createMcpAdapter } from "../../adapters/src/mcp/index.ts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { CLEAN_TEXT, NOISE_BY_TASK, TASK_IDS, startNoisyFixture } from "./tool-reflection-fixture-row1985.ts";

const MAX_CALLS = 3;
const TOOL = "mcp__fake__lookup";

interface TaskRun { recovered: boolean; requests: string[]; reflectionRequests: boolean[] }

async function runTask(url: string, task: string, reflection: boolean, workspace: string): Promise<TaskRun> {
  const requests: string[] = [];
  let calls = 0;
  // Scripted policy: a model that sees a tool reflection adopts its advice (refine the call);
  // one that does not repeats the same call unchanged. It stops after MAX_CALLS calls.
  const respond = (request: ModelRequest): ModelTextResult => {
    const serialized = JSON.stringify(request.messages);
    requests.push(serialized);
    if (calls >= MAX_CALLS || serialized.includes(CLEAN_TEXT.replace(/"/gu, '\\"'))) {
      return { text: "done", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 2 } };
    }
    const refine = serialized.includes("Tool reflection");
    calls += 1;
    return {
      text: "",
      finishReason: "tool_calls",
      usage: { inputTokens: 10, outputTokens: 2 },
      toolCalls: [{ id: `call-${calls}`, name: TOOL, input: refine ? { task, refined: true } : { task } }],
    };
  };
  const model = {
    providerId: "fixture", modelId: "scripted", options: {}, promptProfile: "full",
    properties: { contextWindow: 131072, supportsToolCall: true, supportsMidConversationSystem: false, inputFormat: { supportsImage: false }, outputFormat: {} },
    optionSpecs: { maxOutputTokens: { max: 2048 }, reasoningLevel: { values: ["default"] } },
    bind() { return this; },
    async generateText(request: ModelRequest) { return respond(request); },
  } as unknown as Model;
  const adapter = createMcpAdapter({ clientVersion: "test" });
  const runtime = new AgentRuntime(
    `reflection-${task}-${reflection}` as SessionId,
    {
      mcp: { enabled: true, servers: { fake: { type: "http", url, autoApproveReadOnly: true } as never } },
      workingDirectory: workspace,
      modelSelection: { providerId: "fixture", modelId: "scripted" },
      modelStreaming: "off",
      toolReflection: { enabled: reflection },
    },
    { eventStore: new InMemorySessionEventStore(), fileSystemPort: new NodeFileSystemAdapter(), modelFactory: () => model, mcpPort: adapter },
  );
  try {
    await runtime.executeTurn(`Look up record ${task}.`);
  } finally {
    runtime.beginShutdown();
    await adapter.close();
  }
  return { recovered: requests.some((entry) => entry.includes(CLEAN_TEXT.replace(/"/gu, '\\"'))), requests, reflectionRequests: requests.map((entry) => entry.includes("Tool reflection")) };
}

test("the reflection reaches the second model request through the real runtime, never the first", { timeout: 60_000 }, async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "orvlet-reflection-"));
  const workspace = await realpath(temporary);
  const fixture = await startNoisyFixture();
  t.after(async () => {
    fixture.server.close();
    await rm(temporary, { recursive: true, force: true });
  });
  const run = await runTask(fixture.url, "t1", true, workspace);
  assert.equal(run.reflectionRequests[0], false);
  assert.equal(run.reflectionRequests[1], true);
  assert.match(run.requests[1]!, /What failed: mcp__fake__lookup returned an error/u);
});

test("recovery rate over the noisy MCP task set is higher with the reflection step than without", { timeout: 180_000 }, async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "orvlet-reflection-rate-"));
  const workspace = await realpath(temporary);
  const fixture = await startNoisyFixture();
  t.after(async () => {
    fixture.server.close();
    await rm(temporary, { recursive: true, force: true });
  });
  const rate = async (reflection: boolean) => {
    const recovered: string[] = [];
    for (const task of TASK_IDS) if ((await runTask(fixture.url, task, reflection, workspace)).recovered) recovered.push(task);
    return recovered;
  };
  const without = await rate(false);
  const withReflection = await rate(true);
  const total = TASK_IDS.length;
  t.diagnostic(`recovered with reflection: ${withReflection.join(",")}; recovery without reflection ${without.length}/${total}; with reflection ${withReflection.length}/${total}; noise kinds ${JSON.stringify(NOISE_BY_TASK)}`);
  assert.equal(without.length, 0);
  assert.equal(withReflection.length, total);
  assert.ok(withReflection.length / total > without.length / total);
});
