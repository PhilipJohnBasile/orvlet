// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/planStepCommitRealAgent.row2026.test.ts (needs the built CLI)
// specs/auto-commit.md, "Plan steps": a real agent (built CLI over stdio, scripted model) writes a todo
// list with its own TodoWrite tool and edits files with Write. NO task view or task adapter
// subscriber is attached: the Host's plan-step binding alone observes the turn and commits the step once.
// (Based on gitAutoCommitRealAgent.test.ts.)
//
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
import { createAutoCommitStore } from "../src/git/autoCommitService.js";
import { bindPlanStepsToTaskIndex } from "../src/git/planStepBinding.js";
import { createPlanStepCommitEngine } from "../src/git/planStepCommitService.js";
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

test("a real agent's TodoWrite steps are committed once each with no task view attached", { skip, timeout: 240_000 }, async () => {
  const store = createAutoCommitStore(join(acp.home, "data", "auto-commit.json"));
  await store.setSettings({ workspacePath: repo }, { enabled: false, commitPlanSteps: true });
  const planEngine = createPlanStepCommitEngine({ store, sandbox: testCheckSandbox() });
  // The model's Write must not land before the Host has taken the step's baseline, however
  // long git takes on a loaded machine: observe the window opening, then wait for the engine
  // to go idle (its baseline capture finished) instead of sleeping a fixed latency.
  let stepOpened!: () => void;
  const stepOpenedPromise = new Promise<void>((done) => (stepOpened = done));
  const planUpdated = planEngine.planUpdated.bind(planEngine);
  planEngine.planUpdated = (target, steps) => {
    planUpdated(target, steps);
    if (steps.some((step) => step.status === "in_progress")) stepOpened();
  };
  // The binding subscribes right after `enabled` resolves; the model's first answer (the
  // TodoWrite) is held until then, so the subscription cannot miss it on a loaded machine.
  let observationStarted!: () => void;
  const observationStartedPromise = new Promise<void>((done) => (observationStarted = done));
  bindPlanStepsToTaskIndex(syncer, service, planEngine, {
    enabled: async (workspace) => {
      const on = (await store.get(workspace)).settings.commitPlanSteps === true;
      observationStarted();
      return on;
    },
  });
  const workspace = { workspacePath: repo };
  syncer.ensureWorkspaceSubscription(workspace);
  const current = await service.getProjectPermissionRules(workspace);
  await service.updateProjectPermissionRules({
    ...workspace,
    rules: { ...current.rules, allow: [...current.rules.allow, { toolName: "Write" }] },
    expectedDigest: current.digest,
  });
  const todo = (status: string) => ({ todos: [{ content: "Add the sum helper", status, priority: "high" }] });
  // Model latency: a real model takes far longer than the Host needs to record the step's start.
  let releaseStart!: () => void;
  const startLatency = new Promise<void>((done) => (releaseStart = done));
  let release!: () => void;
  const latency = new Promise<void>((done) => (release = done));
  agentScript.push(
    { hold: startLatency },
    { tool: { name: "TodoWrite", arguments: todo("in_progress") } },
    { hold: latency },
    { tool: { name: "Write", arguments: { file_path: join(repo, "src/sum.ts"), content: "export const sum = (a: number, b: number) => a + b;\n" } } },
    { tool: { name: "TodoWrite", arguments: todo("completed") } },
    { text: "Done." },
  );
  await writeFile(join(repo, "notes.md"), "user notes\n");
  const ack = (await command("createSession", null, {
    workspaceId: repo,
    firstInput: { text: "Add a sum helper.", modelSelection: selection },
    config: { modelSelection: selection, thought: "default", mode: "build" },
  })) as { status: string; result?: { sessionId?: string } };
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const sessionId = ack.result!.sessionId!;
  syncer.ensureSessionSubscription({ ...workspace, sessionId });
  // The model is slow to answer its first request, as a real one is; the Host sees the turn
  // start and finishes subscribing meanwhile.
  await waitFor(() => (agentRequests >= 1 ? true : undefined), "the first model request");
  await observationStartedPromise;
  releaseStart();
  // The model is asked again right after the first TodoWrite result; it answers only once the
  // Host has opened the step window and finished capturing its baseline.
  await waitFor(() => (agentRequests >= 2 ? true : undefined), "the second model request");
  await stepOpenedPromise;
  await planEngine.idle(workspace);
  release();
  const outcome = await waitFor(async () => (await store.get(workspace)).recent[0], "the plan-step outcome");
  assert.equal(outcome.status, "committed", JSON.stringify(outcome));
  assert.deepEqual(outcome.files, ["src/sum.ts"]);
  assert.equal(outcome.step, "Add the sum helper");
  await new Promise((done) => setTimeout(done, 1500));
  assert.equal((await store.get(workspace)).recent.length, 1, "exactly one outcome");
  assert.deepEqual(await log(repo), ["Add the sum helper", "initial"]);
  assert.equal(await git(repo, "status", "--porcelain"), "M notes.md", "the user's edit stays uncommitted");
});
