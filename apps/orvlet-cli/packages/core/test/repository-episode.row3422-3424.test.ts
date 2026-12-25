import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { InMemorySessionEventStore, type Model, type ModelRequest, type ModelToolCall, type SessionId } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import { configureRepositoryToolEpisode, RepositoryToolEpisode } from "../src/tool/repository-episode.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { skillToolEntry } from "../src/tool/handlers/skill.ts";

const caps = { maxDispatches: 30, toolCaps: { run_pytest: 8, edit_files_batch: 1 } };

test("AgentRuntime keeps Token-0 bytes, spends caps at dispatch, resets pytest only after a committed edit", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "repository-episode-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "a.json"), '{"value":1}');
  const registry = createToolRegistry();
  let tests = 0;
  registry.register({
    ...skillToolEntry, metadata: { ...skillToolEntry.metadata, name: "run_pytest" },
    inputSchema: { type: "object" }, runtimeInputSchema: undefined, runtimeOutputSchema: undefined,
    outputSchema: { type: "object" },
    handler: async () => ({ ran: 3, failed: ++tests === 1 ? 1 : 0, exitCode: tests === 1 ? 1 : 0 }),
  });
  const suite = { path: "tests" };
  const edit = (search: string, replace: string) => ({ edits: [{ path: "a.json", search, replace }] });
  const script: [string, unknown][][] = [
    [["run_pytest", suite], ["run_pytest", suite]],
    [["edit_files_batch", edit("1", "2")]],
    [["run_pytest", suite]],
    [["edit_files_batch", edit("2", "3")]],
    [],
  ];
  const sent: string[] = [], messages: string[] = [];
  const states: ReturnType<RepositoryToolEpisode["state"]>[] = [];
  let observe: ReturnType<typeof configureRepositoryToolEpisode>;
  const model = {
    providerId: "fixture", modelId: "repository", promptProfile: "full", options: {},
    properties: { contextWindow: 131072, supportsToolCall: true, supportsMidConversationSystem: true,
      inputFormat: { supportsImage: false }, outputFormat: {} },
    optionSpecs: { maxOutputTokens: { max: 2048 } },
    bind: () => model,
    async generateText(request: ModelRequest) {
      const step = sent.length;
      sent.push(JSON.stringify(request.tools));
      messages.push(JSON.stringify(request.messages));
      states.push(observe()!);
      const calls = script[step]!.map(([name, input], i) => ({ id: `call-${step}-${i}`, name, input }) as ModelToolCall);
      return { text: calls.length ? "" : "Done.", finishReason: calls.length ? "tool_calls" : "stop",
        usage: { inputTokens: 5, outputTokens: 1 }, toolCalls: calls };
    },
  };
  const runtime = new AgentRuntime("repository-test" as SessionId, {
    workingDirectory: root, toolAllowlist: Object.keys(caps.toolCaps), mode: "full",
    promptProfile: "full", modelStreaming: "off", streamingToolExecution: "off",
    mcp: { enabled: false }, modelSelection: { providerId: "fixture", modelId: "repository" },
  } as never, { eventStore: new InMemorySessionEventStore(), toolRegistry: registry,
    modelFactory: () => model as unknown as Model, fileSystemPort: new NodeFileSystemAdapter(),
    permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "fixture" }) } });
  t.after(() => runtime.beginShutdown());
  observe = configureRepositoryToolEpisode(runtime, caps);
  const result = await runtime.executeTurn("Run the repository check and edit the fixture.");
  assert.equal(result.response, "Done.", JSON.stringify(result));
  assert.equal(sent.length, 5);
  assert.equal(new Set(sent).size, 1);
  assert.deepEqual(JSON.parse(sent[0]!).map((tool: { name: string }) => tool.name).sort(), Object.keys(caps.toolCaps).sort());
  assert.equal(tests, 2);
  assert.deepEqual(states.map(state => [state.editEpoch, state.repoTestsRan, state.repoTestsOk]), [
    [0, 0, false], [0, 3, false], [1, 0, false], [1, 3, true], [1, 3, true],
  ]);
  assert.match(messages[1]!, /Repeated tool call/);
  assert.match(messages[4]!, /0 calls remaining/);
  assert.equal(await readFile(join(root, "a.json"), "utf8"), '{"value":2}');
});

