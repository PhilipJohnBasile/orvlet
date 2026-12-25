// Real-model arm of row 1985 (specs/tool-reflection.md "Real-model run"): the same real AgentRuntime and noisy loopback MCP
// fixture as tool-reflection-recovery-row1985.test.ts, but the model is a real local OpenAI-compatible endpoint.
// Run: ORVLET_REAL_MODEL_ENDPOINT=http://127.0.0.1:<port>/v1 node --import tsx core/test/tool-reflection-real-model-row1985.ts [outfile.json]
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemorySessionEventStore, type SessionId } from "@orvlet/contracts";
import { ApiKeyAccessConfig, createRegistryProviderConfig, ProviderApiConfig, ProviderConfig } from "../../../../../packages/provider/src/index.ts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import { createMcpAdapter } from "../../adapters/src/mcp/index.ts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { AiSdkModelAdapter } from "../../adapters/src/model/runner.ts";
import { CLEAN_TEXT, NOISE_BY_TASK, TASK_IDS, startNoisyFixture } from "./tool-reflection-fixture-row1985.ts";

const endpoint = process.env.ORVLET_REAL_MODEL_ENDPOINT;
if (!endpoint || !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/u.test(endpoint)) throw new Error("Set ORVLET_REAL_MODEL_ENDPOINT to an http loopback /v1 URL.");
const provider = createRegistryProviderConfig(new ProviderConfig({
  group: "standard-personal", access: new ApiKeyAccessConfig({ apiKey: "local" }),
  api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl: endpoint }),
}));
if (!provider.ok) throw new Error(JSON.stringify(provider.issues));
const modelConfig = {
  enabled: true,
  properties: {
    contextWindow: 32_768, requiresMfjsToolSchema: false,
    inputFormat: { supportsText: true, supportsImage: false, supportsAudio: false, supportsVideo: false, supportsPdf: false },
    outputFormat: { supportsText: true }, supportsToolCall: true, supportsJsonSchemaOutput: false, supportsNativeWebSearch: false, supportsMidConversationSystem: false,
  },
  optionSpecs: { maxOutputTokens: { max: 1024, map: "{}" }, reasoningLevel: { values: ["low"], map: "{}" } },
} as never;

async function runTask(url: string, task: string, reflection: boolean, workspace: string) {
  const adapter = new AiSdkModelAdapter({ env: {}, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false } });
  const model = adapter.createModel({ providerId: "local", modelId: "local", providerConfig: provider.config, modelConfig, options: { maxOutputTokens: 512, reasoningLevel: "low" }, promptProfile: "compact", loopbackEndpoint: true, localEndpoint: true } as never);
  const mcp = createMcpAdapter({ clientVersion: "test" });
  const runtime = new AgentRuntime(
    `real-${task}-${reflection}` as SessionId,
    {
      mcp: { enabled: true, servers: { fake: { type: "http", url, autoApproveReadOnly: true } as never } },
      workingDirectory: workspace, modelSelection: { providerId: "local", modelId: "local" }, modelStreaming: "off",
      toolReflection: { enabled: reflection },
    },
    { eventStore: new InMemorySessionEventStore(), fileSystemPort: new NodeFileSystemAdapter(), modelFactory: () => model, mcpPort: mcp },
  );
  let response = "";
  try {
    const result = await runtime.executeTurn(`Use the lookup tool to fetch record ${task} and tell me its rows.`);
    response = JSON.stringify(result).slice(0, 400);
  } catch (error) {
    response = `error: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300);
  } finally {
    runtime.beginShutdown();
    await mcp.close();
  }
  return response;
}

const temporary = await mkdtemp(join(tmpdir(), "orvlet-reflection-real-"));
const workspace = await realpath(temporary);
const fixture = await startNoisyFixture();
const out: Record<string, { recovered: string[]; callsByTask: Record<string, Array<{ refined: boolean }>> }> = {};
try {
  for (const reflection of [false, true]) {
    const recovered: string[] = [];
    const callsByTask: Record<string, Array<{ refined: boolean }>> = {};
    for (const task of TASK_IDS) {
      const before = fixture.calls.length;
      const response = await runTask(fixture.url, task, reflection, workspace);
      const calls = fixture.calls.slice(before).filter((c) => c.task === task);
      callsByTask[task] = calls.map((c) => ({ refined: c.refined }));
      const ok = calls.some((c) => c.refined) || response.includes("[1, 2, 3]") || response.includes("1, 2, 3");
      if (calls.some((c) => c.refined)) recovered.push(task);
      process.stderr.write(`reflection=${reflection} ${task} (${NOISE_BY_TASK[task]}): calls=${calls.length} refined=${calls.some((c) => c.refined)} answered=${ok}\n`);
    }
    out[reflection ? "with" : "without"] = { recovered, callsByTask };
  }
} finally {
  fixture.server.close();
  await rm(temporary, { recursive: true, force: true });
}
const summary = { without: `${out.without!.recovered.length}/${TASK_IDS.length}`, with: `${out.with!.recovered.length}/${TASK_IDS.length}`, clean: CLEAN_TEXT, detail: out };
console.log(JSON.stringify(summary));
if (process.argv[2]) await writeFile(process.argv[2], JSON.stringify(summary, null, 2));
process.exit(0);
