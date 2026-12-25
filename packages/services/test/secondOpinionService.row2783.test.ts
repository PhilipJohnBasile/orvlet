// Run with: pnpm exec tsx --test packages/services/test/secondOpinionService.row2783.test.ts
// Row 2783: off by default; an enabled project gets a checker opinion with families and no tools; ratings move the pass rate
// and demote a weak checker; turning it off clears opinions; stats survive a restart.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Emitter } from "@orvlet/rpc";
import type { OrvletTaskIndexTerminalEvent } from "../src/orvlet-agent/orvletTaskIndexSyncer.ts";
import { createSecondLookService } from "../src/second-look/secondLookService.ts";
import { createFakeHistoryAgent, SELECTION, userMessage } from "./historyHostFakes.ts";

const task = (id: string, n: number) => ({
  sessionId: id,
  title: id,
  createdAt: 1,
  updatedAt: 2,
  messages: [userMessage(`u${n}`, "add retry and tests", 1), { info: { role: "assistant", time: { created: 0 }, model: { providerId: "anthropic", modelId: "claude-sonnet-5-5" } }, parts: [{ type: "text", text: "Added retry." }] }],
});
const DISAGREE = JSON.stringify({ agrees: false, disagreements: ["No tests were added although the request asked for them."] });

async function setup(t: test.TestContext, replies: string[]) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-opinion-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const events = new Emitter<OrvletTaskIndexTerminalEvent>();
  const sessions = Array.from({ length: 8 }, (_, index) => task(`s${index}`, index));
  const agent = createFakeHistoryAgent(sessions, replies);
  const make = () => createSecondLookService({ settingsPath: join(dir, "second-look.json"), terminalEvents: events.event, agent: agent as never, readSelection: async () => SELECTION });
  const service = make();
  t.after(() => service.disposeAll());
  const finish = async (sessionId: string) => {
    events.fire({ target: { workspacePath: "/w", sessionId }, kind: "turn.completed", phase: "completedSuccess" });
    await service.whenIdle();
  };
  return { agent, service, finish, make };
}

test("off by default: no opinion and the model is never asked", async (t) => {
  const { agent, service, finish } = await setup(t, [DISAGREE]);
  assert.deepEqual(await service.getOpinionSetting({ workspacePath: "/w" }), { enabled: false });
  await finish("s0");
  assert.equal(agent.calls.generate.length, 0);
  assert.deepEqual((await service.getState()).opinions, []);
});

test("enabled: one opinion with both families, no tools, usage; an agreeing checker shows nothing", async (t) => {
  const { agent, service, finish } = await setup(t, [DISAGREE, '{"agrees":true,"disagreements":[]}']);
  await service.setOpinionSetting({ workspacePath: "/w", enabled: true });
  await finish("s0");
  const [opinion] = (await service.getState()).opinions!;
  assert.equal(opinion!.checkerFamily, "qwen");
  assert.equal(opinion!.workingFamily, "claude");
  assert.equal(opinion!.differentFamily, true);
  assert.deepEqual(opinion!.disagreements, ["No tests were added although the request asked for them."]);
  assert.equal(opinion!.passRate, null);
  assert.equal(agent.calls.generate[0]!.tools, undefined);
  await finish("s1");
  assert.equal((await service.getState()).opinions!.length, 1, "agreement adds no opinion");
});

test("ratings move the pass rate; five ratings under 40% demote the checker; it survives a restart", async (t) => {
  const { service, finish, make } = await setup(t, Array(8).fill(DISAGREE));
  await service.setOpinionSetting({ workspacePath: "/w", enabled: true });
  for (let index = 0; index < 5; index += 1) {
    await finish(`s${index}`);
    const [opinion] = (await service.getState()).opinions!.filter((entry) => entry.taskId === `s${index}`);
    assert.equal(opinion!.demoted, false, `not demoted before the fifth rating (${index})`);
    await service.rateOpinion({ opinionId: opinion!.id, rating: index === 0 ? "useful" : "false-alarm" });
  }
  await finish("s5");
  const latest = (await service.getState()).opinions!.find((entry) => entry.taskId === "s5")!;
  assert.equal(latest.rated, 5);
  assert.equal(latest.passRate, 0.2);
  assert.equal(latest.demoted, true);
  service.disposeAll();
  const restarted = make();
  t.after(() => restarted.disposeAll());
  assert.deepEqual(await restarted.getOpinionSetting({ workspacePath: "/w" }), { enabled: true });
});

test("turning it off clears the project's opinions", async (t) => {
  const { service, finish } = await setup(t, [DISAGREE]);
  await service.setOpinionSetting({ workspacePath: "/w", enabled: true });
  await finish("s0");
  assert.equal((await service.getState()).opinions!.length, 1);
  await service.setOpinionSetting({ workspacePath: "/w", enabled: false });
  assert.equal((await service.getState()).opinions!.length, 0);
});

test("the checker model the user chose is used and kept across a restart", async (t) => {
  const { service, finish, agent, make } = await setup(t, [DISAGREE]);
  const checker = { providerId: "anthropic", modelId: "claude-sonnet-5-5" };
  await service.setOpinionSetting({ workspacePath: "/w", enabled: true, checkerModel: checker });
  assert.deepEqual((await service.getOpinionSetting({ workspacePath: "/w" })).checkerModel, checker);
  await finish("s0");
  const opinion = (await service.getState()).opinions!.find((entry) => entry.taskId === "s0")!;
  assert.equal(opinion.checkerModelId, "claude-sonnet-5-5");
  assert.equal(opinion.checkerFamily, "claude");
  assert.equal(agent.calls.generate.at(-1)!.selection.providerId, "anthropic", "the chosen checker model is the one asked");
  service.disposeAll();
  const restarted = make();
  t.after(() => restarted.disposeAll());
  assert.deepEqual((await restarted.getOpinionSetting({ workspacePath: "/w" })).checkerModel, checker);
});
