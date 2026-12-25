// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/acp-bash-only-tool-profile-row1983.test.ts
// (the runtime is loaded from the built @orvlet/core package: build it first after core changes).
// Ledger row 1983 (specs/harness-tool-profile-row1983.md): a model set to the bash-only tool profile is
// sent Bash alone, finishes an edit task through Bash, and the command still asks for approval.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runOrvletAcpAgent } from "../src/acp/entrypoint.ts";
import { createAcpHome, FakeAcpClient, startFakeModel, type ModelStep } from "./acp-harness.ts";

interface RunResult {
  names: string[];
  bytes: number;
  permissions: Record<string, any>[];
  file: string | undefined;
}

async function run(modelProperties: Record<string, unknown>, script: (target: string) => ModelStep[]): Promise<RunResult> {
  const model = await startFakeModel([]);
  const home = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 200_000, promptProfile: "full", ...modelProperties } });
  const target = join(home.workspace, "out.txt");
  model.script.push(...script(target));
  const client = new FakeAcpClient();
  const permissions: Record<string, any>[] = [];
  client.onServerRequest = (request) => {
    if (request.method !== "session/request_permission") return { outcome: { outcome: "cancelled" } };
    const params = request.params as Record<string, any>;
    permissions.push(params);
    const once = params.options.find((option: { kind: string }) => option.kind === "allow_once");
    return { outcome: { outcome: "selected", optionId: once.optionId } };
  };
  const server = runOrvletAcpAgent({ env: home.env, input: client.input, output: client.output, stderr: { write: () => true } as never, version: "test" });
  try {
    await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const created = await client.call("session/new", { cwd: home.workspace, mcpServers: [] });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    const response = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Write hello into out.txt" }] });
    assert.deepEqual(response.result, { stopReason: "end_turn" }, JSON.stringify(response.error));
    const tools = model.turnRequests[0]!.tools as { function: { name: string } }[];
    const file = await readFile(target, "utf8").catch(() => undefined);
    return { names: tools.map((tool) => tool.function.name), bytes: JSON.stringify(tools).length, permissions, file };
  } finally {
    client.input.end();
    await server;
    await model.close();
    await home.cleanup();
  }
}

const viaBash = (target: string): ModelStep[] => [
  { toolCall: { id: "bash_1", name: "Bash", arguments: { command: `printf 'hello\\n' > '${target}'`, description: "Write the file" } } },
  { text: ["Done."] },
];

test("bash-only sends Bash alone, completes the edit through Bash and still asks for approval", { timeout: 120_000 }, async () => {
  const bashOnly = await run({ toolProfile: "bash-only" }, viaBash);
  assert.deepEqual(bashOnly.names, ["Bash"]);
  assert.equal(bashOnly.file, "hello\n");
  assert.ok(bashOnly.permissions.length >= 1, "the Bash command went through the permission broker");

  const all = await run({}, viaBash);
  assert.ok(all.names.length > 10 && all.names.includes("Bash"), `all offers ${all.names.length} tools`);
  assert.equal(all.file, "hello\n");
  console.log(`row1983 first-request tool payload: bash-only ${bashOnly.names.length} tool / ${bashOnly.bytes} bytes; all ${all.names.length} tools / ${all.bytes} bytes`);
  assert.ok(bashOnly.bytes < all.bytes / 20);
});