test("parallel refusals count once per model step and stale callbacks cannot update later evidence", () => {
  const episode = new RepositoryToolEpisode("turn", { maxDispatches: 64, toolCaps: { run_pytest: 64 } });
  const tool = { name: "run_pytest", inputSchema: { type: "object" } };
  const trace = (step: number) => ({ turnId: "turn", spanId: String(step) }) as never;
  const initial = JSON.stringify(episode.toolsForRequest([tool], trace(0)));
  const first = episode.bind(trace(0))("run_pytest", {});
  assert.equal(first.status, "admitted");
  first.complete({ success: true, output: { ran: 0, failed: 0, exitCode: 0 } });
  for (let step = 1; step <= 8; step++) {
    assert.equal(JSON.stringify(episode.toolsForRequest([], trace(step))), initial);
    for (let i = 0; i < 12; i++) assert.notEqual(episode.bind(trace(step))("run_pytest", {}).status, "admitted");
    assert.equal(episode.state().aborted, step === 8);
  }
  assert.equal(episode.state().repoTestsOk, false);
  assert.throws(() => episode.toolsForRequest([tool], trace(9)), /stopped/);
  assert.notEqual(episode.bind(trace(0))("run_pytest", { suite: "other" }).status, "admitted");
});

test("failed and no-op edits preserve the epoch and a late pytest receipt cannot qualify a new edit", () => {
  const episode = new RepositoryToolEpisode("turn", caps);
  const trace = { turnId: "turn", spanId: "model" } as never;
  episode.toolsForRequest(Object.keys(caps.toolCaps).map(name => ({ name, inputSchema: {} })), trace);
  const call = episode.bind(trace);
  const pytest = call("run_pytest", {});
  const edit = call("edit_files_batch", { edits: [] });
  assert.equal(pytest.status, "admitted");
  assert.equal(edit.status, "admitted");
  edit.complete({ success: true, output: { checkpointFiles: [] } });
  assert.equal(episode.state().editEpoch, 0);
  assert.equal(call("run_pytest", {}).status, "refused");
  pytest.complete({ success: true, output: { ran: 4, failed: 0, exitCode: 2 } });
  assert.equal(episode.state().repoTestsRan, 4);
  assert.equal(episode.state().repoTestsOk, false);
  const other = new RepositoryToolEpisode("turn", { ...caps, toolCaps: { ...caps.toolCaps, edit_files_batch: 4 } });
  other.toolsForRequest(Object.keys(caps.toolCaps).map(name => ({ name, inputSchema: {} })), trace);
  const pending = other.bind(trace)("run_pytest", {});
  const failed = other.bind(trace)("edit_files_batch", { id: 1 });
  assert.equal(failed.status, "admitted");
  failed.complete({ success: false, output: null });
  assert.equal(other.state().editEpoch, 0);
  const applied = other.bind(trace)("edit_files_batch", { id: 2 });
  assert.equal(applied.status, "admitted");
  applied.complete({ success: true, output: { checkpointFiles: [
    { filePath: "file.txt", originalFile: "old", content: "new", structuredPatch: [] },
  ] } });
  assert.equal(pending.status, "admitted");
  pending.complete({ success: true, output: { ran: 5, failed: 0, exitCode: 0 } });
  assert.equal(other.state().editEpoch, 1);
  assert.equal(other.state().repoTestsRan, 0);
  assert.equal(other.state().repoTestsOk, false);
  assert.equal(other.bind(trace)("run_pytest", {}).status, "admitted");
});

test("three duplicate-only steps after an applied edit stop the episode regardless of burst width", () => {
  const episode = new RepositoryToolEpisode("turn", caps);
  const tools = Object.keys(caps.toolCaps).map(name => ({ name, inputSchema: {} }));
  const trace = (step: number) => ({ turnId: "turn", spanId: String(step) }) as never;
  episode.toolsForRequest(tools, trace(0));
  const edit = episode.bind(trace(0))("edit_files_batch", {});
  assert.equal(edit.status, "admitted");
  edit.complete({ success: true, output: { checkpointFiles: [
    { filePath: "file.txt", originalFile: "a", content: "b", structuredPatch: [] },
  ] } });
  const first = episode.bind(trace(0))("run_pytest", {});
  assert.equal(first.status, "admitted");
  first.complete({ success: true, output: { ran: 1, failed: 0, exitCode: 0 } });
  for (let step = 1; step <= 3; step++) {
    episode.toolsForRequest(tools, trace(step));
    const call = episode.bind(trace(step));
    const count = step === 3 ? 1 : 10;
    for (let i = 0; i < count; i++) assert.equal(call("run_pytest", {}).status, step === 3 ? "aborted" : "refused");
    assert.equal(episode.state().consecDedupedZeroEdit, 10 * (step - 1) + count);
    assert.equal(episode.state().aborted, step === 3);
  }
});
