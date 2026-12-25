// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/design-outline-runtime.test.ts
// specs/design-first-mode.md acceptance: a scripted model that conforms and then deviates, through the
// real turn loop and the real Write tool. Deviations are reported (event + reminder), never blocked.
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, realpath, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  InMemorySessionEventStore,
  SessionEventType,
  type Model,
  type ModelRequest,
  type ModelTextResult,
  type SessionEvent,
  type SessionId,
} from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";

const FIXTURES = new URL("./fixtures/design-outline/", import.meta.url).pathname;
const CONFORMING = "export interface Receipt { id: string }\nexport function charge(amount: number): Receipt { return { id: String(amount) }; }\n";
const DEVIATING = "export function charge(amount: string): Receipt { return { id: amount }; }\nexport function refund(): void {}\n";

type Step = { path: string; content: string } | { read: string } | "done";

async function harness(t: TestContext, steps: Step[], outline: string | null = "design.md") {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "orvlet-design-outline-")));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await mkdir(join(workspace, "src"), { recursive: true });
  await cp(join(FIXTURES, "design.md"), join(workspace, "design.md"));
  await cp(join(FIXTURES, "design.json"), join(workspace, "design.json"));
  const requests: string[] = [];
  const events: SessionEvent[] = [];
  let step = 0;
  function respond(request: ModelRequest): ModelTextResult {
    requests.push(JSON.stringify(request.messages));
    const next = steps[step++] ?? "done";
    if (next === "done") return { text: "Done.", finishReason: "stop", usage: { inputTokens: 20, outputTokens: 5 } };
    const call = "read" in next
      ? { id: `read-${step}`, name: "Read", input: { file_path: join(workspace, next.read) } }
      : { id: `write-${step}`, name: "Write", input: { file_path: join(workspace, next.path), content: next.content } };
    return {
      text: "",
      finishReason: "tool_calls",
      usage: { inputTokens: 20, outputTokens: 5 },
      toolCalls: [call],
    };
  }
  const model = {
    providerId: "fixture",
    modelId: "scripted",
    options: {},
    promptProfile: "compact",
    properties: { contextWindow: 131072, supportsToolCall: true, supportsMidConversationSystem: true, inputFormat: { supportsImage: false }, outputFormat: {} },
    optionSpecs: { maxOutputTokens: { max: 2048 }, reasoningLevel: { values: ["default"] } },
    bind() {
      return this;
    },
    async generateText(request: ModelRequest) {
      return respond(request);
    },
    async *streamText(request: ModelRequest) {
      const result = respond(request);
      for (const toolCall of result.toolCalls ?? []) {
        yield { type: "tool_input_start", id: toolCall.id, toolName: toolCall.name };
        yield { type: "tool_input_delta", id: toolCall.id, delta: JSON.stringify(toolCall.input) };
        yield { type: "tool_input_end", id: toolCall.id };
        yield { type: "tool_call", toolCall };
      }
      if (result.text) yield { type: "text_delta", text: result.text };
      yield { type: "finish", finishReason: result.finishReason, usage: result.usage };
    },
  } as unknown as Model;
  const runtime = new AgentRuntime(
    `design-outline-${Math.random().toString(36).slice(2)}` as SessionId,
    {
      mcp: { enabled: false },
      workingDirectory: workspace,
      promptProfile: "compact",
      modelSelection: { providerId: "fixture", modelId: "scripted" },
      modelStreaming: "off",
      mode: "full",
      ...(outline ? { designOutlinePath: outline } : {}),
    },
    {
      eventStore: new InMemorySessionEventStore(),
      eventSink: { onSessionEvent: async (event) => void events.push(event) },
      modelFactory: () => model,
      fileSystemPort: new NodeFileSystemAdapter(),
      permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "fixture" }) },
    },
  );
  t.after(() => runtime.beginShutdown());
  return { workspace, requests, events, runtime };
}

const notices = (events: SessionEvent[]) =>
  events.filter((event) => event.type === SessionEventType.ReviewLoopResult).map((event) => event.payload as { kind: string; outcome: string; summary: string });

