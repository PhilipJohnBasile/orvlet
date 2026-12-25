// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/skill-loading-row2423.test.ts
// specs/skill-on-demand-loading.md (row 2423): selected skills load their full instructions only when the model
// asks; in inline mode the other skills' instructions are in the request; the saved context is reported.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  InMemorySessionEventStore,
  type Model,
  type ModelRequest,
  type ModelTextResult,
  type SessionId,
} from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { NodeSkillAdapter } from "../../adapters/src/skills/index.ts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import { buildContextUsageDetail } from "../src/runtime/methods/context-usage-detail.ts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";

async function harness(t: TestContext, skillLoading: { mode?: "inline" | "on_demand"; onDemand?: string[] } | undefined) {
  const temporary = await mkdtemp(join(tmpdir(), "orvlet-skill-loading-"));
  const workspace = await realpath(temporary);
  t.after(() => rm(temporary, { recursive: true, force: true }));
  for (const name of ["careful", "other"]) {
    await mkdir(join(workspace, ".agents", "skills", name), { recursive: true });
    await writeFile(
      join(workspace, ".agents", "skills", name, "SKILL.md"),
      `---\nname: ${name}\ndescription: Work ${name}.\n---\n\nRULE-${name.toUpperCase()}: check twice. ${"detail ".repeat(200)}\n`,
    );
  }
  const requests: string[] = [];
  let loads: string[] = [];
  const respond = (request: ModelRequest): ModelTextResult => {
    const text = JSON.stringify(request.messages) + JSON.stringify((request as unknown as { system?: unknown }).system ?? "");
    requests.push(text);
    const next = loads.shift();
    if (next) {
      return { text: "", finishReason: "tool_calls", usage: { inputTokens: 5, outputTokens: 1 }, toolCalls: [{ id: `skill-${next}`, name: "Skill", input: { skill: next } }] };
    }
    return { text: "Done.", finishReason: "stop", usage: { inputTokens: 5, outputTokens: 1 } };
  };
  const model = {
    providerId: "fixture",
    modelId: "loading",
    options: {},
    promptProfile: "full",
    properties: { contextWindow: 131072, supportsToolCall: true, supportsMidConversationSystem: true, inputFormat: { supportsImage: false }, outputFormat: {} },
    optionSpecs: { maxOutputTokens: { max: 2048 } },
    bind: () => model,
    async generateText(request: ModelRequest) {
      return respond(request);
    },
    async *streamText(request: ModelRequest) {
      const result = respond(request);
      for (const toolCall of result.toolCalls ?? []) yield { type: "tool_call", toolCall };
      if (result.text) {
        yield { type: "text_start", id: "t" };
        yield { type: "text_delta", id: "t", text: result.text };
        yield { type: "text_end", id: "t" };
      }
      yield { type: "finish", finishReason: result.finishReason, usage: result.usage };
    },
  } as unknown as Model;
  const runtime = new AgentRuntime(
    `skill-loading-${Math.random().toString(36).slice(2)}` as SessionId,
    {
      mcp: { enabled: false },
      workingDirectory: workspace,
      promptProfile: "full",
      modelSelection: { providerId: "fixture", modelId: "loading" },
      modelStreaming: "off",
      streamingToolExecution: "off",
      mode: "full",
      ...(skillLoading ? { skillLoading } : {}),
    } as never,
    {
      eventStore: new InMemorySessionEventStore(),
      modelFactory: () => model,
      fileSystemPort: new NodeFileSystemAdapter(),
      skillPort: new NodeSkillAdapter({ homeDirectory: join(workspace, "home") }),
      permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "fixture" }) },
    },
  );
  t.after(() => runtime.beginShutdown());
  return { runtime, internal: runtime as unknown as AgentRuntimeInternal, requests, loadNext: (...names: string[]) => (loads = names) };
}

test("default mode: no skill instructions in the request; a skill loads when the model asks", { timeout: 60_000 }, async (t) => {
  const f = await harness(t, undefined);
  f.loadNext("careful");
  await f.runtime.executeTurn("Hello.");
  assert.doesNotMatch(f.requests[0]!, /RULE-CAREFUL/u, "not before the model asks");
  assert.match(f.requests[1]!, /RULE-CAREFUL/u, "after the Skill tool call");
  assert.deepEqual(f.internal.buildSkillUsageDetails().map((d) => d.loadMode), ["on_demand", "on_demand"]);
});

test("selected skills stay on demand and the context they save is reported", { timeout: 60_000 }, async (t) => {
  const f = await harness(t, { mode: "on_demand", onDemand: ["Other"] });
  f.loadNext("other");
  await f.runtime.executeTurn("Hello.");
  assert.doesNotMatch(f.requests[0]!, /RULE-OTHER/u);
  assert.match(f.requests[1]!, /RULE-OTHER/u, "loaded when the model asked");
  const details = f.internal.buildSkillUsageDetails();
  const other = details.find((d) => d.name === "other")!;
  const careful = details.find((d) => d.name === "careful")!;
  assert.equal(other.loadMode, "on_demand");
  assert.ok((other.savedTokens ?? 0) > 200, `saved tokens reported: ${other.savedTokens}`);
  assert.equal(careful.savedTokens, undefined, "an unselected skill reports nothing saved");
});

test("inline mode puts the other skills' instructions in the request; selected ones wait for the model", { timeout: 60_000 }, async (t) => {
  const f = await harness(t, { mode: "inline", onDemand: ["other"] });
  f.loadNext("other");
  await f.runtime.executeTurn("Hello.");
  assert.match(f.requests[0]!, /RULE-CAREFUL/u, "inline skill is in the first request");
  assert.doesNotMatch(f.requests[0]!, /RULE-OTHER/u, "the selected skill is not");
  assert.match(f.requests[1]!, /RULE-OTHER/u, "the selected skill loads when the model asks");
  const details = f.internal.buildSkillUsageDetails();
  assert.equal(details.find((d) => d.name === "careful")!.loadMode, "inline");
  assert.ok((details.find((d) => d.name === "careful")!.instructionTokens ?? 0) > 200);
  assert.ok((details.find((d) => d.name === "other")!.savedTokens ?? 0) > 200);
});

test("the Session info detail lists the on-demand skills with the tokens kept out, and nothing when none are selected", () => {
  const base = { tools: [], deferrableTools: [], sections: [], toolTokens: new Map<string, number>() };
  const none = buildContextUsageDetail(base);
  assert.equal("onDemandSkills" in none, false);
  const some = buildContextUsageDetail({
    ...base,
    onDemandSkills: [
      { name: "small", path: "/s", tokens: 10 },
      { name: "big", path: "/b", tokens: 900 },
      { name: "empty", path: "/e", tokens: 0 },
    ],
  });
  assert.deepEqual(some.onDemandSkills?.map((item) => item.name), ["big", "small"], "largest first, empty ones left out");
});
