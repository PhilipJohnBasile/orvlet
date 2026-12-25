// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/skill-catalog-idle-refresh.row2082.test.ts
// specs/skill-catalog-idle-refresh.md (row 2082), through the real Orvlet protocol agent over in-memory
// NDJSON against a scripted model in an isolated home: a skill added or removed on disk while a task is
// open reaches that task at its next turn, without /reload; an unchanged catalog changes nothing.
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { FakeHost, startModel, textOf, type Model, type RecordedRequest } from "./protocol-host-harness.ts";

let model: Model;
let home: AcpHome;
let host: FakeHost;
let agent: Promise<void>;

before(async () => {
  model = await startModel();
  home = await createAcpHome(model.port);
  // The Full prompt size lists the skills in the context (a local provider is Compact by default).
  const personalPath = home.env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE!;
  const personal = JSON.parse(await readFile(personalPath, "utf8"));
  personal.config.modelConfigRules.providerModelRules = [
    { providerId: "fixture", modelId: "fixture-model", config: { properties: { contextWindow: 131_072, promptProfile: "full" } } },
  ];
  await writeFile(personalPath, JSON.stringify(personal));
  host = new FakeHost();
  agent = runOrvletProtocolAgent({
    cwd: home.workspace,
    env: home.env,
    input: host.input,
    output: host.output,
    presentationSurface: "desktop",
    version: "test",
  });
});

after(async () => {
  host.input.end();
  await agent.catch(() => undefined);
  await model.close();
  await home.cleanup();
});

const requestText = (request: RecordedRequest) => request.messages.map((message) => textOf(message.content)).join("\n");

async function writeSkill(name: string, description: string): Promise<void> {
  const dir = join(home.home, ".orvlet", "skills", name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nDo the thing.\n`);
}

async function send(sessionId: string, text: string): Promise<RecordedRequest> {
  const before = model.requests.length;
  model.script.push({ kind: "deltas", parts: ["Done."] });
  const sent = await host.command("sendText", sessionId, { text });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await host.waitFor(() => model.requests.length >= before + 1, 30_000, "a model request");
  await host.waitFor(() => host.control(sessionId)?.phase !== "running", 30_000, "the turn to finish");
  await new Promise((done) => setTimeout(done, 200));
  return model.requests[before]!;
}

test("a skill added or removed on disk reaches the open task at its next turn; an unchanged catalog changes nothing", { timeout: 90_000 }, async () => {
  await writeSkill("alpha-helper", "Helps with alpha work");
  const ack = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" } });
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  const subscribed = await host.call("v4/conversation/subscribe", { topic: `conversation/${sessionId}`, connectionId: `test-${sessionId}`, clientMode: "desktop-continuous" });
  assert.equal(subscribed.error, undefined, JSON.stringify(subscribed.error));

  const first = await send(sessionId, "Turn one");
  assert.match(requestText(first), /alpha-helper/u, "the first turn lists the skill present at its start");
  assert.doesNotMatch(requestText(first), /beta-helper/u);

  // Nothing changed: the same catalog is sent again (no refresh side effects).
  const same = await send(sessionId, "Turn two");
  assert.match(requestText(same), /alpha-helper/u);
  assert.doesNotMatch(requestText(same), /beta-helper/u);

  // The task stays open while the skills folder changes.
  await writeSkill("beta-helper", "Helps with beta work");
  await rm(join(home.home, ".orvlet", "skills", "alpha-helper"), { recursive: true, force: true });
  const changed = await send(sessionId, "Turn three");
  assert.match(requestText(changed), /beta-helper/u, "the new skill is offered at the next turn");
  assert.doesNotMatch(requestText(changed), /alpha-helper/u, "the removed skill is gone at the next turn");
});
