// Run with: pnpm exec tsx --test packages/services/test/gitAutoCommitRealAgent.test.ts (needs the built CLI)
// specs/auto-commit.md, "Real agent turn": a real agent process (the built CLI over stdio) runs a
// turn against a scripted OpenAI-compatible model on 127.0.0.1, edits files with its own Write
// tool, and the Host's production wiring (TaskIndex syncer events -> bindAutoCommitToTaskIndex ->
// engine, with the production GitCommitMessageGenerator calling generateWorkspaceText on the same
// agent service) commits exactly that turn's changes with the message the model produced. No
// scripted message generator and no hand-fired events.
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { bindAutoCommitToTaskIndex, createAutoCommitEngine, createAutoCommitStore } from "../src/git/autoCommitService.js";
import { GitCommitMessageGenerator } from "../src/git/gitCommitMessageGenerator.js";
import { createOrvletAgentService } from "../src/orvlet-agent/orvletAgentService.js";
import { createOrvletTaskIndexSyncer } from "../src/orvlet-agent/orvletTaskIndexSyncer.js";
import { setDataBaseDir } from "../src/paths.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import { createAcpHome, type AcpHome } from "../../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { commitFiles, git, initRepo, log, useFixtureGitEnvironment } from "./fixtures/gitRepoFixture.js";
import { testCheckSandbox } from "./fixtures/checkSandbox.js";

const CLI = resolve(import.meta.dirname, "../../../apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
const skip = existsSync(CLI) ? false : "the CLI is not built";
const selection = { providerId: "fixture", modelId: "fixture-model", options: { reasoningLevel: "default" } } as never;

let acp: AcpHome;
let model: Server;
let repo: string;
let restoreGit: () => void;
let service: ReturnType<typeof createOrvletAgentService>;
let repoIndex: TaskIndexRepo;
let syncer: ReturnType<typeof createOrvletTaskIndexSyncer>;
/** Agent-turn steps the scripted model answers, in order. */
type AgentStep = { tool: { name: string; arguments: Record<string, unknown> } } | { text: string } | { hold: Promise<void> };
const agentScript: AgentStep[] = [];
/** Agent-turn requests seen by the model (to know when a hold was reached). */
let agentRequests = 0;
/** Prompts of the side requests (no tools): the commit message request among them. */
const sideRequests: string[] = [];
const commitMessageAnswer = "feat(math): add the sum helper";
/** Late-bound like node.ts: the engine exists after the agent service. */
let beforeTurnInput: NonNullable<Parameters<typeof createOrvletAgentService>[0]>["beforeTurnInput"];

before(async () => {
  if (skip) return;
  model = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
      let reply: string | undefined;
      let toolCall: { name: string; arguments: Record<string, unknown> } | undefined;
      if (offersTools) {
        agentRequests += 1;
        let step: AgentStep = agentScript.shift() ?? { text: "Done." };
        // A hold keeps this model request open (the turn keeps running) until it is released.
        while ("hold" in step) {
          await step.hold;
          step = agentScript.shift() ?? { text: "Done." };
        }
        if ("tool" in step) toolCall = step.tool;
        else reply = step.text;
      } else {
        const prompt = JSON.stringify(body.messages);
        sideRequests.push(prompt);
        reply = /Conventional Commit/iu.test(prompt) ? commitMessageAnswer : "Fixture title";
      }
      const base = { id: "fixture", created: 1, model: "fixture-model" };
      if (!body.stream) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: reply ?? "" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      const send = (delta: Record<string, unknown>, finish: string | null = null) =>
        response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      if (toolCall) {
        send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: "function", function: { name: toolCall.name, arguments: JSON.stringify(toolCall.arguments) } }] });
        send({}, "tool_calls");
      } else {
        send({ role: "assistant", content: reply ?? "" });
        send({}, "stop");
      }
      response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
      response.end("data: [DONE]\n\n");
    })().catch((error) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(error));
    });
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  acp = await createAcpHome((model.address() as { port: number }).port);
  acp.home = await realpath(acp.home);
  // The registry-owned selection needs a reasoning level the model offers.
  const providerConfigPath = join(acp.home, ".orvlet", "v2", "provider_config.json");
  const providerConfig = JSON.parse(await readFile(providerConfigPath, "utf8"));
  providerConfig.config.modelConfigRules.providerModelRules = [
    { providerId: "fixture", modelId: "fixture-model", config: { optionSpecs: { reasoningLevel: { values: ["default"] } } } },
  ];
  await writeFile(providerConfigPath, JSON.stringify(providerConfig));
  setDataBaseDir(acp.home);
  restoreGit = useFixtureGitEnvironment();
  repo = await initRepo(join(acp.home, "repo"));
  await commitFiles(repo, "initial", { "src/math.ts": "export const one = 1;\n", "notes.md": "notes\n" });
  service = createOrvletAgentService({
    // Production wiring (node.ts): the Host records the start tree before submitting a turn input.
    beforeTurnInput: (submission) => beforeTurnInput?.(submission),
    modelSelectionReadinessSource: {
      getView: async () => ({ revision: "1", providers: [{ providerId: "fixture", models: [{ modelId: "fixture-model" }] }] }) as never,
    },
    commandResolver: () => ({
      command: process.execPath,
      args: [CLI, "app-server", "--stdio"],
      cwd: repo,
      env: { ...acp.env, ORVLET_LOCAL_RUNTIME_DETECTION: "off", ORVLET_MANAGED_REQUIREMENTS_FILE: join(acp.home, "absent.json") },
    }),
  });
  repoIndex = new TaskIndexRepo(join(acp.home, "tasks-index.sqlite"));
  syncer = createOrvletTaskIndexSyncer({ agentService: service, taskIndexRepo: repoIndex });
});

