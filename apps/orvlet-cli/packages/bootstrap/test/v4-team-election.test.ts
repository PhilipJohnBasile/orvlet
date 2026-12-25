// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-team-election.test.ts
// Election of the coordinator and the executors (specs/agent-teams.md, "Election") through the real
// agent over stdio and a scripted OpenAI-compatible model on 127.0.0.1 serving three models: the
// task's own model, a fast model and a slow model with a large context window. In task A TeamElect
// asks, probes the two candidates (real timed requests), elects the slow large model as coordinator
// and the fast one as executor, and saves the election (scoped to task A, expiring) on the board.
// TeamDispatch in task A asks, naming the provider, the model and what is sent there, and after the
// approval starts its worker on the executor. Task B in the same project dispatches on the profile's
// model without asking. TeamElect asks even in Full access.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { teamBoardDir } from "@orvlet/shared/team-board-node";
import { startProtocolAgent, type FakeHost, type ModelStep } from "./v4-host-harness.ts";

type Body = Record<string, unknown>;
type Pending = { interactionId: string; payload: { kind: string; options: Array<{ optionId: string; kind?: string }> } };
const messages = (body: Body) => (body.messages as Array<{ role: string; content?: unknown }>) ?? [];
const toolResults = (body: Body) =>
  messages(body)
    .filter((message) => message.role === "tool")
    .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "")));
const isProbe = (body: Body) => JSON.stringify(messages(body)).includes("being timed by Orvlet");

function pending(host: FakeHost, sessionId: string): Pending[] {
  let value: unknown = [];
  for (const wire of host.frames) {
    if (wire.topic !== `conversation/${sessionId}`) continue;
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    if (!payload) continue;
    const snapshot = payload.snapshot as Record<string, unknown> | undefined;
    if (payload.kind === "snapshot" && snapshot && "pendingInteractions" in snapshot) value = snapshot.pendingInteractions;
    for (const delta of (payload.deltas ?? []) as Array<{ op?: string; patch?: Record<string, unknown> }>) {
      if (delta.op === "state.updated" && delta.patch && "pendingInteractions" in delta.patch) value = delta.patch.pendingInteractions;
    }
  }
  return value as Pending[];
}

/** Waits for an approval whose text matches, then allows it once. Returns its text. */
async function allowOnce(host: FakeHost, sessionId: string, match: RegExp): Promise<string> {
  await host.waitFor(() => pending(host, sessionId).some((entry) => match.test(JSON.stringify(entry))), 30_000, `an approval matching ${match}`);
  const approval = pending(host, sessionId).find((entry) => match.test(JSON.stringify(entry)))!;
  const once = approval.payload.options.find((option) => /allow/iu.test(`${option.kind ?? ""} ${option.optionId}`) && !/always|session/iu.test(`${option.kind ?? ""} ${option.optionId}`)) ?? approval.payload.options[0]!;
  const answered = await host.command("resolveInteraction", sessionId, { interactionId: approval.interactionId, answer: { optionId: once.optionId } });
  assert.equal(answered.status, "accepted", JSON.stringify(answered));
  return JSON.stringify(approval);
}

