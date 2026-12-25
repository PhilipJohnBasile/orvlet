// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/acp-inline-skills-row1687.test.ts
// specs/sdk-inline-skills.md (row 1687): in-code skills and subagents passed with `_meta.orvlet` on
// `session/new`, against the real runtime and a scripted model in an isolated home.
import assert from "node:assert/strict";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { runOrvletAcpAgent } from "../src/acp/entrypoint.ts";
import { createAcpHome, FakeAcpClient, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

let model: FakeModel;
let home: AcpHome;
let client: FakeAcpClient;
let server: Promise<void>;

const GREETING = {
  name: "sdk-greeting",
  description: "Greets the user in the house style.",
  body: "Always greet with the words PINEAPPLE-HELLO.",
};

before(async () => {
  // The memory extraction that runs after a turn gets a plain answer and never consumes a step.
  model = await startFakeModel([], { respond: (body) => (isMemoryAgent(body) ? { text: ["Done."] } : undefined) });
  // Full prompt size (a local provider is Compact by default) so Skill and Agent are offered.
  home = await createAcpHome(model.port, undefined, {
    modelProperties: { contextWindow: 131_072, promptProfile: "full" },
  });
  const projectSkill = join(home.workspace, ".orvlet", "skills", "project-skill");
  await mkdir(projectSkill, { recursive: true });
  await writeFile(
    join(projectSkill, "SKILL.md"),
    "---\nname: project-skill\ndescription: A skill from the project folder.\n---\nProject skill body.\n",
  );
  client = new FakeAcpClient();
  client.onServerRequest = (request) => {
    const params = request.params as { options: { optionId: string; kind: string }[] };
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
  const init = await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
  assert.equal(init.error, undefined);
});

after(async () => {
  client.input.end();
  await server;
  await model.close();
  await home.cleanup();
});

function isMemoryAgent(body: Record<string, unknown>): boolean {
  const users = ((body.messages ?? []) as { role: string; content: unknown }[]).filter((entry) => entry.role === "user");
  const last = users.at(-1)?.content;
  return typeof last === "string" && last.includes("memory extraction subagent");
}

/** Turn requests from index `from` on, without memory extraction. */
function turns(from: number): Record<string, unknown>[] {
  return model.turnRequests.slice(from).filter((body) => !isMemoryAgent(body));
}

function offeredToolNames(body: Record<string, unknown>): string[] {
  return ((body.tools as { function: { name: string } }[] | undefined) ?? []).map((tool) => tool.function.name);
}

function toolResultText(body: Record<string, unknown>, callId: string): string {
  const message = (body.messages as { role: string; content: unknown; tool_call_id?: string }[]).find(
    (entry) => entry.role === "tool" && entry.tool_call_id === callId,
  );
  return typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? "");
}

async function newSession(meta: Record<string, unknown>) {
  return await client.call("session/new", { cwd: home.workspace, mcpServers: [], _meta: { orvlet: meta } });
}

test("an in-code skill is listed to the model and loaded by the Skill tool", { timeout: 90_000 }, async () => {
  const created = await newSession({ skills: [GREETING] });
  assert.equal(created.error, undefined, JSON.stringify(created.error));
  const sessionId = (created.result as { sessionId: string }).sessionId;
  model.script.push(
    { toolCall: { id: "call_inline_skill", name: "Skill", arguments: { skill: "sdk-greeting" } } },
    { text: ["PINEAPPLE-HELLO"] },
  );
  const before = model.turnRequests.length;
  const response = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Say hi" }] });
  assert.deepEqual(response.result, { stopReason: "end_turn" }, JSON.stringify(response.error));
  const first = turns(before)[0]!;
  assert.ok(offeredToolNames(first).includes("Skill"));
  assert.ok(JSON.stringify(first).includes("sdk-greeting"), "the in-code skill is listed");
  assert.ok(JSON.stringify(first).includes("project-skill"), "folder skills are still listed");
  const loaded = toolResultText(turns(before)[1]!, "call_inline_skill");
  assert.match(loaded, /PINEAPPLE-HELLO/u);
  assert.doesNotMatch(loaded, /Base directory for this skill/u);
  // Nothing was written into the skill folders.
  assert.deepEqual((await readdir(join(home.workspace, ".orvlet", "skills"))).sort(), ["project-skill"]);
});

test("a subagent with skills none gets no Skill tool; an explicit list can load the in-code skill", { timeout: 120_000 }, async () => {
  const created = await newSession({
    skills: [GREETING],
    agents: [
      { name: "no-skills", description: "Helper without skills.", prompt: "You help.", skills: "none" },
      { name: "greeter", description: "Helper with the greeting.", prompt: "You greet.", skills: ["sdk-greeting"] },
    ],
  });
  assert.equal(created.error, undefined, JSON.stringify(created.error));
  const sessionId = (created.result as { sessionId: string }).sessionId;

  model.script.push(
    { toolCall: { id: "call_agent_none", name: "Agent", arguments: { description: "Plain help", prompt: "Help me", subagent_type: "no-skills" } } },
    { text: ["Helped."] },
    { text: ["The helper finished."] },
  );
  let before = model.turnRequests.length;
  let response = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Use the helper" }] });
  assert.deepEqual(response.result, { stopReason: "end_turn" }, JSON.stringify(response.error));
  const child = turns(before)[1]!;
  assert.ok(JSON.stringify(child).includes("You help."), "the second request is the subagent's");
  assert.ok(!offeredToolNames(child).includes("Skill"), `child tools: ${offeredToolNames(child).join(", ")}`);
  assert.ok(!JSON.stringify(child).includes("sdk-greeting"), "the subagent sees no skill");

  model.script.push(
    { toolCall: { id: "call_agent_greeter", name: "Agent", arguments: { description: "Greet", prompt: "Greet me", subagent_type: "greeter" } } },
    { toolCall: { id: "call_child_skill", name: "Skill", arguments: { skill: "sdk-greeting" } } },
    { text: ["PINEAPPLE-HELLO"] },
    { text: ["The greeter finished."] },
  );
  before = model.turnRequests.length;
  response = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Use the greeter" }] });
  assert.deepEqual(response.result, { stopReason: "end_turn" }, JSON.stringify(response.error));
  const greeter = turns(before)[1]!;
  assert.ok(offeredToolNames(greeter).includes("Skill"));
  // An explicit skill list narrows skills, not tools: with no tools allowlist the subagent keeps its
  // ordinary tools (a real-model run found it was offered only Skill).
  for (const tool of ["Read", "Bash", "Edit"]) {
    assert.ok(offeredToolNames(greeter).includes(tool), `greeter tools: ${offeredToolNames(greeter).join(", ")}`);
  }
  assert.ok(JSON.stringify(greeter).includes("sdk-greeting"));
  const text = JSON.stringify(greeter);
  const at = text.indexOf("project-skill");
  assert.ok(at < 0, "the explicit list hides other skills");
  assert.match(toolResultText(turns(before)[2]!, "call_child_skill"), /PINEAPPLE-HELLO/u);
});

test("conflicting in-code definitions are rejected before a session starts", { timeout: 60_000 }, async () => {
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ skills: [GREETING, GREETING] }, /Two in-code skills/u],
    [{ skills: [{ ...GREETING, name: "project-skill" }] }, /name of an installed skill/u],
    [{ agents: [{ name: "a", description: "x", prompt: "p" }, { name: "a", description: "y", prompt: "q" }] }, /Two in-code agents/u],
    [{ agents: [{ name: "Explore", description: "x", prompt: "p" }] }, /reserved/u],
    [{ agents: [{ name: "b", description: "x", prompt: "p", skills: ["missing-skill"] }] }, /unknown skill/u],
    [{ agents: [{ name: "c", description: "x", prompt: "p", model: "nowhere/none" }] }, /not configured/u],
    [{ skills: [{ ...GREETING, name: "Bad Name" }] }, /invalid/u],
  ];
  for (const [meta, message] of cases) {
    const response = await newSession(meta);
    const error = response.error as { code: number; message: string } | undefined;
    assert.equal(error?.code, -32602, JSON.stringify(meta));
    assert.match(error!.message, message);
  }
});
