import assert from "node:assert/strict";
import test from "node:test";
import { sessionSummarySchema } from "@orvlet/shared/orvlet-protocol-v4";
import { MilestoneHub } from "../src/mcp-events/index.js";
import { projectMcpMilestones } from "../src/mcp-events/projectMilestones.js";

const signal = new AbortController().signal;
const local = { workspacePath: "/shared/path" };
const firstRemote = { ...local, workspaceIdentity: " ssh:first " };
const secondRemote = { ...local, workspaceIdentity: "ssh:second" };
const name = "task.run_settled";
const at = "2026-11-24T18:00:00.000Z";

function settle(hub: MilestoneHub, id: string, options: { workspace?: typeof firstRemote | typeof local; child?: boolean; at?: string } = {}) {
  return hub.publish(options.workspace ?? local, name, {
    id, occurredAt: options.at ?? at, taskId: "task-1", runId: id, child: options.child ?? false,
    projectId: "project-1", workflowRunId: "flow-run", workflowName: "deploy", outcome: "completed",
  });
}

test("polls in publication order, reports only the available suffix after overflow or restart, and bootstraps at the head", async () => {
  const hub = new MilestoneHub(3, () => Date.parse(at));
  settle(hub, "older");
  const head = await hub.poll({ name, cursor: null }, [], signal);
  assert.deepEqual(head.events, []);
  settle(hub, "a");
  settle(hub, "b", { at: "2026-11-24T17:00:00.000Z" });
  assert.equal(settle(hub, "a"), false);
  const page = await hub.poll({ name, cursor: head.cursor, maxEvents: 1 }, [], signal);
  assert.deepEqual(page.events.map((event) => event.data.id), ["a"]);
  assert.equal(page.hasMore, true);
  const next = await hub.poll({ name, cursor: page.cursor }, [], signal);
  assert.deepEqual(next.events.map((event) => event.data.id), ["b"]);
  const aged = await hub.poll({ name, cursor: head.cursor, maxAgeMs: 5000 }, [], signal);
  assert.equal(aged.truncated, true);
  assert.deepEqual(aged.events.map((event) => event.data.id), ["a"]);
  settle(hub, "c");
  settle(hub, "d");
  const overflow = await hub.poll({ name, cursor: head.cursor }, [], signal);
  assert.equal(overflow.truncated, true);
  assert.deepEqual(overflow.events.map((event) => event.data.id), ["b", "c", "d"]);
  const restarted = new MilestoneHub();
  settle(restarted, "after-restart");
  const oldEpoch = await restarted.poll({ name, cursor: overlapCursor(overflow.cursor) }, [], signal);
  assert.equal(oldEpoch.truncated, true);
  assert.deepEqual(oldEpoch.events.map((event) => event.data.id), ["after-restart"]);
  assert.notEqual(oldEpoch.cursor.split(".")[0], overflow.cursor.split(".")[0]);
});

function overlapCursor(cursor: string): string {
  return cursor.replace(/\.\d+$/u, ".0");
}

test("handoff drains replay then live, reports a slow reader gap, and cancels idle waits", async () => {
  const hub = new MilestoneHub(2);
  const { cursor } = await hub.poll({ name, cursor: null }, [], signal);
  settle(hub, "replay");
  const abort = new AbortController();
  const stream = hub.follow({ name, cursor }, [], abort.signal)[Symbol.asyncIterator]();
  assert.deepEqual((await stream.next()).value.events.map((event: { data: { id: string } }) => event.data.id), ["replay"]);
  settle(hub, "live");
  assert.deepEqual((await stream.next()).value.events.map((event: { data: { id: string } }) => event.data.id), ["live"]);
  for (const id of ["evicted", "kept-a", "kept-b"]) settle(hub, id);
  const gap = (await stream.next()).value;
  assert.ok(gap.truncated);
  assert.equal(gap.events.length, 2);
  const pending = stream.next();
  abort.abort();
  assert.equal((await pending).done, true);
});