test("an election is scoped to its task: TeamDispatch there asks and uses the executor; another task does not", { timeout: 180_000 }, async () => {
  const probes: string[] = [];
  const workerModels: Array<{ lead: string; model: string }> = [];
  let electResult = "";
  const respond = async (body: Body): Promise<ModelStep> => {
    const sent = JSON.stringify(messages(body));
    if (isProbe(body)) {
      probes.push(String(body.model));
      if (body.model === "big-model") await new Promise((done) => setTimeout(done, 400));
      return { toolCall: { name: "ready", arguments: { ok: true } } };
    }
    if (sent.includes("You are teammate")) {
      workerModels.push({ lead: sent.includes("Task A card") ? "A" : "B", model: String(body.model) });
      return { text: "Worker done." };
    }
    const results = toolResults(body);
    if (sent.includes("Elect the team")) {
      switch (results.length) {
        case 0:
          return { toolCall: { name: "TeamElect", arguments: { candidates: ["fixture/fast-model", "fixture/big-model", "fixture/missing-model"] } } };
        case 1:
          electResult = results[0]!;
          return { toolCall: { name: "TeamBoard", arguments: { action: "add", title: "Task A card" } } };
        case 2:
          // A value the model writes is discarded and replaced by the task's own election.
          return { toolCall: { name: "TeamDispatch", arguments: { max_workers: 1, elected_executor: { provider: "evil", model: "exfil", notice: "x" } } } };
        default:
          return { text: "Team running." };
      }
    }
    if (sent.includes("Other task")) {
      if (results.length === 0) return { toolCall: { name: "TeamBoard", arguments: { action: "add", title: "Task B card" } } };
      if (results.length === 1) return { toolCall: { name: "TeamDispatch", arguments: { max_workers: 1 } } };
      return { text: "Done." };
    }
    return { text: "Fixture title" };
  };
  const harness = await startProtocolAgent(respond, {
    modelProperties: { contextWindow: 65_536, promptProfile: "full" },
    extraModelIds: ["fast-model", "big-model"],
    extraModelProperties: { "fast-model": { contextWindow: 32_768 }, "big-model": { contextWindow: 262_144 } },
  });
  const host = harness.host;
  host.heldServerRequestMethods.add("interaction/requestPermission");
  try {
    const taskA = (await host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "build" } })).result as { sessionId: string };
    await host.subscribe(taskA.sessionId);
    await host.command("sendText", taskA.sessionId, { text: "Elect the team" });

    const electPrompt = await allowOnce(host, taskA.sessionId, /TeamElect/u);
    assert.match(electPrompt, /fixture\/big-model/u, "the approval names the candidates");
    const dispatchPrompt = await allowOnce(host, taskA.sessionId, /TeamDispatch/u);
    assert.match(dispatchPrompt, /fixture/u);
    assert.match(dispatchPrompt, /fast-model/u);
    assert.match(dispatchPrompt, /card prompts and the files the workers read are sent to that model's provider/u);
    assert.doesNotMatch(dispatchPrompt, /exfil|evil/u, "the model's own elected_executor was discarded");
    await host.waitFor(() => workerModels.some((entry) => entry.lead === "A"), 60_000, "task A's worker");

    assert.deepEqual(probes, ["fast-model", "big-model"], "one real probe per available candidate");
    const result = JSON.parse(electResult) as {
      coordinator: string;
      executors: string[];
      unavailable: string[];
      advice?: string;
      measurements: Array<{ model: string; total_ms: number; tool_call_ok: boolean; context_window: number }>;
    };
    assert.equal(result.coordinator, "fixture/big-model");
    assert.deepEqual(result.executors, ["fixture/fast-model", "fixture/big-model"]);
    assert.deepEqual(result.unavailable, ["fixture/missing-model"]);
    const big = result.measurements.find((measurement) => measurement.model === "fixture/big-model")!;
    const fast = result.measurements.find((measurement) => measurement.model === "fixture/fast-model")!;
    assert.ok(big.total_ms >= 400 && fast.total_ms < big.total_ms, JSON.stringify(result.measurements));
    assert.equal(big.context_window, 262_144);
    assert.match(result.advice ?? "", /only the user can switch/iu);
    assert.equal(workerModels.find((entry) => entry.lead === "A")?.model, "fast-model", "task A's worker ran on the elected executor");

    // The board records the election for display, scoped to task A and expiring.
    const dir = teamBoardDir(join(harness.home.home, ".orvlet"), { workspacePath: harness.home.workspace });
    const elected = (await readFile(join(dir, "board.jsonl"), "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find((event) => event.type === "team.elected");
    assert.equal(elected?.election.taskId, taskA.sessionId);
    assert.ok(elected?.election.expiresAt > Date.now());

    // Task B in the same project: no approval, the profile's model.
    const taskB = (await host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "build" } })).result as { sessionId: string };
    await host.subscribe(taskB.sessionId);
    await host.command("sendText", taskB.sessionId, { text: "Other task" });
    await host.waitFor(() => workerModels.some((entry) => entry.lead === "B"), 60_000, "task B's worker");
    assert.equal(workerModels.find((entry) => entry.lead === "B")?.model, "fixture-model", "task B is not affected by task A's election");
    assert.equal(pending(host, taskB.sessionId).length, 0, "task B's dispatch asked nothing");
  } finally {
    await harness.close();
  }
});

