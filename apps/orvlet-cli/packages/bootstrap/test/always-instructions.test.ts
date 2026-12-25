// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/always-instructions.test.ts
// (the runtime is loaded from the built @orvlet/core package: build it first after core changes).
// Instructions applied every turn (specs/personalization.md): the port reads the user's file and the
// project's file only when folder trust allows it; end to end, the reminder is added once in front of
// the first turn's user message, later requests keep it in place (append-only, so each request's
// history is a prefix of the next), and an edited file adds a new copy.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createAlwaysInstructionsPort } from "../src/app/always-instructions-port.ts";
import { runOrvletAcpAgent } from "../src/acp/entrypoint.ts";
import { createAcpHome, FakeAcpClient, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

test("the port reads the user's file, and the project's file only when the folder is trusted", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-always-port-"));
  try {
    const project = join(home, "project");
    await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
    await mkdir(join(project, ".orvlet"), { recursive: true });
    const port = createAlwaysInstructionsPort({ env: { HOME: home } });
    assert.equal(await port.read({ workspaceRoot: project }), undefined);
    await writeFile(join(home, ".orvlet", "always-instructions.md"), "Answer in British English.\n");
    await writeFile(join(project, ".orvlet", "always-instructions.md"), "Use pnpm, never npm.");
    // No trust file (a CLI-only install): the project file is skipped (fails closed, like hooks).
    let text = await port.read({ workspaceRoot: project });
    assert.match(text ?? "", /Your instructions:\nAnswer in British English\./u);
    assert.doesNotMatch(text ?? "", /pnpm/u, "no trust file allows nothing");
    const trustFile = join(home, ".orvlet", "cli", "folder-trust.json");
    // `orvlet trust` without the desktop's migration: the explicit decision counts.
    await writeFile(
      trustFile,
      JSON.stringify({ version: 1, folders: { [project]: { decision: "trusted", decidedAt: 1, source: "cli" } } }),
    );
    assert.match((await port.read({ workspaceRoot: project })) ?? "", /This project's instructions:\nUse pnpm, never npm\./u);
    await writeFile(trustFile, JSON.stringify({ version: 1, migrated: true, folders: {} }));
    text = await port.read({ workspaceRoot: project });
    assert.match(text ?? "", /British English/u);
    assert.doesNotMatch(text ?? "", /pnpm/u, "an undecided folder on a migrated host is skipped");
    await writeFile(
      trustFile,
      JSON.stringify({ version: 1, migrated: true, folders: { [project]: { decision: "trusted", decidedAt: 1, source: "prompt" } } }),
    );
    assert.match((await port.read({ workspaceRoot: project })) ?? "", /pnpm/u);
    await writeFile(trustFile, "{not json");
    assert.doesNotMatch((await port.read({ workspaceRoot: project })) ?? "", /pnpm/u, "an unreadable trust file allows nothing");
    await writeFile(join(home, ".orvlet", "always-instructions.md"), `${"x".repeat(5_000)}`);
    assert.match((await port.read({ workspaceRoot: project })) ?? "", /\[truncated\]/u);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

let model: FakeModel;
let home: AcpHome;
let client: FakeAcpClient;
let server: Promise<void>;

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
  await writeFile(join(home.home, ".orvlet", "always-instructions.md"), "ALWAYS-MARKER: reply in haiku.");
  client = new FakeAcpClient();
  server = runOrvletAcpAgent({
    env: home.env,
    input: client.input,
    output: client.output,
    stderr: { write: () => true } as never,
    version: "test",
  });
  const response = await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
});

after(async () => {
  client.input.end();
  await server;
  await model.close();
  await home.cleanup();
});

type ChatMessage = { role: string; content: unknown };

function markerCount(messages: ChatMessage[]): number {
  return messages.filter((message) => JSON.stringify(message.content).includes("ALWAYS-MARKER")).length;
}

function withoutCacheMarkers(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (key, entry) => (key === "cache_control" ? undefined : entry)));
}

test("the instructions are added once, kept in place by later turns, and added again after an edit", { timeout: 60_000 }, async () => {
  const created = await client.call("session/new", { cwd: home.workspace, mcpServers: [] });
  assert.equal(created.error, undefined, JSON.stringify(created.error));
  const sessionId = (created.result as { sessionId: string }).sessionId;
  client.onServerRequest = (request) => {
    const params = request.params as { options: { optionId: string; kind: string }[] };
    return { outcome: { outcome: "selected", optionId: params.options.find((o) => o.kind === "allow_once")!.optionId } };
  };
  await writeFile(join(home.workspace, "notes.md"), "hello\n");
  model.script.push(
    { toolCall: { id: "call_read", name: "Read", arguments: { file_path: "notes.md" } } },
    { text: ["First answer."] },
    { text: ["Second answer."] },
  );
  const before = model.turnRequests.length;
  const first = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "First question" }] });
  assert.deepEqual(first.result, { stopReason: "end_turn" }, JSON.stringify(first.error));
  const second = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Second question" }] });
  assert.deepEqual(second.result, { stopReason: "end_turn" }, JSON.stringify(second.error));
  const requests = model.turnRequests.slice(before);
  assert.equal(requests.length, 3, "two steps in the first turn, one in the second");
  for (const [index, body] of requests.entries()) {
    const messages = body.messages as ChatMessage[];
    assert.equal(markerCount(messages), 1, `request ${index} carries exactly one copy`);
    const at = messages.findIndex((message) => JSON.stringify(message.content).includes("ALWAYS-MARKER"));
    const userAt = messages.findIndex((message) => message.role === "user" && JSON.stringify(message.content).includes("First question"));
    assert.ok(userAt > 0 && at === userAt - 1, `request ${index}: in front of the first turn's user message (at=${at} user=${userAt})`);
    assert.match(JSON.stringify(messages[at]!.content), /These instructions apply to every turn of this task/u);
    if (index > 0) {
      const previous = withoutCacheMarkers(requests[index - 1]!.messages) as unknown[];
      const next = withoutCacheMarkers(messages) as unknown[];
      assert.deepEqual(next.slice(0, previous.length), previous, `request ${index - 1}'s history is a prefix of request ${index}'s`);
    }
  }

  // An edited file adds a new copy in front of that turn's message; the first copy stays.
  await writeFile(join(home.home, ".orvlet", "always-instructions.md"), "ALWAYS-MARKER: reply in limericks.");
  model.script.push({ text: ["Third answer."] });
  const third = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Third question" }] });
  assert.deepEqual(third.result, { stopReason: "end_turn" }, JSON.stringify(third.error));
  const messages = model.turnRequests.at(-1)!.messages as ChatMessage[];
  assert.equal(markerCount(messages), 2);
  const newAt = messages.findIndex((message) => JSON.stringify(message.content).includes("limericks"));
  const thirdAt = messages.findIndex((message) => message.role === "user" && JSON.stringify(message.content).includes("Third question"));
  assert.equal(newAt, thirdAt - 1, "the new copy is in front of the third turn's message");
});
