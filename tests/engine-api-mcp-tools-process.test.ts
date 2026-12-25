// MCP tools through the Engine API over the real control channel (specs/engine-api-mcp-tools.md,
// "Control line size"): the debug engine binary, started by Main's own process code, with Main's
// router answering large tool results and lists. A control line over 64 KiB must be refused alone and
// the engine must keep serving. No model, network or user folder is used (a temporary home).
// Needs a built engine (packages/desktop/native/orvlet-engine/.build/out/Products/Debug/orvlet-engine
// or ORVLET_ENGINE_TEST_BINARY); skipped without one.
// Run: pnpm exec tsx --test tests/engine-api-mcp-tools-process.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";
import { OrvletEngineApiTools, fitApiToolsResult } from "../packages/desktop/src/main/orvletEngineApiTools.ts";
import { API_TOOL_RESULT_LINE_BYTES } from "../packages/shared/src/engine-api-tools.ts";
import { freshEngineBinary } from "./support/engineBinary.ts";

const binary =
  process.env.ORVLET_ENGINE_TEST_BINARY ?? join(process.cwd(), "packages/desktop/native/orvlet-engine/.build/out/Products/Debug/orvlet-engine");
const TOKEN = "cd".repeat(32);
const logger = { info() {}, warn() {} };

async function withEngine(body: (engine: Awaited<ReturnType<typeof startOrvletEngineProcess>>) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-engine-control-"));
  const engine = await startOrvletEngineProcess({
    executablePath: binary,
    token: TOKEN,
    engineOptions: { idleUnloadSeconds: 0, promptReuse: false, home, modelsDirectory: join(home, "models"), stateDirectory: join(home, "state") },
    logger,
    startTimeoutMs: 20_000,
  });
  try {
    await body(engine);
  } finally {
    await engine.stop();
    await rm(home, { recursive: true, force: true });
  }
}

const available = (await freshEngineBinary(binary)) !== null;

test("an oversized control line is refused alone and the engine keeps serving", { skip: !available && "no engine binary" }, async () => {
  await withEngine(async (engine) => {
    await assert.rejects(engine.request("status", { padding: "x".repeat(200_000) }, { timeoutMs: 3_000 }));
    const status = (await engine.request("status", undefined, { timeoutMs: 10_000 })) as { state?: string };
    assert.ok(status.state, "the engine still answers after the long line");
  });
});

test("Main's router keeps large tool outputs and lists under the line limit, and the engine accepts them", { skip: !available && "no engine binary" }, async () => {
  await withEngine(async (engine) => {
    const answered: unknown[] = [];
    const tools = new OrvletEngineApiTools({
      keys: {
        toolAccess: async () => ({ name: "Editor", workspace: { workspacePath: "/p", name: "p" }, blocked: false, useProjectRules: false, allowRule: () => null }),
        rememberToolRule: async () => {},
        dropToolRule: async () => {},
        blockTools: async () => {},
      },
      windows: {
        order: () => [1],
        send: (_windowId, request) => {
          queueMicrotask(() =>
            tools.resolve(1, request.op === "list"
              ? { requestId: request.requestId, outcome: "done", tools: Array.from({ length: 256 }, (_, index) => ({
                  name: `tool_${index}`, description: "d".repeat(4_000),
                  inputSchema: { type: "object", properties: { text: { type: "string", description: "p".repeat(500) } } } })) }
              : { requestId: request.requestId, outcome: "done", output: "é\"\n".repeat(60_000) }),
          );
          return true;
        },
        cancel: () => {},
      },
      // The real control channel: the engine answers ok for an id it does not know (nothing waits here).
      reply: async (result) => {
        answered.push(await engine.request("apiToolsResult", { apiToolsResult: result }, { timeoutMs: 10_000 }));
        const bytes = Buffer.byteLength(JSON.stringify({ apiToolsResult: result }));
        assert.ok(bytes < API_TOOL_RESULT_LINE_BYTES, `${bytes} bytes`);
      },
      notify: () => {},
      logger,
    });
    await tools.handle({ id: "at_000000000000000000000001", op: "call", keyId: "uk_00000000000000a1", requestId: "r", server: "s", tool: "t", arguments: "{}" });
    await tools.handle({ id: "at_000000000000000000000002", op: "list", keyId: "uk_00000000000000a1", requestId: "r", server: "s" });
    assert.equal(answered.length, 2, "both answers reached the engine");
    const status = (await engine.request("status", undefined, { timeoutMs: 10_000 })) as { state?: string };
    assert.ok(status.state);
  });
});

test("fitting: one tool too large is left out and reported; the tools after it still fit", () => {
  const dropped: string[][] = [];
  const result = fitApiToolsResult({ id: "at_x", tools: [
    { name: "small_1", inputSchema: { type: "object" } },
    { name: "huge", inputSchema: { type: "object", properties: { x: { type: "string", description: "h".repeat(80_000) } } } },
    { name: "small_2", inputSchema: { type: "object" } },
  ] }, API_TOOL_RESULT_LINE_BYTES, (names) => dropped.push(names));
  assert.deepEqual(result.tools?.map((tool) => tool.name), ["small_1", "small_2"]);
  assert.deepEqual(dropped, [["huge"]]);
});

test("fitting: outputs are cut and marked, tool lists keep whole tools in order", () => {
  const output = fitApiToolsResult({ id: "at_x", output: "\u0001".repeat(40_000) });
  assert.ok(Buffer.byteLength(JSON.stringify(output)) < API_TOOL_RESULT_LINE_BYTES);
  assert.ok(output.output?.endsWith("(cut: the tool's output was longer)"));
  const small = fitApiToolsResult({ id: "at_x", output: "short" });
  assert.equal(small.output, "short");
  const list = fitApiToolsResult({ id: "at_x", tools: Array.from({ length: 300 }, (_, index) => ({ name: `t${index}`, description: "x".repeat(3_000), inputSchema: { type: "object" } })) });
  assert.ok(list.tools!.length > 10 && list.tools!.length < 300);
  assert.deepEqual(list.tools!.map((tool) => tool.name), list.tools!.map((_, index) => `t${index}`));
  assert.ok(list.tools!.every((tool) => (tool.description ?? "").length <= 1_000));
});