test("filters intersect project, task, workflow, run and exact workspace identity with explicit child opt-in", async () => {
  const hub = new MilestoneHub();
  const { cursor } = await hub.poll({ name, cursor: null }, [], signal);
  settle(hub, "root", { workspace: firstRemote });
  settle(hub, "root", { workspace: secondRemote });
  settle(hub, "child", { workspace: firstRemote, child: true });
  settle(hub, "local");
  const filters = { projectIds: ["project-1"], taskIds: ["task-1"], workflows: ["deploy"], workflowRunIds: ["flow-run"], runIds: ["root", "child"] };
  for (const [field, values] of Object.entries(filters)) {
    assert.deepEqual((await hub.poll({ name, cursor, arguments: { ...filters, [field]: ["different"] } }, ["ssh:first"], signal)).events, [], values.join(", "));
  }
  const root = await hub.poll({ name, cursor, arguments: filters }, ["ssh:first"], signal);
  assert.equal(root.events.length, 1);
  const other = await hub.poll({ name, cursor, arguments: filters }, ["ssh:second"], signal);
  assert.notEqual(root.events[0]?.eventId, other.events[0]?.eventId);
  const optIn = await hub.poll({ name, cursor, arguments: { ...filters, includeChildren: true } }, ["ssh:first"], signal);
  assert.deepEqual(optIn.events.map((event) => event.data.id), ["root", "child"]);
  const wrong = await hub.poll({ name, cursor, arguments: { workspaceKey: "ssh:second" } }, ["ssh:first"], signal);
  assert.deepEqual(wrong.events, []);
  assert.deepEqual((await hub.poll({ name, cursor }, [local.workspacePath], signal)).events.map((event) => event.data.id), ["local"]);
});

test("accepted session projections use canonical turn, request and workflow transitions and omit private content", () => {
  const emitted: { name: string; payload: unknown }[] = [];
  const publish: Parameters<typeof projectMcpMilestones>[0] = (_, name, payload) => emitted.push({ name, payload });
  const summary = (extra: Record<string, unknown>) => sessionSummarySchema.parse({
    sessionId: "task", workspaceId: "project", parentSessionId: "parent", title: "private title",
    phase: "running", sessionEnded: false, hasBackgroundWork: false, lastActivityAt: Date.parse(at),
    createdAt: Date.parse(at), actionTurn: { turnId: "turn", sequence: 1, settled: false }, ...extra,
  });
  const workflow = (extra: Record<string, unknown>) => ({ runs: [{ runId: "wf-run", name: "deploy", status: "running", phases: [], agentsWorking: 0, ...extra }] });
  const before = summary({});
  const working = summary({ workflowActivity: workflow({}), pendingInteraction: { interactionId: "approval-1", kind: "permission", toolName: "hidden-tool" } });
  const paused = summary({
    phase: "completedSuccess", actionTurn: { turnId: "turn", sequence: 1, settled: true },
    workflowActivity: workflow({ status: "stopped", stopReason: "provider", resumable: true }),
  });
  projectMcpMilestones(publish, firstRemote, before, working);
  projectMcpMilestones(publish, firstRemote, working, paused);
  projectMcpMilestones(publish, firstRemote, paused, summary({ workflowActivity: workflow({ runId: "restart", resumedFrom: "wf-run" }) }));
  projectMcpMilestones(publish, firstRemote, working, summary({ workflowActivity: workflow({ status: "completed" }) }));
  projectMcpMilestones(publish, { ...local, remoteSessionId: "unbound" }, before, working);
  assert.deepEqual(emitted.map(({ name }) => name), [
    "task.needs_input", "workflow.run_started", "task.run_settled", "task.input_resolved",
    "workflow.run_paused", "workflow.run_resumed", "task.input_resolved", "workflow.run_ended",
  ]);
  assert.doesNotMatch(JSON.stringify(emitted), /private title|hidden-tool|\/shared\/path/);
  assert.match(JSON.stringify(emitted), /"child":true/);
});
