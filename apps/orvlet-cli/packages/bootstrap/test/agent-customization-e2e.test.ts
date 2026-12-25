// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/agent-customization-e2e.test.ts
// End-to-end: a fake desktop Host drives the real Orvlet protocol agent over in-memory NDJSON
// against a scripted OpenAI-compatible model server in an isolated home.
// - specs/stream-rules.md: a rule fires on streamed text, the step is repeated with the correction,
//   the notice row appears, the discarded text is not kept, and the per-turn budget holds.
// - specs/prompt-templates.md: an override in the storage root reaches the model request; the
//   locked security notice stays.
// - specs/agent-profiles.md: an Orchestrator task carries its routing instructions.
// - specs/skill-curator.md: a Skill tool call records one use.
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

async function writeUserFile(name: string, value: unknown): Promise<void> {
  await writeFile(join(home.home, ".orvlet", name), JSON.stringify(value));
}

before(async () => {
  model = await startModel();
  home = await createAcpHome(model.port);
  // The Full prompt size (a local provider is Compact by default): the Skill tool and the Full sections.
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

async function runTurn(text: string, expectedRequests: number, extra: Record<string, unknown> = {}): Promise<string> {
  const ack = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" }, ...extra });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  const subscribed = await host.call("v4/conversation/subscribe", {
    topic: `conversation/${sessionId}`,
    connectionId: `test-${sessionId}`,
    clientMode: "desktop-continuous",
  });
  assert.equal(subscribed.error, undefined, JSON.stringify(subscribed.error));
  const before = model.requests.length;
  const sent = await host.command("sendText", sessionId, { text });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await host.waitFor(() => model.requests.length >= before + expectedRequests, 30_000, `${expectedRequests} model requests`);
  await host.waitFor(() => host.control(sessionId)?.phase !== "running", 30_000, "the turn to finish");
  await new Promise((done) => setTimeout(done, 200));
  return sessionId;
}

const reminderText = (request: RecordedRequest) => request.messages.map((message) => textOf(message.content)).join("\n");

test("a stream rule stops the request, retries with the correction and shows a notice", { timeout: 60_000 }, async () => {
  await writeUserFile("stream-rules.json", {
    version: 1,
    rules: [{ id: "no-todos", name: "No TODOs", match: "phrase", pattern: "TODO: implement", correction: "Implement it fully." }],
  });
  model.script.push(
    { kind: "deltas", parts: ["Here is the code.\n", "// TODO: imp", "lement the rest\n", "more text"] },
    { kind: "deltas", parts: ["Here is the full implementation."] },
  );
  const before = model.requests.length;
  const sessionId = await runTurn("Write the parser", 2);
  const [first, second] = model.requests.slice(before);
  assert.equal(model.requests.length - before, 2, "exactly one retry");
  assert.doesNotMatch(reminderText(first!), /Stream rule "No TODOs"/u);
  assert.match(reminderText(second!), /Stream rule "No TODOs": Implement it fully\./u);
  assert.doesNotMatch(reminderText(second!), /TODO: implement/u, "the discarded output is not sent back");

  const rows = host.rows(sessionId);
  const notices = rows.filter((row) => row.kind === "timelineMarker" && (row.marker as { type?: string }).type === "streamRuleFired");
  assert.equal(notices.length, 1);
  assert.deepEqual(notices[0]!.marker, { type: "streamRuleFired", ruleName: "No TODOs", source: "user", attempt: 1, maxRetries: 2 });
  const texts = rows.filter((row) => row.kind === "assistantText").map((row) => String(row.text));
  assert.ok(texts.includes("Here is the full implementation."), JSON.stringify(texts));
  assert.ok(!texts.some((text) => text.includes("TODO: implement")), JSON.stringify(texts));
});