after(async () => {
  if (skip) return;
  syncer.disposeAll();
  await service.disposeAllAndWait();
  repoIndex.close();
  restoreGit();
  setDataBaseDir(null);
  model.closeAllConnections();
  model.close();
  await acp.cleanup();
});

async function waitFor<T>(read: () => T | undefined | Promise<T | undefined>, what: string, timeoutMs = 90_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((done) => setTimeout(done, 100));
  }
}

function command(type: string, sessionId: string | null, payload: Record<string, unknown>) {
  return service.sendConversationCommandV4({
    workspacePath: repo,
    envelope: { commandId: randomUUID(), clientId: "auto-commit-test", sessionId, type, payload, issuedAt: Date.now() },
  } as never);
}

const sum = "export const sum = (a: number, b: number) => a + b;\n";
let engine: ReturnType<typeof createAutoCommitEngine>;
const outcomes: Array<Awaited<ReturnType<ReturnType<typeof createAutoCommitEngine>["turnEnded"]>>> = [];
let sessionId = "";

test("v4 createSession with a first input: the agent's edits, including those after a steering sendText, are committed with the model's message", { skip, timeout: 240_000 }, async () => {
  const store = createAutoCommitStore(join(acp.home, "data", "auto-commit.json"));
  await store.setSettings({ workspacePath: repo }, { enabled: true });
  // Production wiring: the same generator construction as the Host (node.ts), on this agent service.
  const generator = new GitCommitMessageGenerator({
    currentModelProvider: { readCurrentModel: async () => selection },
    textGenerator: {
      generateText: (params) =>
        service.generateWorkspaceText({
          workspacePath: params.workspacePath,
          ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
          selection: params.selection,
          prompt: params.prompt,
          querySource: params.querySource,
          maxOutputTokens: params.maxOutputTokens,
          requestTimeoutMs: params.requestTimeoutMs,
        } as never),
    },
  });
  engine = createAutoCommitEngine({ store, model: generator, sandbox: testCheckSandbox() });
  // As node.ts wires it.
  beforeTurnInput = (submission) =>
    engine.submitTurnInput(submission, {
      ...(submission.requestedDelivery ? { requestedDelivery: submission.requestedDelivery } : {}),
      ...(submission.questionAnswer ? { questionAnswer: true } : {}),
    });
  bindAutoCommitToTaskIndex(syncer, {
    turnStarted: (target) => engine.turnStarted(target),
    turnEnded: async (target, succeeded) => {
      const outcome = await engine.turnEnded(target, succeeded);
      outcomes.push(outcome);
      return outcome;
    },
  });
  const workspace = { workspacePath: repo };
  syncer.ensureWorkspaceSubscription(workspace);
  // The user allows Write in this project (Settings -> project permission rules), so the turn runs
  // unattended; approvals are never escalated by the test itself.
  const current = await service.getProjectPermissionRules(workspace);
  await service.updateProjectPermissionRules({
    ...workspace,
    rules: { ...current.rules, allow: [...current.rules.allow, { toolName: "Write" }] },
    expectedDigest: current.digest,
  });

  // The user's own uncommitted edit before the turn must stay out of the commit.
  await writeFile(join(repo, "notes.md"), "user notes\n");

  let release!: () => void;
  const hold = new Promise<void>((done) => (release = done));
  agentScript.push(
    { tool: { name: "Write", arguments: { file_path: join(repo, "src/sum.ts"), content: sum } } },
    { hold },
    { tool: { name: "Write", arguments: { file_path: join(repo, "src/extra.ts"), content: "export const extra = 1;\n" } } },
    { text: "Added the sum helper." },
  );
  const ack = (await command("createSession", null, {
    workspaceId: repo,
    firstInput: { text: "Add a sum helper to src/sum.ts.", modelSelection: selection },
    config: { modelSelection: selection, thought: "default", mode: "build" },
  })) as { status: string; result?: { sessionId?: string } };
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  sessionId = ack.result!.sessionId!;
  syncer.ensureSessionSubscription({ ...workspace, sessionId });

  // The turn has written sum.ts and is now waiting on the model: the user steers it.
  await waitFor(() => (agentRequests >= 2 ? true : undefined), "the held model request");
  const steer = (await command("sendText", sessionId, { text: "Also add src/extra.ts.", requestedDelivery: "guide", modelSelection: selection })) as { status: string };
  assert.equal(steer.status, "accepted", JSON.stringify(steer));
  release();

  const outcome = await waitFor(() => outcomes[0], "the automatic commit outcome");
  assert.equal(outcome?.status, "committed", JSON.stringify(outcome));
  assert.deepEqual(outcome?.files?.sort(), ["src/extra.ts", "src/sum.ts"], "steering did not reset the turn's record");
  assert.deepEqual(await log(repo), ["feat(math): add the sum helper", "initial"]);
  assert.equal(await readFile(join(repo, "src/sum.ts"), "utf8"), sum);
  // The commit message came from a real model request carrying the changed file list.
  assert.ok(sideRequests.some((prompt) => /Conventional Commit/iu.test(prompt) && prompt.includes("src/sum.ts")));
  // The user's edit is still uncommitted and nothing else changed.
  assert.equal(await git(repo, "status", "--porcelain"), "M notes.md");
  assert.equal(await readFile(join(repo, "notes.md"), "utf8"), "user notes\n");
});

