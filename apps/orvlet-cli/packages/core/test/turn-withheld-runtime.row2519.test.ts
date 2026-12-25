// Row 2519: a per-turn tool denylist removes the tool from the real request's offered set and the
// model invocation context carries the withheld report the request inspector reads.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/turn-withheld-runtime.row2519.test.ts
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getCurrentModelInvocationContext,
  InMemorySessionEventStore,
  type Model,
  type ModelRequest,
  type ModelTextResult,
  type SessionId,
} from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";

async function harness(t: TestContext) {
  const workspace = await mkdtemp(join(tmpdir(), "orvlet-withheld-tools-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const seen: { offersBash: boolean; withheldTools: unknown }[] = [];
  const respond = (request: ModelRequest, withheldTools: unknown) => {
    seen.push({
      offersBash: (request.tools ?? []).some((tool) => tool.name === "Bash"),
      withheldTools,
    });
    return { text: "Done.", finishReason: "stop", usage: { inputTokens: 5, outputTokens: 1 } } satisfies ModelTextResult;
  };
  const model = {
    providerId: "fixture",
    modelId: "withheld",
    options: {},
    promptProfile: "full",
    properties: { contextWindow: 131072, supportsToolCall: true, supportsMidConversationSystem: true, inputFormat: { supportsImage: false }, outputFormat: {} },
    optionSpecs: { maxOutputTokens: { max: 2048 } },
    bind: () => model,
    async generateText(request: ModelRequest) {
      return respond(request, getCurrentModelInvocationContext()?.withheldTools);
    },
    async *streamText(request: ModelRequest) {
      const result = respond(request, getCurrentModelInvocationContext()?.withheldTools);
      if (result.text) {
        yield { type: "text_start", id: "t" };
        yield { type: "text_delta", id: "t", text: result.text };
        yield { type: "text_end", id: "t" };
      }
      yield { type: "finish", finishReason: result.finishReason, usage: result.usage };
    },
  } as unknown as Model;
  const runtime = new AgentRuntime(
    `withheld-${Math.random().toString(36).slice(2)}` as SessionId,
    { mcp: { enabled: false }, workingDirectory: workspace, promptProfile: "full", modelSelection: { providerId: "fixture", modelId: "withheld" }, modelStreaming: "off", streamingToolExecution: "off", mode: "full" } as never,
    {
      eventStore: new InMemorySessionEventStore(),
      modelFactory: () => model,
      fileSystemPort: new NodeFileSystemAdapter(),
      permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "fixture" }) },
    },
  );
  t.after(() => runtime.beginShutdown());
  return { runtime, seen };
}

test("a turn's denylist removes the tool and reports it to the inspector", { timeout: 60_000 }, async (t) => {
  const f = await harness(t);
  await f.runtime.executeTurn("Hello.", undefined, { toolDisallowlist: ["Bash"] });
  assert.equal(f.seen.length, 1);
  assert.equal(f.seen[0]?.offersBash, false, "Bash is not offered in the request");
  assert.deepEqual(f.seen[0]?.withheldTools, [{ name: "Bash", reason: "Withheld for this turn." }]);
});

test("the denylist is turn-local: the next turn offers Bash again", { timeout: 60_000 }, async (t) => {
  const f = await harness(t);
  await f.runtime.executeTurn("First.", undefined, { toolDisallowlist: ["Bash"] });
  await f.runtime.executeTurn("Second.");
  assert.equal(f.seen.length, 2);
  assert.equal(f.seen[0]?.offersBash, false);
  assert.equal(f.seen[1]?.offersBash, true, "the next turn offers Bash again");
  assert.equal(f.seen[1]?.withheldTools, undefined);
});

test("a turn without a denylist offers Bash and reports nothing withheld", { timeout: 60_000 }, async (t) => {
  const f = await harness(t);
  await f.runtime.executeTurn("Hello.");
  assert.equal(f.seen[0]?.offersBash, true);
  assert.equal(f.seen[0]?.withheldTools, undefined);
});