test("the per-turn budget stops interruptions after maxRetriesPerTurn", { timeout: 60_000 }, async () => {
  await writeUserFile("stream-rules.json", {
    version: 1,
    maxRetriesPerTurn: 1,
    rules: [{ id: "no-todos", match: "phrase", pattern: "TODO: implement", correction: "Implement it." }],
  });
  model.script.push(
    { kind: "deltas", parts: ["// TODO: implement a"] },
    { kind: "deltas", parts: ["// TODO: implement b"] },
  );
  const before = model.requests.length;
  const sessionId = await runTurn("Write it", 2);
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(model.requests.length - before, 2, "one retry, then the answer is kept");
  const rows = host.rows(sessionId);
  assert.equal(rows.filter((row) => row.kind === "timelineMarker" && (row.marker as { type?: string }).type === "streamRuleFired").length, 1);
  assert.ok(rows.some((row) => row.kind === "assistantText" && String(row.text).includes("TODO: implement b")));
  await writeUserFile("stream-rules.json", { version: 1, rules: [] });
});

test("prompt template overrides reach the request; the Orchestrator adds its instructions", { timeout: 60_000 }, async () => {
  await writeUserFile("prompt-templates.json", {
    version: 1,
    global: { communication: "Answer in the voice of a ship's log." },
    profiles: { orchestrator: { context_management: "" } },
  });
  const before = model.requests.length;
  await runTurn("Hello", 1, { agentProfile: "orchestrator" });
  const system = model.requests[before]!.messages
    .filter((message) => message.role === "system")
    .map((message) => textOf(message.content))
    .join("\n");
  assert.match(system, /Answer in the voice of a ship's log\./u);
  assert.doesNotMatch(system, /# Communicating with the user/u);
  assert.match(system, /For actions that are hard to reverse or outward-facing, confirm first/u, "locked section kept");
  assert.match(system, /IMPORTANT: Assist with authorized security testing/u, "security notice kept");
  assert.doesNotMatch(system, /# Context management/u, "the profile's empty override removes the section");
  assert.match(system, /# Agent profile: Orchestrator\nYou are working as an orchestrator/u);
  await writeUserFile("prompt-templates.json", { version: 1, global: {}, profiles: {} });
});

test("override variables are filled in; project variables need a trusted folder", { timeout: 60_000 }, async () => {
  await writeUserFile("prompt-templates.json", {
    version: 1,
    global: {
      communication:
        'PROJECT={{workspace}} BRANCH={{git_branch}} TEAM={{var.team}} KEEP={{unknown}} {{ var.missing }} {% if git_branch == "(no branch)" %}JINJA=NO_BRANCH{% else %}JINJA=BRANCH{% endif %}',
    },
    profiles: {},
  });
  await mkdir(join(home.workspace, ".orvlet"), { recursive: true });
  await writeFile(
    join(home.workspace, ".orvlet", "prompt-variables.json"),
    JSON.stringify({ version: 1, variables: { team: "payments\nplatform", "Bad-Name": "x" } }),
  );
  const systemOf = (index: number) =>
    model.requests[index]!.messages
      .filter((message) => message.role === "system")
      .map((message) => textOf(message.content))
      .join("\n");
  const trustFile = join(home.home, ".orvlet", "cli", "folder-trust.json");
  const trust = (decision: string) =>
    writeFile(trustFile, JSON.stringify({ version: 1, migrated: true, folders: { [home.workspace]: { decision, decidedAt: 1, source: "prompt" } } }));
  await trust("untrusted");
  const untrusted = model.requests.length;
  await runTurn("Hello", 1);
  const untrustedSystem = systemOf(untrusted);
  assert.match(
    untrustedSystem,
    /PROJECT=project BRANCH=\(no branch\) TEAM=\{\{var\.team\}\} KEEP=\{\{unknown\}\} \{\{ var\.missing \}\} JINJA=NO_BRANCH/u,
  );
  await trust("trusted");
  const trusted = model.requests.length;
  await runTurn("Hello again", 1);
  assert.match(systemOf(trusted), /TEAM=payments platform KEEP=\{\{unknown\}\}/u, "trusted project variables are filled in");
  await writeUserFile("prompt-templates.json", { version: 1, global: {}, profiles: {} });
  await rm(trustFile, { force: true });
});

test("a Skill tool load records one local use for the curator", { timeout: 60_000 }, async () => {
  const skillDir = join(home.home, ".orvlet", "skills", "demo-skill");
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), "---\nname: demo-skill\ndescription: A demo skill for the curator test\n---\n\nSay hi.\n");
  model.script.push(
    { kind: "toolCall", id: "call_skill", name: "Skill", arguments: { skill: "demo-skill" } },
    { kind: "deltas", parts: ["Loaded."] },
  );
  const before = model.requests.length;
  await runTurn("Use the demo skill", 2);
  assert.ok(model.requests[before]!.tools.includes("Skill"), "the Skill tool is offered");
  const deadline = Date.now() + 5_000;
  let usage: { skills?: Record<string, { name: string; count: number }> } = {};
  while (Date.now() < deadline) {
    try {
      usage = JSON.parse(await readFile(join(home.home, ".orvlet", "skill-usage.json"), "utf8"));
      break;
    } catch {
      await new Promise((done) => setTimeout(done, 50));
    }
  }
  const entries = Object.entries(usage.skills ?? {});
  assert.equal(entries.length, 1, JSON.stringify(usage));
  assert.match(entries[0]![0], /demo-skill\/SKILL\.md$/u);
  assert.deepEqual({ name: entries[0]![1].name, count: entries[0]![1].count }, { name: "demo-skill", count: 1 });
});

test("the compaction and general-purpose subagent templates reach their requests", { timeout: 60_000 }, async () => {
  await writeUserFile("prompt-templates.json", {
    version: 1,
    global: {
      subagent_general_purpose: "SUBAGENT-TEMPLATE-MARK: you help the main agent; answer in one line.",
      compaction: "COMPACTION-TEMPLATE-MARK: list only the decisions made so far.",
    },
    profiles: {},
  });
  model.script.push(
    { kind: "toolCall", id: "call_agent_1", name: "Agent", arguments: { subagent_type: "general-purpose", description: "Look around", prompt: "Say which files exist." } },
    { kind: "deltas", parts: ["Subagent: nothing here."] },
    { kind: "deltas", parts: ["Main: done."] },
  );
  const before = model.requests.length;
  const sessionId = await runTurn("Delegate a look around", 3);
  const systems = model.requests
    .slice(before)
    .map((request) => request.messages.filter((message) => message.role === "system").map((message) => textOf(message.content)).join("\n"));
  const subagentSystem = systems.find((system) => system.includes("SUBAGENT-TEMPLATE-MARK"));
  assert.ok(subagentSystem, "the subagent request carries the template");
  assert.doesNotMatch(subagentSystem!, /Your strengths:/u, "the default text is replaced");
  assert.doesNotMatch(systems[0]!, /SUBAGENT-TEMPLATE-MARK/u, "the main agent's prompt is unchanged");

  model.script.push({ kind: "deltas", parts: ["<analysis>a</analysis>\n<summary>Decided to look around.</summary>"] });
  const beforeCompact = model.requests.length;
  const compacted = await host.command("compact", sessionId, {});
  assert.equal(compacted.status, "accepted", JSON.stringify(compacted));
  await host.waitFor(() => model.requests.length > beforeCompact, 30_000, "the compaction request");
  const compactRequest = reminderText(model.requests[beforeCompact]!);
  assert.match(compactRequest, /COMPACTION-TEMPLATE-MARK: list only the decisions made so far\./u);
  assert.match(compactRequest, /CRITICAL: Respond with TEXT ONLY/u, "the no-tools rule is always sent");
  assert.doesNotMatch(compactRequest, /Primary Request and Intent/u);
  await host.waitFor(() => host.control(sessionId)?.phase !== "running", 30_000, "compaction to finish");
  // The subagent's runtime finishes its background plugin setup before the home is removed.
  await new Promise((done) => setTimeout(done, 1_500));
  await writeUserFile("prompt-templates.json", { version: 1, global: {}, profiles: {} });
});
