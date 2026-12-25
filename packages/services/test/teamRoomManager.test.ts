// Run with: pnpm exec tsx --test packages/services/test/teamRoomManager.test.ts
// specs/bot-rooms.md "Manager bot": the manager proposes plans; only the owner's Approve applies them,
// in order and as the owner, stopping at the first refusal; a plan is answered once; setup is idempotent;
// every delivery to the manager carries the workspace directory.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Emitter } from "@orvlet/rpc";
import { commitTeamBoardEvents, teamBoardDir } from "@orvlet/shared/team-board-node";
import { getOrvletDataRootDir, setDataBaseDir } from "../src/paths.js";
import type { OrvletTaskTerminalOutcome } from "../src/session/orvletTaskService.js";
import { createTeamRoomsService, type TeamRoomsTaskPort } from "../src/team/teamRoomsService.js";
import { parseManagerPlan } from "../src/team/teamRoomManagerPlan.js";

function fakes() {
  const sent: Array<{ taskId: string; content: string }> = [];
  const created: string[] = [];
  const agents: Array<{ name: string; description: string }> = [{ name: "coder", description: "Fixes bugs." }];
  const createdConfigs: Array<{ name: string; tools?: string[] }> = [];
  let next = 0;
  const tasks: TeamRoomsTaskPort = {
    async createTask(params) {
      next += 1;
      created.push(params.agentProfile ?? "");
      return { taskId: `task-${next}`, workspacePath: params.workspacePath } as never;
    },
    async sendPrompt(params) {
      sent.push({ taskId: params.taskId, content: params.content });
    },
    async getTaskSnapshot(params) {
      return { taskId: params.taskId, messages: [], meta: {}, runtime: { pendingPermissions: [] } } as never;
    },
    onDynamicTaskTerminalOutcome() {
      return new Emitter<OrvletTaskTerminalOutcome>().event;
    },
    async respondPermission() {
      return true;
    },
  };
  const agentPort = {
    async list() {
      return { agents: agents.map((a) => ({ id: a.name, ...a, systemPrompt: "" })), userAgents: [], pluginAgents: [], capability: {} } as never;
    },
    async createAgent(params: { config: { name: string; description: string; tools?: string[] } }) {
      if (agents.some((a) => a.name === params.config.name)) throw new Error(`A bot named ${params.config.name} already exists.`);
      agents.push({ name: params.config.name, description: params.config.description });
      createdConfigs.push(params.config as never);
      return { agent: { id: params.config.name } } as never;
    },
  };
  return { tasks, agentPort, sent, created, agents, createdConfigs };
}

async function withManager(run: (ctx: { ref: { workspacePath: string }; service: ReturnType<typeof createTeamRoomsService>; f: ReturnType<typeof fakes>; postAsManager: (channel: string, body: string, sessionId: string) => Promise<string> }) => Promise<void>) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-manager-test-")));
  const workspacePath = join(base, "repo");
  await mkdir(workspacePath, { recursive: true });
  setDataBaseDir(join(base, "home"));
  try {
    const f = fakes();
    const service = createTeamRoomsService({ tasks: f.tasks, agents: f.agentPort as never });
    let n = 0;
    const postAsManager = async (channel: string, body: string, sessionId: string) => {
      n += 1;
      const id = `mgr_${n}`;
      await commitTeamBoardEvents(teamBoardDir(getOrvletDataRootDir(), { workspacePath }), { name: "manager", sessionId }, [{ type: "message.posted", message: { id, channel, body } }]);
      return id;
    };
    await run({ ref: { workspacePath }, service, f, postAsManager });
  } finally {
    setDataBaseDir(null);
    await rm(base, { recursive: true, force: true });
  }
}

const plan = (actions: unknown[], summary = "Set up billing") => `On it.\n\`\`\`orvlet-room-plan\n${JSON.stringify({ summary, actions })}\n\`\`\``;

test("plan parsing: valid plans read whole; invalid ones carry a reason; no block is no plan", () => {
  assert.equal(parseManagerPlan("just text"), null);
  assert.match((parseManagerPlan("```orvlet-room-plan\n{oops\n```") as { error: string }).error, /not valid JSON/u);
  assert.match((parseManagerPlan(plan([{ type: "dropDatabase" }])) as { error: string }).error, /unknown action/u);
  assert.match((parseManagerPlan(plan([{ type: "createBot", name: "manager", description: "x", instructions: "y" }])) as { error: string }).error, /bot name/u);
  const ok = parseManagerPlan(plan([{ type: "createRoom", slug: "billing", title: "Billing" }]));
  assert.deepEqual(ok, { summary: "Set up billing", actions: [{ type: "createRoom", slug: "billing", title: "Billing" }] });
});

