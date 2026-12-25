// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/apply-patch-acp.test.ts
// (the runtime is loaded from the built @orvlet/core and @orvlet/adapters packages: build them
// first after changes). End to end through the ACP server with an isolated home and a scripted
// OpenAI-compatible model (specs/patch-and-structural-edit-tools.md,
// specs/local-model-agent-aids.md "Repeated tool calls"): a patch-trained model is offered
// ApplyPatch, applies a multi-file patch after one approval, a failing patch changes nothing,
// ast_edit previews without asking and applies after approval, and a repeated Read gets the
// reminder without being blocked.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { runOrvletAcpAgent } from "../src/acp/entrypoint.ts";
import { createAcpHome, FakeAcpClient, type AcpHome, type FakeModel, type ModelStep } from "./acp-harness.ts";

/**
 * A scripted OpenAI-compatible model that answers only the main agent's requests (the ones that
 * offer ApplyPatch) from the script. The memory extraction that runs after a turn forks the same
 * tools; it gets a plain "Done." and never consumes a step, so the script cannot drift.
 */
async function startScriptedModel(): Promise<FakeModel> {
  const script: ModelStep[] = [];
  const turnRequests: Record<string, unknown>[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const tools = Array.isArray(body.tools) ? (body.tools as { function: { name: string } }[]) : [];
    // The memory extraction subagent forks the main tool list; it is recognized by its prompt.
    const lastUser = [...((body.messages ?? []) as { role: string; content: unknown }[])].reverse().find((message) => message.role === "user");
    const memoryAgent = typeof lastUser?.content === "string" && lastUser.content.includes("memory extraction subagent");
    const main = !memoryAgent && tools.some((tool) => tool.function.name === "ApplyPatch");
    const step: ModelStep = main ? (script.shift() ?? { text: ["Done."] }) : { text: ["Done."] };
    if (main) turnRequests.push(body);
    const base = { id: "fixture", created: 1, model: "fixture-model", object: "chat.completion.chunk" };
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "Fixture" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: Record<string, unknown>, finish: string | null = null) =>
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    if ("toolCall" in step) {
      send({ role: "assistant", tool_calls: [{ index: 0, id: step.toolCall.id, type: "function", function: { name: step.toolCall.name, arguments: JSON.stringify(step.toolCall.arguments) } }] });
      send({}, "tool_calls");
    } else {
      for (const content of "text" in step ? step.text : ["Done."]) send({ content });
      send({}, "stop");
    }
    response.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return {
    port: address.port,
    turnRequests,
    script,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

const MODEL_ID = "gpt-5-fixture";
let model: FakeModel;
let home: AcpHome;
let client: FakeAcpClient;
let server: Promise<void>;
let sessionId: string;
const asked: string[] = [];

before(async () => {
  model = await startScriptedModel();
  home = await createAcpHome(model.port);
  // A patch-trained model id with the Full prompt profile (a local provider is Compact by default).
  const personalPath = home.env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE!;
  const personal = JSON.parse(await readFile(personalPath, "utf8"));
  personal.config.providerConfigRules.providerRules[0].config.personalModelIds = [MODEL_ID];
  personal.config.defaultModelSelection.modelId = MODEL_ID;
  personal.config.modelConfigRules.providerModelRules = [
    { providerId: "fixture", modelId: MODEL_ID, config: { properties: { contextWindow: 131_072, promptProfile: "full" } } },
  ];
  await writeFile(personalPath, JSON.stringify(personal));
  await writeFile(join(home.workspace, "a.txt"), "one\ntwo\nthree\n");
  await writeFile(join(home.workspace, "app.ts"), 'console.log("start");\nconst n = 1;\n');
  client = new FakeAcpClient();
  client.onServerRequest = (request) => {
    const params = request.params as { toolCall?: { title?: string }; options: { optionId: string; kind: string }[] };
    asked.push(String(params.toolCall?.title ?? request.method));
    const once = params.options.find((option) => option.kind === "allow_once");
    return { outcome: { outcome: "selected", optionId: once!.optionId } };
  };
  server = runOrvletAcpAgent({
    env: home.env,
    input: client.input,
    output: client.output,
    stderr: { write: () => true } as never,
    version: "test",
  });
  const response = await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  const created = await client.call("session/new", { cwd: home.workspace, mcpServers: [] });
  assert.equal(created.error, undefined, JSON.stringify(created.error));
  sessionId = (created.result as { sessionId: string }).sessionId;
});

after(async () => {
  client.input.end();
  await server;
  await model.close();
  await home.cleanup();
});

type Message = { role: string; content: unknown; tool_call_id?: string };
const messagesOf = (index: number) => model.turnRequests[index]!.messages as Message[];
const toolResult = (index: number, callId: string) =>
  JSON.stringify(messagesOf(index).find((message) => message.role === "tool" && message.tool_call_id === callId)?.content ?? "");

async function prompt(text: string) {
  const response = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
  assert.deepEqual(response.result, { stopReason: "end_turn" }, JSON.stringify(response.error));
}

test("a patch-trained model is offered ApplyPatch and the structural tools, and applies a multi-file patch", { timeout: 60_000 }, async () => {
  const start = model.turnRequests.length;
  model.script.push(
    {
      toolCall: {
        id: "call_patch",
        name: "ApplyPatch",
        arguments: {
          patch_text: ["*** Begin Patch", "*** Update File: a.txt", "@@", " one", "-two", "+TWO", "*** Add File: notes/b.txt", "+hello", "*** End Patch"].join("\n"),
        },
      },
    },
    { text: ["Patched."] },
  );
  await prompt("Change two to TWO and add notes/b.txt");
  const offered = (model.turnRequests[start]!.tools as { function: { name: string } }[]).map((tool) => tool.function.name);
  for (const name of ["ApplyPatch", "Edit", "ast_grep", "ast_edit"]) assert.ok(offered.includes(name), `${name} offered: ${offered.join(", ")}`);
  assert.equal(await readFile(join(home.workspace, "a.txt"), "utf8"), "one\nTWO\nthree\n");
  assert.equal(await readFile(join(home.workspace, "notes/b.txt"), "utf8"), "hello\n");
  assert.match(toolResult(start + 1, "call_patch"), /The patch was applied\.\\nM a\.txt\\nA notes\/b\.txt/u);
  assert.equal(asked.length, 1, "one approval for the whole patch");
});

test("a patch whose second file does not match changes nothing and tells the model why", { timeout: 60_000 }, async () => {
  const start = model.turnRequests.length;
  model.script.push(
    {
      toolCall: {
        id: "call_bad_patch",
        name: "ApplyPatch",
        arguments: {
          patch_text: ["*** Begin Patch", "*** Update File: a.txt", "@@", "-one", "+ONE", "*** Update File: app.ts", "@@", "-console.log(\"missing\");", "+x", " const n = 1;", "*** End Patch"].join("\n"),
        },
      },
    },
    { text: ["It failed."] },
  );
  await prompt("Try another patch");
  assert.equal(await readFile(join(home.workspace, "a.txt"), "utf8"), "one\nTWO\nthree\n");
  const result = toolResult(start + 1, "call_bad_patch");
  assert.match(result, /Failed to apply hunk 1 of app\.ts/u);
  assert.match(result, /Closest match starts at line 1/u);
});

test("ast_edit previews without asking and applies after one approval", { timeout: 60_000 }, async () => {
  const start = model.turnRequests.length;
  const askedBefore = asked.length;
  const edit = { pattern: "console.log($$$A)", rewrite: "logger.info($$$A)", lang: "typescript" };
  model.script.push(
    { toolCall: { id: "call_preview", name: "ast_edit", arguments: edit } },
    { toolCall: { id: "call_apply", name: "ast_edit", arguments: { ...edit, apply: true } } },
    { text: ["Rewritten."] },
  );
  await prompt("Replace console.log with logger.info");
  assert.match(toolResult(start + 1, "call_preview"), /Preview: 1 match\(es\) in 1 file\(s\)/u);
  assert.equal(asked.length, askedBefore + 1, "only the apply call asked");
  assert.equal(await readFile(join(home.workspace, "app.ts"), "utf8"), 'logger.info("start");\nconst n = 1;\n');
  assert.match(toolResult(start + 2, "call_apply"), /Rewrote 1 match\(es\) in 1 file\(s\)/u);
});

test("the third identical Read in a row brings the reminder; every Read still runs", { timeout: 60_000 }, async () => {
  const start = model.turnRequests.length;
  const read = (id: string) => ({ toolCall: { id, name: "Read", arguments: { file_path: join(home.workspace, "a.txt") } } });
  model.script.push(read("r1"), read("r2"), read("r3"), { text: ["Stopping."] });
  await prompt("Read a.txt");
  const reminder = /You have called Read with the same input 3 times in a row/u;
  assert.doesNotMatch(JSON.stringify(messagesOf(start + 2)), reminder, "no reminder after two reads");
  const fourth = JSON.stringify(messagesOf(start + 3));
  assert.match(fourth, reminder);
  // Every call ran and returned a result (Read answers an unchanged file with a short note).
  for (const [offset, id] of [[1, "r1"], [2, "r2"], [3, "r3"]] as const) {
    assert.match(toolResult(start + offset, id), /TWO|file unchanged since your last Read/u, `${id} ran`);
  }
});
