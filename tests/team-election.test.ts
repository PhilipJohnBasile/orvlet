// Run with: pnpm exec tsx --test tests/team-election.test.ts
// specs/agent-teams.md, "Election": the pure election from measurements, the `team.elected` board
// event (valid, invalid, latest wins) and the text the Agent Manager shows.
import assert from "node:assert/strict";
import test from "node:test";
import { foldTeamBoardLog, teamBoardSnapshot } from "../packages/shared/src/team-board.ts";
import {
  describeTeamElection,
  electTeamRoles,
  isTeamElectionActive,
  parseTeamModelRef,
  teamModelStrength,
  type TeamProbeMeasurement,
} from "../packages/shared/src/team-election.ts";
import { teamElectionText } from "../packages/ui/src/agent-manager/teamBoardModel.ts";
import {
  activeTaskElection,
  approvedExecutorStillActive,
  forgetTaskElection,
  rememberTaskElection,
} from "../apps/orvlet-cli/packages/core/src/tool/handlers/team-election-state.ts";

const m = (modelId: string, extra: Partial<TeamProbeMeasurement> = {}): TeamProbeMeasurement => ({
  model: { providerId: "p", modelId },
  toolCallOk: true,
  reasoning: false,
  totalMs: 1_000,
  ...extra,
});

test("executors are the fastest tool-capable candidates; the coordinator is the strongest", () => {
  const election = electTeamRoles([
    m("small", { totalMs: 300, contextWindow: 32_768 }),
    m("thinker", { totalMs: 2_400, reasoning: true, contextWindow: 131_072 }),
    m("mid", { totalMs: 900, contextWindow: 65_536 }),
    m("no-tools", { totalMs: 100, toolCallOk: false }),
    m("broken", { totalMs: undefined, error: "the request failed: 500" }),
  ]);
  assert.deepEqual(election.executors.map((model) => model.modelId), ["small", "mid", "thinker"]);
  assert.equal(election.coordinator?.modelId, "thinker");
  assert.equal(teamModelStrength(m("thinker", { reasoning: true, contextWindow: 131_072 })), 2 + 1 + 2);
  assert.equal(teamModelStrength(m("x", { contextWindow: 16_384 })), 1, "context below the base adds nothing");
});

test("ties go to the faster model; without tool-capable candidates the fastest executes; none eligible elects nothing", () => {
  assert.equal(electTeamRoles([m("a", { totalMs: 900 }), m("b", { totalMs: 400 })]).coordinator?.modelId, "b");
  const noTools = electTeamRoles([m("a", { toolCallOk: false, totalMs: 800 }), m("b", { toolCallOk: false, totalMs: 200 })]);
  assert.deepEqual(noTools.executors.map((model) => model.modelId), ["b"]);
  const none = electTeamRoles([m("a", { error: "no answer within 60 seconds", totalMs: undefined })]);
  assert.equal(none.coordinator, undefined);
  assert.deepEqual(none.executors, []);
  assert.match(describeTeamElection(none), /No candidate answered/u);
  const single = electTeamRoles([m("only")]);
  assert.equal(single.coordinator?.modelId, "only");
  assert.deepEqual(single.executors.map((model) => model.modelId), ["only"]);
});

test("an election applies only to its own task and until it expires", () => {
  const election = { taskId: "task-a", expiresAt: 1_000 };
  assert.equal(isTeamElectionActive(election, "task-a", 999), true);
  assert.equal(isTeamElectionActive(election, "task-b", 999), false);
  assert.equal(isTeamElectionActive(election, "task-a", 1_000), false);
});

test("model refs keep slashes in model ids", () => {
  assert.deepEqual(parseTeamModelRef("ollama/qwen3-coder:30b"), { providerId: "ollama", modelId: "qwen3-coder:30b" });
  assert.deepEqual(parseTeamModelRef(" hf/org/model-7b "), { providerId: "hf", modelId: "org/model-7b" });
  assert.equal(parseTeamModelRef("no-slash"), undefined);
  assert.equal(parseTeamModelRef("trailing/"), undefined);
});

test("the board keeps the latest valid election; an invalid one is skipped", () => {
  const first = electTeamRoles([m("small", { totalMs: 300 }), m("big", { totalMs: 900, contextWindow: 262_144 })]);
  const second = electTeamRoles([m("mid", { totalMs: 500 })]);
  const line = (id: string, at: number, election: object) =>
    JSON.stringify({ v: 1, id, at, actor: { name: "lead", sessionId: "s1" }, type: "team.elected", election: { taskId: "s1", expiresAt: 5_000_000_000_000, ...election } });
  const state = foldTeamBoardLog(
    [line("e1", 10, first), line("e2", 20, { coordinator: { providerId: "p" }, executors: [] }), line("e3", 30, second)].join("\n"),
  );
  assert.deepEqual(state.outcomes.get("e2"), { applied: false, reason: "invalid" });
  const snapshot = teamBoardSnapshot(state);
  assert.equal(snapshot.election?.coordinator?.modelId, "mid");
  assert.equal(snapshot.election?.at, 30);
  assert.equal(snapshot.election?.by, "lead");
  const text = teamElectionText(snapshot);
  assert.match(text ?? "", /^Coordinator: p\/mid \(0\.5 s\) · Executors: p\/mid \(0\.5 s\) · for one task, until /u);
  // Without a task and an expiry the event is not a valid election.
  assert.deepEqual(
    foldTeamBoardLog(JSON.stringify({ v: 1, id: "x", at: 1, actor: { name: "lead" }, type: "team.elected", election: first })).outcomes.get("x"),
    { applied: false, reason: "invalid" },
  );
  assert.equal(teamElectionText(teamBoardSnapshot(foldTeamBoardLog(line("e1", 10, first)))) !== null, true);
  assert.equal(teamElectionText(teamBoardSnapshot(foldTeamBoardLog(""))), null);
});

test("TeamDispatch's re-check: the approved executor must still be the task's active election", () => {
  const key = {};
  const roles = electTeamRoles([m("fast", { totalMs: 100 }), m("big", { totalMs: 900, contextWindow: 262_144 })]);
  rememberTaskElection(key, { ...roles, taskId: "task-a", expiresAt: 10_000 });
  const approved = { provider: "p", model: "fast" };
  assert.equal(approvedExecutorStillActive(approved, key, "task-a", 9_999), true);
  assert.equal(approvedExecutorStillActive(approved, key, "task-a", 10_000), false, "the approval waited past the expiry");
  assert.equal(approvedExecutorStillActive({ provider: "p", model: "big" }, key, "task-a", 1), false, "a rewritten executor");
  assert.equal(approvedExecutorStillActive(approved, key, "task-b", 1), false, "another task");
  assert.equal(approvedExecutorStillActive(approved, {}, "task-a", 1), false, "another runtime");
  forgetTaskElection(key);
  assert.equal(activeTaskElection(key, "task-a", 1), undefined, "a failed re-election clears it");
});