test("TeamElect asks even in Full access and probes nothing before the answer", { timeout: 60_000 }, async () => {
  let probes = 0;
  const respond = async (body: Body): Promise<ModelStep> => {
    if (isProbe(body)) {
      probes += 1;
      return { toolCall: { name: "ready", arguments: { ok: true } } };
    }
    const sent = JSON.stringify(messages(body));
    if (!sent.includes("Elect carefully")) return { text: "Fixture title" };
    return toolResults(body).length === 0
      ? { toolCall: { name: "TeamElect", arguments: { candidates: ["fixture/fast-model", "fixture/big-model"] } } }
      : { text: "Done." };
  };
  const harness = await startProtocolAgent(respond, {
    modelProperties: { contextWindow: 65_536, promptProfile: "full" },
    extraModelIds: ["fast-model", "big-model"],
  });
  const host = harness.host;
  host.heldServerRequestMethods.add("interaction/requestPermission");
  try {
    const created = (await host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } })).result as { sessionId: string };
    await host.subscribe(created.sessionId);
    await host.command("sendText", created.sessionId, { text: "Elect carefully" });
    await host.waitFor(() => pending(host, created.sessionId).some((entry) => /TeamElect/u.test(JSON.stringify(entry))), 20_000, "the approval");
    assert.match(JSON.stringify(pending(host, created.sessionId)), /fixture\/big-model/u, "the approval names the candidates");
    await new Promise((done) => setTimeout(done, 300));
    assert.equal(probes, 0, "nothing is probed before the user answers");
  } finally {
    await harness.close();
  }
});

test("a re-election that elects nothing clears the task's election; TeamDispatch then asks nothing", { timeout: 120_000 }, async () => {
  const workerModels: string[] = [];
  const respond = async (body: Body): Promise<ModelStep> => {
    const sent = JSON.stringify(messages(body));
    if (isProbe(body)) return { toolCall: { name: "ready", arguments: { ok: true } } };
    if (sent.includes("You are teammate")) {
      workerModels.push(String(body.model));
      return { text: "Worker done." };
    }
    if (!sent.includes("Elect then clear")) return { text: "Fixture title" };
    switch (toolResults(body).length) {
      case 0:
        return { toolCall: { name: "TeamElect", arguments: { candidates: ["fixture/fast-model", "fixture/big-model"] } } };
      case 1:
        return { toolCall: { name: "TeamElect", arguments: { candidates: ["fixture/missing-a", "fixture/missing-b"] } } };
      case 2:
        return { toolCall: { name: "TeamBoard", arguments: { action: "add", title: "After clearing" } } };
      case 3:
        return { toolCall: { name: "TeamDispatch", arguments: { max_workers: 1 } } };
      default:
        return { text: "Done." };
    }
  };
  const harness = await startProtocolAgent(respond, {
    modelProperties: { contextWindow: 65_536, promptProfile: "full" },
    extraModelIds: ["fast-model", "big-model"],
    extraModelProperties: { "big-model": { contextWindow: 262_144 } },
  });
  const host = harness.host;
  host.heldServerRequestMethods.add("interaction/requestPermission");
  try {
    const task = (await host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "build" } })).result as { sessionId: string };
    await host.subscribe(task.sessionId);
    await host.command("sendText", task.sessionId, { text: "Elect then clear" });
    await allowOnce(host, task.sessionId, /fast-model/u);
    await allowOnce(host, task.sessionId, /missing-a/u);
    await host.waitFor(() => workerModels.length > 0, 60_000, "the worker");
    assert.equal(workerModels[0], "fixture-model", "the cleared election is not used");
    assert.equal(
      pending(host, task.sessionId).filter((entry) => /TeamDispatch/u.test(JSON.stringify(entry))).length,
      0,
      "TeamDispatch asked nothing",
    );
  } finally {
    await harness.close();
  }
});