test("setup is idempotent; the manager is briefed with the workspace directory", async () => {
  await withManager(async ({ ref, service, f }) => {
    const first = await service.setupManager(ref);
    assert.equal(first.ok, true);
    assert.ok(f.agents.some((a) => a.name === "manager"));
    const again = await service.setupManager(ref);
    assert.equal(again.ok, true);
    assert.equal(again.rooms.rooms.filter((r) => r.slug === "manager").length, 1);
    assert.equal(f.agents.filter((a) => a.name === "manager").length, 1);
    const room = again.rooms.rooms.find((r) => r.slug === "manager")!;
    await service.postRoomMessage({ ...ref, roomId: room.id, body: "I need a room for billing bugs" });
    const prompt = f.sent.at(-1)!.content;
    assert.match(prompt, /Workspace directory \(for your plans\):/u);
    assert.match(prompt, /- custom:coder \(coder\): Fixes bugs\./u);
    assert.match(prompt, /- #manager "Manager" — members: manager/u);
  });
});

test("approve applies in order as the owner, stops at the first refusal, and is answered once", async () => {
  await withManager(async ({ ref, service, f, postAsManager }) => {
    const setup = await service.setupManager(ref);
    const room = setup.rooms.rooms.find((r) => r.slug === "manager")!;
    await service.postRoomMessage({ ...ref, roomId: room.id, body: "billing room please" });
    const session = f.sent.at(-1)!.taskId;
    const messageId = await postAsManager("#manager", plan([
      { type: "createBot", name: "billing-bot", description: "Billing specialist.", instructions: "Handle billing." },
      { type: "createRoom", slug: "billing", title: "Billing bugs", members: ["custom:coder"] },
      { type: "addDocument", room: "billing", name: "Rules", content: "Refunds within 30 days." },
      { type: "routeMessage", room: "billing", message: "@coder triage the refund bug" },
      { type: "createRoom", slug: "billing", title: "Duplicate" },
      { type: "addMember", room: "billing", profileId: "reviewer" },
    ]), session);
    const pending = (await service.getTeamRooms(ref)).rooms.find((r) => r.id === room.id)!.plans!;
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.actions[0], 'Create bot "billing-bot" — Billing specialist.');
    const result = await service.answerRoomPlan({ ...ref, roomId: room.id, messageId, approve: true });
    assert.equal(result.ok, true);
    const billing = result.rooms.rooms.find((r) => r.slug === "billing")!;
    assert.deepEqual(billing.members.map((m) => m.profileId), ["custom:coder"], "the action after the refusal did not run");
    assert.equal(billing.documents[0]!.name, "Rules");
    assert.ok(billing.messages.some((m) => m.from === "user" && m.body === "@coder triage the refund bug"), "routed as the owner");
    assert.ok(f.agents.some((a) => a.name === "billing-bot"));
    const line = result.rooms.rooms.find((r) => r.id === room.id)!.messages.at(-1)!.body;
    assert.match(line, /^Plan mgr_1 approved: created bot billing-bot, created #billing, added "Rules" to #billing, routed a message to #billing; stopped at "Create #billing \(Duplicate\)"/u);
    assert.equal(result.rooms.rooms.find((r) => r.id === room.id)!.plans, undefined);
    const twice = await service.answerRoomPlan({ ...ref, roomId: room.id, messageId, approve: true });
    assert.equal(twice.ok, false, "a plan is answered once");
  });
});

test("decline applies nothing; a non-manager's plan block is never a plan", async () => {
  await withManager(async ({ ref, service, f, postAsManager }) => {
    const setup = await service.setupManager(ref);
    const room = setup.rooms.rooms.find((r) => r.slug === "manager")!;
    await service.postRoomMessage({ ...ref, roomId: room.id, body: "hi" });
    const id = await postAsManager("#manager", plan([{ type: "createRoom", slug: "nope", title: "Nope" }]), f.sent.at(-1)!.taskId);
    const declined = await service.answerRoomPlan({ ...ref, roomId: room.id, messageId: id, approve: false });
    assert.equal(declined.ok, true);
    assert.equal(declined.rooms.rooms.some((r) => r.slug === "nope"), false);
    assert.match(declined.rooms.rooms.find((r) => r.id === room.id)!.messages.at(-1)!.body, /^Plan mgr_1 declined\.$/u);
    await commitTeamBoardEvents(teamBoardDir(getOrvletDataRootDir(), ref), { name: "user" }, [{ type: "message.posted", message: { id: "owner_plan", channel: "#manager", body: plan([{ type: "createRoom", slug: "x", title: "X" }]) } }]);
    assert.equal((await service.getTeamRooms(ref)).rooms.find((r) => r.id === room.id)!.plans, undefined);
  });
});

test("bot names in a plan resolve to real profile ids; unknown bots are refused; setup names TeamChannel", async () => {
  await withManager(async ({ ref, service, f, postAsManager }) => {
    const setup = await service.setupManager(ref);
    const room = setup.rooms.rooms.find((r) => r.slug === "manager")!;
    await service.postRoomMessage({ ...ref, roomId: room.id, body: "go" });
    const id = await postAsManager("#manager", plan([
      { type: "createRoom", slug: "checkout", title: "Checkout", members: ["coder", "reviewer"] },
      { type: "addMember", room: "checkout", profileId: "ghost" },
    ]), f.sent.at(-1)!.taskId);
    const result = await service.answerRoomPlan({ ...ref, roomId: room.id, messageId: id, approve: true });
    assert.deepEqual(result.rooms.rooms.find((r) => r.slug === "checkout")!.members.map((m) => m.profileId), ["custom:coder", "reviewer"]);
    assert.match(result.rooms.rooms.find((r) => r.id === room.id)!.messages.at(-1)!.body, /stopped at "Add ghost to #checkout": ghost is not a bot here/u);
    assert.deepEqual(f.createdConfigs.find((c) => c.name === "manager")?.tools, ["TeamChannel"]);
  });
});