test("v4 sendText on the idle task: its edit is committed alone; a text-only turn commits nothing", { skip, timeout: 240_000 }, async () => {
  const workspace = { workspacePath: repo };
  await waitFor(async () => {
    const snapshot = (await service.readSession({ ...workspace, sessionId } as never)) as { session: { status: string } };
    return snapshot.session.status === "idle" ? true : undefined;
  }, "the first turn to finish");
  agentScript.push(
    { tool: { name: "Write", arguments: { file_path: join(repo, "src/more.ts"), content: "export const more = 2;\n" } } },
    { text: "Done." },
  );
  const ack = (await command("sendText", sessionId, { text: "Add src/more.ts.", modelSelection: selection })) as { status: string };
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const outcome = await waitFor(() => outcomes[1], "the second outcome");
  assert.equal(outcome?.status, "committed", JSON.stringify(outcome));
  assert.deepEqual(outcome?.files, ["src/more.ts"]);
  assert.equal((await log(repo)).length, 3);

  const countBefore = (await log(repo)).length;
  agentScript.push({ text: "Nothing to change." });
  await waitFor(async () => {
    const snapshot = (await service.readSession({ ...workspace, sessionId } as never)) as { session: { status: string } };
    return snapshot.session.status === "idle" ? true : undefined;
  }, "the second turn to finish");
  await command("sendText", sessionId, { text: "Is anything to do?", modelSelection: selection });
  await waitFor(async () => {
    const snapshot = (await service.readSession({ ...workspace, sessionId } as never)) as { session: { status: string } };
    return snapshot.session.status === "idle" && agentScript.length === 0 ? true : undefined;
  }, "the third turn to finish");
  await new Promise((done) => setTimeout(done, 1500));
  assert.equal((await log(repo)).length, countBefore);
});

test("a start record slower than 5 seconds: the input is sent and the handle is told it was sent first", { skip, timeout: 240_000 }, async () => {
  const workspace = { workspacePath: repo };
  const settled: Array<Record<string, unknown>> = [];
  const startedAt = Date.now();
  let sentAt = 0;
  beforeTurnInput = () => ({
    recorded: new Promise<void>((done) => setTimeout(done, 6_000)),
    settle: (outcome) => {
      sentAt = Date.now();
      settled.push(outcome as Record<string, unknown>);
    },
  });
  agentScript.push({ text: "Nothing to change." });
  const ack = (await command("sendText", sessionId, { text: "Anything else?", modelSelection: selection })) as { status: string };
  assert.equal(ack.status, "accepted");
  assert.equal(settled.length, 1);
  assert.equal(settled[0]?.sentBeforeRecorded, true);
  assert.ok(sentAt - startedAt < 6_000, "the input did not wait for the slow record");
  await waitFor(async () => {
    const snapshot = (await service.readSession({ ...workspace, sessionId } as never)) as { session: { status: string } };
    return snapshot.session.status === "idle" && agentScript.length === 0 ? true : undefined;
  }, "the turn to finish");
});