test("a model that conforms to the outline gets the outline and no deviation report", { timeout: 20_000 }, async (t) => {
  const current = await harness(t, [{ path: "src/billing/charge.ts", content: CONFORMING }, "done"]);
  await current.runtime.executeTurn("Implement billing.");
  assert.ok(current.requests[0]!.includes("locked a design outline"), "the first request carries the outline");
  assert.ok(current.requests[0]!.includes("charge(amount:number):Receipt"));
  assert.deepEqual(notices(current.events), []);
  assert.equal(current.requests.some((request) => request.includes("found deviations")), false);
  assert.equal(await readFile(join(current.workspace, "src/billing/charge.ts"), "utf8"), CONFORMING);
});

test("a deviating model is reported to the user and the model, and its files are still written", { timeout: 20_000 }, async (t) => {
  const current = await harness(t, [
    { path: "src/billing/charge.ts", content: CONFORMING },
    { path: "src/other/util.ts", content: "export const x = 1;\n" },
    { path: "src/billing/extra.ts", content: DEVIATING },
    "done",
  ]);
  await current.runtime.executeTurn("Implement billing.");
  const concerns = notices(current.events).filter((notice) => notice.kind === "design" && notice.outcome === "concern");
  assert.equal(concerns.length, 2, "one notice per step that deviates");
  assert.match(concerns[0]!.summary, /outside the outline: src\/other\/util\.ts/u);
  assert.match(concerns[1]!.summary, /Signature differs from the design: src\/billing\/extra\.ts \(charge\): expected charge\(amount:number\):Receipt, found charge\(amount:string\):Receipt/u);
  assert.match(concerns[1]!.summary, /New public interface not in the outline: src\/billing\/extra\.ts \(refund\)/u);
  const last = current.requests.at(-1)!;
  assert.ok(last.includes("found deviations") && last.includes("src/other/util.ts") && last.includes("refund"), "the model sees the deviations");
  assert.ok(last.includes("Do not revert or hide these on your own"));
  assert.equal(await readFile(join(current.workspace, "src/other/util.ts"), "utf8"), "export const x = 1;\n", "not blocked");
  assert.equal(await readFile(join(current.workspace, "src/billing/extra.ts"), "utf8"), DEVIATING);
});

test("editing the outline is a deviation; the JSON outline works the same way", { timeout: 20_000 }, async (t) => {
  const current = await harness(t, [{ read: "design.json" }, { path: "design.json", content: "{}" }, { path: "src/billing/a.ts", content: "export function charge(amount: number): Receipt { return r; }\n" }, "done"], "design.json");
  await current.runtime.executeTurn("Go.");
  const summaries = notices(current.events).map((notice) => notice.summary);
  assert.equal(summaries.length, 1);
  assert.match(summaries[0]!, /Edited the locked outline itself: design\.json/u);
});

test("a missing outline is a visible failure, not a silent no-op, and the turn still runs", { timeout: 20_000 }, async (t) => {
  const current = await harness(t, [{ path: "src/other/x.ts", content: "export const y = 1;\n" }, "done"], "missing.md");
  const result = await current.runtime.executeTurn("Go.");
  assert.equal(result.response, "Done.");
  assert.deepEqual(notices(current.events).map((notice) => `${notice.kind}:${notice.outcome}`), ["design:failed"]);
  assert.match(notices(current.events)[0]!.summary, /missing\.md was not found/u);
  assert.equal(current.requests[0]!.includes("locked a design outline"), false);
});

test("without the setting nothing changes", { timeout: 20_000 }, async (t) => {
  const current = await harness(t, [{ path: "src/other/x.ts", content: "export const y = 1;\n" }, "done"], null);
  await current.runtime.executeTurn("Go.");
  assert.deepEqual(notices(current.events), []);
  assert.equal(current.requests.some((request) => request.includes("design outline")), false);
});

test("the outline is re-read each turn and attached once while unchanged", { timeout: 20_000 }, async (t) => {
  const current = await harness(t, ["done", "done"]);
  await current.runtime.executeTurn("One.");
  await current.runtime.executeTurn("Two.");
  const second = current.requests.at(-1)!;
  assert.equal(second.split("locked a design outline").length - 1, 1);
});
