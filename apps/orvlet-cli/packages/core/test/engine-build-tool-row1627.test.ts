// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/engine-build-tool-row1627.test.ts
// EngineBuild (specs/agent-built-inference-engines.md, "Local Host service, window and agent tool")
// against a fake EngineBuildPort: registration, the request it sends, the author name, unavailable
// and failed paths, and cancellation reaching the port.
import assert from "node:assert/strict";
import test from "node:test";
import { EngineBuildOutputSchema, EngineBuildUnavailableError, type EngineBuildPort } from "@orvlet/contracts";
import { engineBuildAgentName, engineBuildToolEntry, formatEngineBuildModelContent } from "../src/tool/handlers/engine-build.ts";
import { registerBuiltInTools } from "../src/tool/handlers/index.ts";
import type { ToolEntry, ToolExecutionContext } from "../src/tool/types.ts";
import { COMPACT_PROFILE_TOOL_NAMES, MINIMAL_PROFILE_TOOL_NAMES, selectPromptProfileTools } from "../src/tool/prompt-profile-tools.ts";

function context(port?: EngineBuildPort, signal = new AbortController().signal): ToolExecutionContext {
  return {
    toolCallId: "call_1",
    traceId: "trace_1",
    abortSignal: signal,
    workingDirectory: "/work",
    workspaceRoot: "/work",
    sessionId: "sess_1",
    model: { providerId: "fixture", modelId: "fixture-model" },
    ...(port ? { engineBuildPort: port } : {}),
  } as unknown as ToolExecutionContext;
}

function registeredNames(includeEngineBuild: boolean | undefined): string[] {
  const names: string[] = [];
  registerBuiltInTools({ register: (entry: ToolEntry) => names.push(entry.metadata.name) }, includeEngineBuild === undefined ? {} : { includeEngineBuild });
  return names;
}

test("EngineBuild is offered under the Compact profile local endpoints default to, not under Minimal", () => {
  const tools = [{ name: "EngineBuild", description: "d", inputSchema: { type: "object" } }, { name: "Read", description: "r", inputSchema: { type: "object" } }];
  const compact = selectPromptProfileTools(tools as never, { profile: "compact" } as never).map((tool: { name: string }) => tool.name);
  assert.ok(compact.includes("EngineBuild"), compact.join(","));
  assert.ok(COMPACT_PROFILE_TOOL_NAMES.has("EngineBuild"));
  assert.ok(!MINIMAL_PROFILE_TOOL_NAMES.has("EngineBuild"));
});

test("EngineBuild is registered only with an engine-build port and asks for approval", () => {
  assert.ok(registeredNames(true).includes("EngineBuild"));
  assert.ok(!registeredNames(false).includes("EngineBuild"));
  assert.ok(!registeredNames(undefined).includes("EngineBuild"));
  assert.equal(engineBuildToolEntry.metadata.needsApproval, true);
  assert.equal(engineBuildToolEntry.metadata.readOnly, false);
});

test("EngineBuild sends the agent's proposal with its own author name and returns the Host's text", async () => {
  const calls: unknown[] = [];
  const port: EngineBuildPort = {
    async request(input) {
      calls.push({ sessionId: input.sessionId, agentName: input.agentName, request: input.request });
      return "Proposed candidate-1.";
    },
  };
  const output = await engineBuildToolEntry.handler(
    { action: "propose_candidate", runId: "run-1", rationale: "Compiled graphs.", profile: { compiledGraphs: true }, techniques: ["compiled-graphs"] },
    context(port),
  );
  assert.deepEqual(EngineBuildOutputSchema.parse(output), { status: "success", action: "propose_candidate", text: "Proposed candidate-1." });
  assert.deepEqual(calls, [{
    sessionId: "sess_1",
    agentName: "orvlet.fixture-model",
    request: { action: "propose_candidate", runId: "run-1", proposal: { rationale: "Compiled graphs.", profile: { compiledGraphs: true }, techniques: ["compiled-graphs"], rejectedAlternatives: [] } },
  }]);
  assert.equal(formatEngineBuildModelContent(output), "Proposed candidate-1.");
  assert.equal(engineBuildAgentName("qwen/Qwen3 8B"), "orvlet.qwen-Qwen3-8B");
  assert.equal(engineBuildAgentName(undefined), "orvlet");
});

test("unknown knobs, missing arguments, an older Host and Host errors are reported", async () => {
  assert.ok(engineBuildToolEntry.runtimeInputSchema!.parse({ action: "propose_candidate", runId: "run-1", rationale: "x", profile: { fusedDecode: { ffnRows: 2 } } }));
  assert.throws(() => engineBuildToolEntry.runtimeInputSchema!.parse({ action: "propose_candidate", runId: "run-1", rationale: "x", profile: { fusedDecode: { ffnRows: 9 } } }));
  assert.throws(() => engineBuildToolEntry.runtimeInputSchema!.parse({ action: "propose_candidate", runId: "run-1", rationale: "x", profile: { fusedDecode: { source: "kernel" } } }));
  assert.throws(() => engineBuildToolEntry.runtimeInputSchema!.parse({ action: "propose_candidate", runId: "run-1", rationale: "x", profile: { turbo: true } }));
  const failing = await engineBuildToolEntry.handler({ action: "evaluate", runId: "run-1" }, context({ async request() { return ""; } }));
  assert.equal(EngineBuildOutputSchema.parse(failing).status, "failed");
  const older = await engineBuildToolEntry.handler({ action: "status" }, context({ async request() { throw new EngineBuildUnavailableError(); } }));
  assert.equal(EngineBuildOutputSchema.parse(older).status, "unavailable");
  const none = await engineBuildToolEntry.handler({ action: "status" }, context());
  assert.equal(EngineBuildOutputSchema.parse(none).status, "unavailable");
  const refused = await engineBuildToolEntry.handler({ action: "status", runId: "run-1" }, context({ async request() { throw new Error("Run run-1 belongs to another workspace."); } }));
  assert.match(formatEngineBuildModelContent(refused), /another workspace/u);
});

test("cancelling the tool call reaches the port's abort signal", async () => {
  const controller = new AbortController();
  let seen: AbortSignal | undefined;
  const port: EngineBuildPort = {
    request(input) {
      seen = input.abortSignal;
      return new Promise((_done, fail) => input.abortSignal?.addEventListener("abort", () => fail(new Error("cancelled")), { once: true }));
    },
  };
  const running = engineBuildToolEntry.handler({ action: "evaluate", runId: "run-1", candidateId: "candidate-1" }, context(port, controller.signal));
  controller.abort();
  await assert.rejects(running, /cancelled/u);
  assert.equal(seen?.aborted, true);
});
