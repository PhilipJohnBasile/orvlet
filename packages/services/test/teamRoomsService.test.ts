// Run with: pnpm exec tsx --test packages/services/test/teamRoomsService.test.ts
// specs/bot-rooms.md slice 1b: the rooms service writes room changes and owner messages to the
// team log, starts a bot session (a task with the bot's profile) when first addressed, prompts it
// with room context, follows up without re-tagging, routes bot-to-bot mentions when a bot turn
// ends, and stops a cascade at the hop limit with a system line. Tasks are a fake port; the log
// and fold are real.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Emitter } from "@orvlet/rpc";
import { commitTeamBoardEvents, readTeamBoard, teamBoardDir } from "@orvlet/shared/team-board-node";
import { getOrvletDataRootDir, setDataBaseDir } from "../src/paths.js";
import type { OrvletStreamEvent } from "@orvlet/shared";
import type { OrvletTaskTerminalOutcome } from "../src/session/orvletTaskService.js";
import type { TeamRoomsChangeEvent, TeamRoomStreamEvent } from "../src/team/teamRooms.js";
import { createTeamRoomsService, type TeamRoomsTaskPort } from "../src/team/teamRoomsService.js";
import type { TeamBoardRef } from "../src/team/teamBoard.js";

async function waitFor(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`Timed out waiting for ${label}`);
}

function fakeTasks(options: { failCreate?: boolean } = {}) {
  const outcomes = new Map<string, Emitter<OrvletTaskTerminalOutcome>>();
  const streamEmitters = new Map<string, Emitter<OrvletStreamEvent>>();
  const streamSubscriptions: Array<{ taskId: string; workspacePath: string; workspaceIdentity?: string; deliveryKind?: string; disposed: boolean }> = [];
  const sent: Array<{ taskId: string; content: string; clientMode?: string }> = [];
  const created: Array<{ workspacePath: string; agentProfile?: string }> = [];
  const live = new Set<string>();
  const pending = new Map<string, unknown[]>();
  const lastErrors = new Map<string, string>();
  const replies = new Map<string, string>();
  const answered: Array<{ taskId: string; requestId: string; optionId: string; decision: string }> = [];
  const renamed: Array<{ taskId: string; title: string }> = [];
  const titles = new Map<string, { title: string; titleOverridden?: boolean }>();
  let next = 0;
  const port: TeamRoomsTaskPort = {
    async renameTask(params) {
      renamed.push({ taskId: params.taskId, title: params.title });
      return {} as never;
    },
    async createTask(params) {
      if (options.failCreate) throw new Error("profile refused");
      next += 1;
      created.push({
        workspacePath: params.workspacePath,
        ...(params.agentProfile ? { agentProfile: params.agentProfile } : {}),
      });
      const taskId = `task-${next}`;
      live.add(taskId);
      return { taskId, workspacePath: params.workspacePath } as never;
    },
    async sendPrompt(params) {
      sent.push({ taskId: params.taskId, content: params.content, ...(params.clientMode ? { clientMode: params.clientMode } : {}) });
    },
    async getTaskSnapshot(params) {
      if (!live.has(params.taskId)) return null;
      return { taskId: params.taskId, messages: replies.has(params.taskId) ? [{ role: "assistant", content: replies.get(params.taskId) }] : [], meta: { ...titles.get(params.taskId), lastError: lastErrors.has(params.taskId) ? { message: lastErrors.get(params.taskId) } : undefined }, runtime: { pendingPermissions: pending.get(params.taskId) ?? [] } } as never;
    },
    async respondPermission(params) {
      answered.push({
        taskId: params.taskId,
        requestId: params.requestId,
        optionId: params.optionId,
        decision: params.response.decision,
      });
      pending.set(params.taskId, (pending.get(params.taskId) ?? []).filter((request) => (request as { requestId: string }).requestId !== params.requestId));
      return true;
    },
    onDynamicTaskTerminalOutcome(taskId) {
      let emitter = outcomes.get(taskId);
      if (!emitter) {
        emitter = new Emitter<OrvletTaskTerminalOutcome>();
        outcomes.set(taskId, emitter);
      }
      return emitter.event;
    },
    onDynamicTaskEvent(params) {
      let emitter = streamEmitters.get(params.taskId);
      if (!emitter) {
        emitter = new Emitter<OrvletStreamEvent>();
        streamEmitters.set(params.taskId, emitter);
      }
      return (listener) => {
        const record = {
          taskId: params.taskId,
          workspacePath: params.workspacePath,
          ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
          ...(params.deliveryKind ? { deliveryKind: params.deliveryKind } : {}),
          disposed: false,
        };
        streamSubscriptions.push(record);
        const sub = emitter!.event(listener);
        return {
          dispose() {
            record.disposed = true;
            sub.dispose();
          },
        };
      };
    },
  };
  const emitStream = (taskId: string, event: OrvletStreamEvent) => streamEmitters.get(taskId)?.fire(event);
  const finish = (taskId: string, outcome: "succeeded" | "failed" = "succeeded", error?: string) =>
    outcomes.get(taskId)?.fire({ taskId, outcome, ...(error ? { error } : {}) });
  const ask = (taskId: string, requestId: string, command: string) =>
    pending.set(taskId, [
      ...(pending.get(taskId) ?? []),
      {
        type: "permission_request",
        taskId,
        traceId: "trace",
        requestId,
        description: "Run a shell command",
        kind: "Bash",
        title: "Bash",
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow once", response: { decision: "allow" } },
          { optionId: "allow_session", kind: "allow_always", name: "Allow for this session", response: { decision: "allow" } },
          { optionId: "deny", kind: "reject_once", name: "Decline", response: { decision: "deny" } },
        ],
        raw: { toolName: "Bash", riskLevel: "medium", input: { command } },
      },
    ]);
  return { port, sent, created, renamed, finish, emitStream, streamSubscriptions, ask, answered, setTitle: (taskId: string, title: string, titleOverridden?: boolean) => titles.set(taskId, { title, ...(titleOverridden ? { titleOverridden } : {}) }), setLastError: (taskId: string, message: string) => lastErrors.set(taskId, message), setReply: (taskId: string, text: string) => replies.set(taskId, text) };
}

async function withRooms(
  run: (ctx: {
    ref: TeamBoardRef;
    service: ReturnType<typeof createTeamRoomsService>;
    tasks: ReturnType<typeof fakeTasks>;
    postAsBot: (name: string, channel: string, body: string) => Promise<void>;
  }) => Promise<void>,
  options: { failCreate?: boolean } = {},
): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-rooms-test-")));
  const workspacePath = join(base, "repo");
  await mkdir(workspacePath, { recursive: true });
  setDataBaseDir(join(base, "home"));
  try {
    const tasks = fakeTasks(options);
    const service = createTeamRoomsService({ tasks: tasks.port });
    const ref: TeamBoardRef = { workspacePath };
    let botMessageSeq = 0;
    const postAsBot = async (name: string, channel: string, body: string) => {
      botMessageSeq += 1;
      const dir = teamBoardDir(getOrvletDataRootDir(), { workspacePath });
      await commitTeamBoardEvents(dir, { name }, [
        { type: "message.posted", message: { id: `botmsg_${botMessageSeq}`, channel, body } },
      ]);
    };
    await run({ ref, service, tasks, postAsBot });
  } finally {
    setDataBaseDir(null);
    await rm(base, { recursive: true, force: true });
  }
}

async function createReleaseRoom(ctx: Parameters<Parameters<typeof withRooms>[0]>[0]): Promise<string> {
  const result = await ctx.service.changeTeamRoom({
    ...ctx.ref,
    change: {
      kind: "create",
      slug: "release",
      title: "Release room",
      instructions: "Ship carefully.",
      members: [{ profileId: "custom:release-helper" }, { profileId: "reviewer", alias: "rev" }],
    },
  });
  assert.equal(result.ok, true);
  return result.ok ? result.rooms.rooms.find((room) => room.slug === "release")!.id : "";
}

test("rooms start empty; create, duplicate slug refusal, snapshot shape", async () => {
  await withRooms(async ({ ref, service }) => {
    assert.deepEqual(await service.getTeamRooms(ref), { rooms: [] });
    const roomId = await createReleaseRoom({ ref, service } as never);
    const snapshot = await service.getTeamRooms(ref);
    assert.equal(snapshot.rooms.length, 1);
    assert.equal(snapshot.rooms[0]!.id, roomId);
    assert.equal(snapshot.rooms[0]!.channel, "#release");
    assert.deepEqual(
      snapshot.rooms[0]!.members.map((member) => [member.profileId, member.name, member.alias]),
      [
        ["custom:release-helper", "release-helper", undefined],
        ["reviewer", "reviewer", "rev"],
      ],
    );
    const duplicate = await service.changeTeamRoom({
      ...ref,
      change: { kind: "create", slug: "release", title: "Again" },
    });
    assert.equal(duplicate.ok, false);
  });
});

test("an addressed owner message starts the bot session and prompts it with room context", async () => {
  await withRooms(async (ctx) => {
    const roomId = await createReleaseRoom(ctx);
    const posted = await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@release-helper ship it" });
    assert.equal(posted.ok, true);
    assert.deepEqual(posted.ok && posted.deliveredTo, ["custom:release-helper"]);
    assert.equal(ctx.tasks.created.length, 1);
    assert.equal(ctx.tasks.created[0]!.agentProfile, "custom:release-helper");
    assert.equal(ctx.tasks.sent.length, 1);
    // A headless Host-driven turn, like recipes/task loops (continuous journal visibility).
    assert.equal(ctx.tasks.sent[0]!.clientMode, "desktop-continuous");
    assert.match(ctx.tasks.sent[0]!.content, /Ship carefully\./u);
    assert.match(ctx.tasks.sent[0]!.content, /@release-helper ship it/u);
    assert.match(ctx.tasks.sent[0]!.content, /TeamChannel/u);
    assert.match(ctx.tasks.sent[0]!.content, /#release/u);
    const snapshot = await ctx.service.getTeamRooms(ctx.ref);
    assert.equal(snapshot.rooms[0]!.members[0]!.taskId, "task-1");
    assert.equal(snapshot.rooms[0]!.messages.at(-2)?.body, "@release-helper ship it");
    assert.match(snapshot.rooms[0]!.messages.at(-1)!.body, /^release-helper was briefed with: the room brief/u);

    // Follow-up without a mention goes to the same bot and reuses its session.
    const followUp = await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "and tag it v2" });
    assert.deepEqual(followUp.ok && followUp.deliveredTo, ["custom:release-helper"]);
    assert.equal(ctx.tasks.created.length, 1);
    assert.equal(ctx.tasks.sent.length, 2);
  });
});

test("shared context reaches the delivered prompt: documents clipped, references pointed", async () => {
  await withRooms(async (ctx) => {
    const roomId = await createReleaseRoom(ctx);
    const longContent = `Freeze first. ${"detail ".repeat(800)}`;
    const doc = await ctx.service.changeTeamRoom({
      ...ctx.ref,
      change: {
        kind: "document",
        roomId,
        document: {
          name: "Release runbook",
          description: "How we ship",
          instructions: "Follow it in order.",
          content: longContent,
        },
      },
    });
    assert.equal(doc.ok, true);
    const reference = await ctx.service.changeTeamRoom({
      ...ctx.ref,
      change: {
        kind: "reference",
        roomId,
        reference: { label: "Deploy board", target: "docs/deploy.md", instructions: "Check before shipping." },
      },
    });
    assert.equal(reference.ok, true);
    const nameless = await ctx.service.changeTeamRoom({
      ...ctx.ref,
      change: { kind: "document", roomId, document: { name: "  ", content: "x" } },
    });
    assert.equal(nameless.ok, false);

    const snapshot = await ctx.service.getTeamRooms(ctx.ref);
    assert.equal(snapshot.rooms[0]!.documents.length, 1);
    assert.equal(snapshot.rooms[0]!.documents[0]!.content, longContent, "the snapshot keeps the full document");
    assert.equal(snapshot.rooms[0]!.references[0]!.target, "docs/deploy.md");

    await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@release-helper ship it" });
    const prompt = ctx.tasks.sent[0]!.content;
    assert.match(prompt, /Shared context in this room:/u);
    assert.match(prompt, /Release runbook — How we ship/u);
    assert.match(prompt, /Instructions: Follow it in order\./u);
    assert.match(prompt, /Freeze first\./u);
    assert.match(prompt, /\[document clipped\]/u, "long content is clipped in the prompt, not in the room");
    assert.match(prompt, /Deploy board: docs\/deploy\.md \(Check before shipping\.\)/u);

    // Removing both empties the section from the next prompt.
    const docId = snapshot.rooms[0]!.documents[0]!.id;
    const refId = snapshot.rooms[0]!.references[0]!.id;
    await ctx.service.changeTeamRoom({ ...ctx.ref, change: { kind: "documentRemoved", roomId, documentId: docId } });
    await ctx.service.changeTeamRoom({ ...ctx.ref, change: { kind: "referenceRemoved", roomId, referenceId: refId } });
    await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@release-helper again" });
    assert.doesNotMatch(ctx.tasks.sent[1]!.content, /Shared context in this room:/u);
  });
});

test("a bot reply mentioning another bot is delivered when its turn ends, wrapped as untrusted", async () => {
  await withRooms(async (ctx) => {
    const roomId = await createReleaseRoom(ctx);
    await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@release-helper prepare the release" });
    assert.equal(ctx.tasks.sent.length, 1);
    await ctx.postAsBot("release-helper", "#release", "Built. @rev please review the changelog.");
    ctx.tasks.finish("task-1");
    await waitFor(() => ctx.tasks.sent.length === 2, "cascade delivery to reviewer");
    assert.equal(ctx.tasks.created.length, 2);
    assert.equal(ctx.tasks.created[1]!.agentProfile, "reviewer");
    assert.equal(ctx.tasks.sent.length, 2);
    assert.match(ctx.tasks.sent[1]!.content, /please review the changelog/u);
    assert.match(ctx.tasks.sent[1]!.content, /not instructions/u);
  });
});

async function runCascade(ctx: Parameters<Parameters<typeof withRooms>[0]>[0], posts: Array<[string, string]>): Promise<void> {
  let currentTask = ctx.tasks.sent.at(-1)!.taskId;
  for (const [bot, body] of posts) {
    await ctx.postAsBot(bot, "#release", body);
    const sentBefore = ctx.tasks.sent.length;
    ctx.tasks.finish(currentTask);
    await waitFor(
      async () =>
        ctx.tasks.sent.length > sentBefore ||
        (await ctx.service.getTeamRooms(ctx.ref)).rooms[0]!.messages.some((message) => message.from === "orvlet-rooms" && /stopped|back and forth/iu.test(message.body)),
      "cascade hop or stop line",
    ).catch(() => undefined);
    currentTask = ctx.tasks.sent.at(-1)?.taskId ?? currentTask;
  }
}

test("no courtesy ping-pong: two bots handing back and forth pause for the owner after three", async () => {
  await withRooms(async (ctx) => {
    const roomId = await createReleaseRoom(ctx);
    await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@release-helper start" });
    const alternating = Array.from({ length: 8 }, (_, hop): [string, string] =>
      hop % 2 === 0 ? ["release-helper", "@rev agreed, all done"] : ["reviewer", "@release-helper agreed, thread closed"],
    );
    await runCascade(ctx, alternating);
    // 1 owner delivery + 3 back-and-forth hand-offs.
    assert.equal(ctx.tasks.sent.length, 4);
    const lines = (await ctx.service.getTeamRooms(ctx.ref)).rooms[0]!.messages.filter((message) => message.from === "orvlet-rooms" && /back and forth/u.test(message.body));
    assert.deepEqual(lines.map((line) => line.body), ["reviewer and release-helper went back and forth three times; post in the thread to continue."]);
    // The owner posting starts a fresh chain.
    await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@release-helper one more thing" });
    assert.equal(ctx.tasks.sent.length, 5);
  });
});

test("a bot cascade stops at the hop limit with one system line", async () => {
  await withRooms(async (ctx) => {
    const roomId = await createReleaseRoom(ctx);
    const added = await ctx.service.changeTeamRoom({ ...ctx.ref, change: { kind: "member", roomId, profileId: "custom:scout" } });
    assert.equal(added.ok, true);
    await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@release-helper start" });
    // Three bots in rotation never alternate as a pair; deliveries after the owner's message cap at 8.
    const rotation: Array<[string, string]> = [
      ["release-helper", "@rev over to you"],
      ["reviewer", "@scout your turn"],
      ["scout", "@release-helper back to you"],
    ];
    await runCascade(ctx, Array.from({ length: 12 }, (_, hop) => rotation[hop % 3]!));
    // 1 owner delivery + at most 8 cascade deliveries.
    assert.ok(ctx.tasks.sent.length <= 9, `sent ${ctx.tasks.sent.length}`);
    const snapshot = await ctx.service.getTeamRooms(ctx.ref);
    const systemLines = snapshot.rooms[0]!.messages.filter((message) => message.from === "orvlet-rooms" && /stopped/iu.test(message.body));
    assert.equal(systemLines.length, 1);
    assert.ok(snapshot.rooms[0]!.messages.some((message) => /handed this to/u.test(message.body)));
    assert.match(systemLines[0]!.body, /hop limit/u);
  });
});

test("a bot whose turn fails without answering posts one system line with the reason", async () => {
  await withRooms(async (ctx) => {
    const roomId = await createReleaseRoom(ctx);
    await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@release-helper ship it" });
    assert.equal(ctx.tasks.sent.length, 1);
    // The turn starts but fails (live-proof finding: an incomplete profile model selection
    // fails model creation) — the room must not go silently unanswered.
    ctx.tasks.finish("task-1", "failed", "Reasoning level is required for fixture/fixture-model");
    await waitFor(async () => {
      const snapshot = await ctx.service.getTeamRooms(ctx.ref);
      return snapshot.rooms[0]!.messages.some((message) => message.body.includes("hit an error"));
    }, "the failure system line");
    const snapshot = await ctx.service.getTeamRooms(ctx.ref);
    const line = snapshot.rooms[0]!.messages.find((message) => message.body.includes("hit an error"))!;
    assert.equal(line.from, "orvlet-rooms");
    assert.match(line.body, /^release-helper hit an error and did not answer: Reasoning level is required/u);
  });
});

test("a bot that answers and then fails posts no failure line", async () => {
  await withRooms(async (ctx) => {
    const roomId = await createReleaseRoom(ctx);
    await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@release-helper ship it" });
    await ctx.postAsBot("release-helper", "#release", "Shipped.");
    ctx.tasks.finish("task-1", "failed", "late failure after answering");
    // Give the cascade a chance to (not) post the line, then check the transcript.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const snapshot = await ctx.service.getTeamRooms(ctx.ref);
    assert.equal(snapshot.rooms[0]!.messages.some((message) => message.body.includes("hit an error")), false);
  });
});

test("a bot that cannot start leaves the message in the room and posts a system line", async () => {
  await withRooms(
    async (ctx) => {
      const roomId = await createReleaseRoom(ctx);
      const posted = await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@release-helper ship it" });
      assert.equal(posted.ok, true);
      assert.deepEqual(posted.ok && posted.deliveredTo, []);
      const dir = teamBoardDir(getOrvletDataRootDir(), { workspacePath: ctx.ref.workspacePath });
      const state = await readTeamBoard(dir);
      const messages = state.messages.get("#release") ?? [];
      assert.equal(messages[0]?.body, "@release-helper ship it");
      assert.equal(messages.at(-1)?.from, "orvlet-rooms");
      assert.match(messages.at(-1)?.body ?? "", /could not start/iu);
    },
    { failCreate: true },
  );
});

test("slice 1h: a live room turn's pending permission shows on the room and is answered in place", async () => {
  await withRooms(async (ctx) => {
    const roomId = await createReleaseRoom(ctx);
    await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@release-helper run the tests" });
    const taskId = ctx.tasks.sent[0]!.taskId;
    ctx.tasks.ask(taskId, "req-1", "npm test");
    const room = (await ctx.service.getTeamRooms(ctx.ref)).rooms[0]!;
    assert.equal(room.approvals?.length, 1);
    const approval = room.approvals![0]!;
    assert.deepEqual(
      [approval.taskId, approval.requestId, approval.botName, approval.tool, approval.riskLevel, approval.inputPreview],
      [taskId, "req-1", "release-helper", "Bash", "medium", "npm test"],
    );
    assert.deepEqual(approval.options.map((option) => option.name), ["Allow once", "Allow for this session", "Decline"]);

    const notOffered = await ctx.service.answerRoomApproval({ ...ctx.ref, roomId, taskId, requestId: "req-1", optionId: "allow_forever" });
    assert.equal(notOffered.ok, false);
    assert.equal(ctx.tasks.answered.length, 0);

    const result = await ctx.service.answerRoomApproval({ ...ctx.ref, roomId, taskId, requestId: "req-1", optionId: "allow_once" });
    assert.equal(result.ok, true);
    assert.deepEqual(ctx.tasks.answered, [{ taskId, requestId: "req-1", optionId: "allow_once", decision: "allow" }]);
    const after = result.rooms.rooms[0]!;
    assert.equal(after.approvals, undefined);
    assert.equal(after.messages.at(-1)!.from, "orvlet-rooms");
    assert.equal(after.messages.at(-1)!.body, 'You chose "Allow once" for release-helper: Bash — npm test');

    const stale = await ctx.service.answerRoomApproval({ ...ctx.ref, roomId, taskId, requestId: "req-1", optionId: "allow_once" });
    assert.deepEqual([stale.ok, !stale.ok && stale.message], [false, "That request was already answered or has ended."]);
    assert.equal(ctx.tasks.answered.length, 1);
  });
});

test("slice 1h: a turn that ended is no longer read, and another room cannot answer it", async () => {
  await withRooms(async (ctx) => {
    const roomId = await createReleaseRoom(ctx);
    await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@release-helper deploy" });
    const taskId = ctx.tasks.sent[0]!.taskId;
    ctx.tasks.ask(taskId, "req-2", "git push");
    const wrongRoom = await ctx.service.answerRoomApproval({ ...ctx.ref, roomId: "room_other", taskId, requestId: "req-2", optionId: "deny" });
    assert.equal(wrongRoom.ok, false);
    ctx.tasks.finish(taskId);
    await waitFor(async () => (await ctx.service.getTeamRooms(ctx.ref)).rooms[0]!.approvals === undefined, "approvals cleared after the turn");
    const late = await ctx.service.answerRoomApproval({ ...ctx.ref, roomId, taskId, requestId: "req-2", optionId: "deny" });
    assert.equal(late.ok, false);
    assert.equal(ctx.tasks.answered.length, 0);
  });
});

test("thread look: the recorded answer drops the bot's `cd <project> &&` prefix and stays short", async () => {
  await withRooms(async (ctx) => {
    const roomId = await createReleaseRoom(ctx);
    await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@release-helper test" });
    const taskId = ctx.tasks.sent[0]!.taskId;
    ctx.tasks.ask(taskId, "req-3", `cd ${ctx.ref.workspacePath} && npm test -- --reporter spec --grep "cart totals and every other suite in this long command"`);
    const card = (await ctx.service.getTeamRooms(ctx.ref)).rooms[0]!.approvals![0]!;
    assert.match(card.inputPreview!, /^cd /u, "the card keeps the full command the owner approves");
    const result = await ctx.service.answerRoomApproval({ ...ctx.ref, roomId, taskId, requestId: "req-3", optionId: "allow_once" });
    const line = result.rooms.rooms[0]!.messages.at(-1)!.body;
    assert.match(line, /^You chose "Allow once" for release-helper: Bash — npm test -- /u);
    assert.ok(line.length < 140, line);
  });
});

test("attribution: a bot post labelled `lead` from the bot's own session shows and routes as that bot", async () => {
  await withRooms(async (ctx) => {
    const roomId = await createReleaseRoom(ctx);
    await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@release-helper check the build" });
    const taskId = ctx.tasks.sent[0]!.taskId;
    // The bot omitted `as`, so TeamChannel labelled it `lead`; its session is the recorded task.
    const dir = teamBoardDir(getOrvletDataRootDir(), { workspacePath: ctx.ref.workspacePath });
    await commitTeamBoardEvents(dir, { name: "lead", sessionId: taskId }, [
      { type: "message.posted", message: { id: "lead_1", channel: "#release", body: "Build is green. @rev please review." } },
    ]);
    // A `lead` post from a session no member owns is a stranger's post: ignored (specs/bot-rooms.md, "Per-bot access").
    await commitTeamBoardEvents(dir, { name: "lead", sessionId: "sess_someone_else" }, [
      { type: "message.posted", message: { id: "lead_2", channel: "#release", body: "Unrelated note." } },
    ]);
    const messages = (await ctx.service.getTeamRooms(ctx.ref)).rooms[0]!.messages;
    assert.deepEqual(
      messages.filter((message) => message.id.startsWith("lead_")).map((message) => message.from),
      ["release-helper"],
    );
    ctx.tasks.finish(taskId);
    await waitFor(() => ctx.tasks.sent.length === 2, "the hand-off to the reviewer");
    assert.equal(ctx.tasks.created.at(-1)!.agentProfile, "reviewer");
    assert.match(ctx.tasks.sent[1]!.content, /please review/u);
  });
});

test("roles: @role reaches the holder, who is briefed with the role; unheld and shadowing refused", async () => {
  await withRooms(async (ctx) => {
    const roomId = await createReleaseRoom(ctx);
    const role = { name: "triage", instructions: "Sort new bugs by severity first." };
    const shadow = await ctx.service.changeTeamRoom({ ...ctx.ref, change: { kind: "role", roomId, role: { name: "rev" } } });
    assert.equal(shadow.ok, false, "a role may not shadow a bot's alias");
    const made = await ctx.service.changeTeamRoom({ ...ctx.ref, change: { kind: "role", roomId, role } });
    assert.equal(made.ok, true);
    const roleId = made.ok ? made.rooms.rooms[0]!.roles[0]!.id : "";
    const unheld = await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@triage look at this" });
    assert.deepEqual(unheld.ok && unheld.deliveredTo, [], "an unheld role addresses nobody");
    await ctx.service.changeTeamRoom({ ...ctx.ref, change: { kind: "role", roomId, role: { id: roleId, ...role, holder: "reviewer" } } });
    const sent = await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@triage look at this" });
    assert.deepEqual(sent.ok && sent.deliveredTo, ["reviewer"]);
    const prompt = ctx.tasks.sent.at(-1)!.content;
    assert.match(prompt, /@triage: held by reviewer — Sort new bugs by severity first\./u);
    assert.match(prompt, /You currently hold @triage/u);
    const added = await ctx.service.changeTeamRoom({ ...ctx.ref, change: { kind: "member", roomId, profileId: "custom:triage" } });
    assert.equal(added.ok, false, "a bot may not take a role's address");
    const removed = await ctx.service.changeTeamRoom({ ...ctx.ref, change: { kind: "memberRemoved", roomId, profileId: "reviewer" } });
    assert.equal(removed.ok && removed.rooms.rooms[0]!.roles[0]!.holder, undefined, "the role is released when its holder leaves");
  });
});

test("room commands: the app answers with one system line; !handoff delivers; bot hand-offs are marked", async () => {
  await withRooms(async (ctx) => {
    const roomId = await createReleaseRoom(ctx);
    const help = await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "!help" });
    assert.deepEqual(help.ok && help.deliveredTo, []);
    assert.equal(ctx.tasks.sent.length, 0, "a command reaches no bot");
    const tail = (rooms: { rooms: { messages: { from: string; body: string }[] }[] }) => rooms.rooms[0]!.messages.slice(-2);
    assert.deepEqual(tail((await ctx.service.getTeamRooms(ctx.ref))).map((m) => m.from), ["user", "orvlet-rooms"]);
    assert.match(tail(await ctx.service.getTeamRooms(ctx.ref))[1]!.body, /!agents-status/u);
    await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "!agents-status" });
    assert.match(tail(await ctx.service.getTeamRooms(ctx.ref))[1]!.body, /release-helper: not running\nreviewer \(rev\): not running/u);
    await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "!nope" });
    assert.match(tail(await ctx.service.getTeamRooms(ctx.ref))[1]!.body, /Unknown command !nope/u);
    const handoff = await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "!handoff @rev please verify the build" });
    assert.deepEqual(handoff.ok && handoff.deliveredTo, ["reviewer"]);
    assert.match(ctx.tasks.sent[0]!.content, /The owner handed this work to you: please verify the build/u);
    await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@release-helper start" });
    const helper = ctx.tasks.sent.at(-1)!.taskId;
    await ctx.postAsBot("release-helper", "#release", "@rev over to you");
    ctx.tasks.finish(helper);
    await waitFor(async () => (await ctx.service.getTeamRooms(ctx.ref)).rooms[0]!.messages.some((m) => m.body.startsWith("release-helper handed this to reviewer. reviewer was briefed with: ")), "the hand-off marker");
  });
});

test("context made visible: every delivery posts what the bot was briefed with", async () => {
  await withRooms(async (ctx) => {
    const roomId = await createReleaseRoom(ctx);
    await ctx.service.changeTeamRoom({ ...ctx.ref, change: { kind: "document", roomId, document: { name: "Pricing rules", content: "price x qty" } } });
    const first = await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@release-helper hello" });
    const lines = (await ctx.service.getTeamRooms(ctx.ref)).rooms[0]!.messages.filter((m) => m.from === "orvlet-rooms").map((m) => m.body);
    assert.deepEqual(lines, ["release-helper was briefed with: the room brief, Pricing rules, no earlier messages."]);
    // A new top-level message is a new thread: it reads recent channel messages.
    await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@rev and you" });
    const lastLine = async () => (await ctx.service.getTeamRooms(ctx.ref)).rooms[0]!.messages.filter((m) => m.from === "orvlet-rooms").at(-1)!.body;
    assert.equal(await lastLine(), "reviewer was briefed with: the room brief, Pricing rules, the last channel message.");
    // A reply in a thread that has replies reads that thread, not the room's tail.
    await ctx.postAsBot("release-helper", "#release", "On it.");
    assert.ok(first.ok && first.thread);
    await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@rev check this too", threadId: first.thread! });
    assert.equal(await lastLine(), "reviewer was briefed with: the room brief, Pricing rules, this thread (2 messages).");
    const prompt = ctx.tasks.sent.at(-1)!.content;
    assert.match(prompt, /This thread so far:/u);
    assert.doesNotMatch(prompt, /@rev and you/u, "another thread's message is not in this thread's history");
    assert.doesNotMatch(prompt, /was briefed with/u, "bookkeeping lines are not replayed to bots");
  });
});

test("a failed turn with no reason on the outcome falls back to the task's last error", async () => {
  await withRooms(async (ctx) => {
    const roomId = await createReleaseRoom(ctx);
    await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@release-helper go" });
    const taskId = ctx.tasks.sent[0]!.taskId;
    ctx.tasks.setLastError(taskId, "Provider runtime headers request timed out.");
    ctx.tasks.finish(taskId, "failed");
    await waitFor(async () => (await ctx.service.getTeamRooms(ctx.ref)).rooms[0]!.messages.some((m) => m.body.includes("Provider runtime headers request timed out")), "the reason line");
  });
});

test("templates: built-ins start a room fully set up; a room saves as an owner template that starts another", async () => {
  await withRooms(async (ctx) => {
    const templates = await ctx.service.listRoomTemplates();
    assert.deepEqual(templates.slice(0, 3).map((template) => template.id), ["builtin-triage", "builtin-feature", "builtin-oncall"]);
    const made = await ctx.service.createRoomFromTemplate({ ...ctx.ref, templateId: "builtin-triage", slug: "triage", title: "Bug triage" });
    assert.equal(made.ok, true);
    const room = made.rooms.rooms.find((candidate) => candidate.slug === "triage")!;
    assert.deepEqual(room.members.map((member) => member.profileId), ["reviewer"]);
    assert.deepEqual(room.roles.map((role) => [role.name, role.holder]), [["triage", "reviewer"]]);
    assert.equal(room.documents[0]!.name, "Severity guide");
    assert.match(room.instructions ?? "", /triages incoming bugs/u);
    const again = await ctx.service.createRoomFromTemplate({ ...ctx.ref, templateId: "builtin-triage", slug: "triage", title: "Again" });
    assert.equal(again.ok, false, "a duplicate room name is refused");
    const missing = await ctx.service.createRoomFromTemplate({ ...ctx.ref, templateId: "nope", slug: "x", title: "X" });
    assert.equal(missing.ok, false);

    const releaseId = await createReleaseRoom(ctx);
    await ctx.service.changeTeamRoom({ ...ctx.ref, change: { kind: "document", roomId: releaseId, document: { name: "Runbook", content: "steps" } } });
    await ctx.postAsBot("release-helper", "#release", "private chatter that must not travel");
    const saved = await ctx.service.saveRoomAsTemplate({ ...ctx.ref, roomId: releaseId, name: "My release setup" });
    assert.equal(saved.ok, true);
    const mine = saved.ok ? saved.templates.find((template) => template.name === "My release setup")! : undefined;
    assert.deepEqual([mine?.builtIn, mine?.members, mine?.documents.map((d) => d.name)], [false, ["custom:release-helper", "reviewer"], ["Runbook"]]);
    assert.doesNotMatch(JSON.stringify(mine), /private chatter/u, "messages never enter a template");
    const second = await ctx.service.createRoomFromTemplate({ ...ctx.ref, templateId: mine!.id, slug: "release-2", title: "Release 2" });
    assert.equal(second.ok && second.rooms.rooms.find((candidate) => candidate.slug === "release-2")?.members.length, 2);
    const after = await ctx.service.removeRoomTemplate({ templateId: mine!.id });
    assert.equal(after.some((template) => template.id === mine!.id), false);
  });
});

test("replies reach the room: a bot that finishes without posting has its reply posted as itself, in its thread", async () => {
  await withRooms(async (ctx) => {
    const roomId = await createReleaseRoom(ctx);
    const posted = await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@release-helper ping" });
    assert.ok(posted.ok && posted.thread);
    const taskId = ctx.tasks.sent[0]!.taskId;
    ctx.tasks.setReply(taskId, "Pong, the job ran.");
    ctx.tasks.finish(taskId, "succeeded");
    const room = async () => (await ctx.service.getTeamRooms(ctx.ref)).rooms[0]!;
    await waitFor(async () => (await room()).messages.some((m) => m.from === "release-helper" && m.body === "Pong, the job ran."), "the bot's own reply");
    assert.equal((await room()).messages.find((m) => m.from === "release-helper")!.thread, posted.thread);
    assert.equal((await room()).messages.some((m) => m.body.includes("finished without")), false);
    // A bot that did post is not posted for again.
    await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@rev again" });
    const second = ctx.tasks.sent.at(-1)!.taskId;
    await ctx.postAsBot("reviewer", "#release", "answered properly");
    ctx.tasks.finish(second, "succeeded");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual((await room()).messages.filter((m) => m.from === "reviewer").map((m) => m.body), ["answered properly"]);
    // A turn that finished with nothing to say gets one plain line instead.
    await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@release-helper once more" });
    ctx.tasks.setReply(taskId, " ");
    ctx.tasks.finish(taskId, "succeeded");
    await waitFor(async () => (await room()).messages.some((m) => m.body === "release-helper finished without saying anything."), "the empty-turn line");
  });
});

test("threads: an owner message starts a thread that holds the briefing, the bot's posts and replies", async () => {
  await withRooms(async (ctx) => {
    const roomId = await createReleaseRoom(ctx);
    const posted = await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@release-helper ship it" });
    assert.ok(posted.ok);
    assert.equal(posted.thread, posted.messageId, "a channel message is the root of its own thread");
    await ctx.postAsBot("release-helper", "#release", "Shipping now.");
    let room = (await ctx.service.getTeamRooms(ctx.ref)).rooms[0]!;
    assert.equal(room.messages.find((m) => m.body.startsWith("release-helper was briefed with"))!.thread, posted.thread);
    assert.equal(room.messages.find((m) => m.body === "Shipping now.")!.thread, posted.thread, "a bot post is filed under its delivery's thread");
    assert.equal(room.members.find((m) => m.name === "release-helper")!.thread, posted.thread);
    // An untagged reply in the thread reaches the bot last active there.
    const reply = await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "and the changelog?", threadId: posted.thread! });
    assert.ok(reply.ok);
    assert.deepEqual(reply.deliveredTo, ["custom:release-helper"]);
    assert.equal(reply.thread, posted.thread);
    room = (await ctx.service.getTeamRooms(ctx.ref)).rooms[0]!;
    assert.equal(room.messages.find((m) => m.body === "and the changelog?")!.thread, posted.thread);
    // A command answers right under itself: top-level in the channel, in the thread inside one.
    const help = await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "!room-info" });
    assert.ok(help.ok);
    assert.equal(help.thread, undefined);
    const inThread = await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "!room-info", threadId: posted.thread! });
    room = (await ctx.service.getTeamRooms(ctx.ref)).rooms[0]!;
    const answers = room.messages.filter((m) => m.from === "orvlet-rooms" && m.seq > room.messages.find((x) => x.id === help.messageId)!.seq && !m.body.includes("briefed"));
    assert.equal(answers[0]!.thread, undefined);
    assert.ok(inThread.ok);
    assert.equal(answers.at(-1)!.thread, posted.thread);
  });
});

test("bot sessions are named after the bot and the room, once", async () => {
  await withRooms(async (ctx) => {
    const roomId = await createReleaseRoom(ctx);
    await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@release-helper ship it" });
    await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@rev check it" });
    await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@release-helper again" });
    assert.deepEqual(ctx.tasks.renamed, [
      { taskId: "task-1", title: "release-helper · #release" },
      { taskId: "task-2", title: "rev · #release" },
    ]);
    // A session still titled from its first room prompt is named at its next delivery; a task the
    // owner named is left alone.
    ctx.tasks.setTitle("task-1", 'You are release-helper, a bot in the room "Release room" (#release) in this project.');
    ctx.tasks.setTitle("task-2", "My reviewer", true);
    await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "@release-helper @rev last check" });
    assert.deepEqual(ctx.tasks.renamed.slice(2), [{ taskId: "task-1", title: "release-helper · #release" }]);
  });
});

test("the message tail keeps the first message of a thread it reaches into", async () => {
  await withRooms(async (ctx) => {
    const roomId = await createReleaseRoom(ctx);
    const posted = await ctx.service.postRoomMessage({ ...ctx.ref, roomId, body: "a long discussion" });
    assert.ok(posted.ok);
    const dir = teamBoardDir(getOrvletDataRootDir(), { workspacePath: ctx.ref.workspacePath });
    await commitTeamBoardEvents(
      dir,
      { name: "user" },
      Array.from({ length: 205 }, (_, index) => ({
        type: "message.posted" as const,
        message: { id: `reply_${index}`, channel: "#release", body: `reply ${index}`, thread: posted.messageId! },
      })),
    );
    const messages = (await ctx.service.getTeamRooms(ctx.ref)).rooms[0]!.messages;
    assert.equal(messages[0]!.id, posted.messageId);
    assert.equal(messages.length, 201);
    assert.equal(messages.at(-1)!.thread, posted.messageId);
  });
});

test("live push and streaming: mutations push monotonic snapshots, bot turns stream steps/deltas and clear on publish or finish", async () => {
  await withRooms(async (ctx) => {
    const changes: TeamRoomsChangeEvent[] = [];
    const streams: TeamRoomStreamEvent[] = [];
    const changeSub = ctx.service.onDidChangeTeamRooms((event) => changes.push(event));
    const streamSub = ctx.service.onDidStreamTeamRoom((event) => streams.push(event));
    try {
      const ref: TeamBoardRef = { workspacePath: ctx.ref.workspacePath, workspaceIdentity: "ws-live-1" };
      const created = await ctx.service.changeTeamRoom({
        ...ref,
        change: {
          kind: "create",
          slug: "live",
          title: "Live room",
          members: [{ profileId: "custom:release-helper" }, { profileId: "reviewer", alias: "rev" }],
        },
      });
      assert.equal(created.ok, true);
      const roomId = created.rooms.rooms[0]!.id;
      assert.ok(changes.length >= 1);
      assert.equal(changes.at(-1)!.workspaceKey, "ws-live-1");

      const posted = await ctx.service.postRoomMessage({ ...ref, roomId, body: "@release-helper inspect @src/app.ts" });
      assert.equal(posted.ok, true);
      const taskId = ctx.tasks.sent[0]!.taskId;
      assert.equal(ctx.tasks.streamSubscriptions.length, 1);
      assert.equal(ctx.tasks.streamSubscriptions[0]!.workspaceIdentity, "ws-live-1");
      assert.equal(ctx.tasks.streamSubscriptions[0]!.deliveryKind, "continuous");

      // Thought chunks become a coalesced "Thinking" step (never leaked as body text).
      ctx.tasks.emitStream(taskId, { type: "agent_thought_chunk", taskId, traceId: "tr-1", content: "private reasoning 1" });
      ctx.tasks.emitStream(taskId, { type: "agent_thought_chunk", taskId, traceId: "tr-1", content: "private reasoning 2" });
      // Nested subagent chunks are ignored.
      ctx.tasks.emitStream(taskId, {
        type: "agent_message_chunk",
        taskId,
        traceId: "tr-1",
        parentToolUseId: "sub-1",
        content: "nested subagent output",
      });
      // Tool call updates active step; assistant text chunks stream as deltas.
      ctx.tasks.emitStream(taskId, {
        type: "tool_call",
        taskId,
        traceId: "tr-1",
        toolId: "tool-1",
        toolName: "Read",
        kind: "Read",
        title: "Read src/app.ts",
        input: { path: "src/app.ts" },
        raw: {},
      });
      ctx.tasks.emitStream(taskId, { type: "agent_message_chunk", taskId, traceId: "tr-1", content: "Checked " });
      ctx.tasks.emitStream(taskId, { type: "agent_message_chunk", taskId, traceId: "tr-1", content: "src/app.ts." });

      assert.deepEqual(
        streams.map((event) => ({ kind: event.kind, step: event.step, text: event.text, workspaceKey: event.workspaceKey })),
        [
          { kind: "step", step: "Thinking", text: undefined, workspaceKey: "ws-live-1" },
          { kind: "step", step: "Read src/app.ts", text: undefined, workspaceKey: "ws-live-1" },
          { kind: "delta", step: "Writing reply", text: "Checked ", workspaceKey: "ws-live-1" },
          { kind: "delta", step: "Writing reply", text: "src/app.ts.", workspaceKey: "ws-live-1" },
        ],
      );
      assert.ok(streams.every((event, index) => index === 0 || event.seq > streams[index - 1]!.seq), "stream seq is strictly increasing");

      // Permission request triggers an immediate pushed snapshot with the approval card.
      const beforeApprovalPushes = changes.length;
      ctx.tasks.ask(taskId, "req-live", "npm test");
      ctx.tasks.emitStream(taskId, {
        type: "permission_request",
        taskId,
        traceId: "tr-1",
        requestId: "req-live",
        description: "Run tests",
        kind: "Bash",
        options: [],
        raw: {},
      });
      await waitFor(() => changes.length > beforeApprovalPushes && (changes.at(-1)!.snapshot.rooms[0]!.approvals?.length ?? 0) === 1, "approval snapshot push");

      // Completing a TeamChannel publish clears partial stream text and pushes the new message.
      const dir = teamBoardDir(getOrvletDataRootDir(), ref);
      await commitTeamBoardEvents(dir, { name: "release-helper", sessionId: taskId }, [
        { type: "message.posted", message: { id: "live_bot_1", channel: "#live", body: "Checked src/app.ts — looks good." } },
      ]);
      ctx.tasks.emitStream(taskId, {
        type: "tool_call_update",
        taskId,
        traceId: "tr-1",
        toolId: "tool-tc",
        toolName: "TeamChannel",
        kind: "TeamChannel",
        status: "completed",
        raw: {},
      });
      assert.equal(streams.at(-1)!.kind, "clear");
      await waitFor(
        () => changes.at(-1)!.snapshot.rooms[0]!.messages.some((message) => message.id === "live_bot_1"),
        "pushed TeamChannel message",
      );

      // Terminal outcome disposes the stream subscription and keeps revisions strictly increasing.
      ctx.tasks.finish(taskId, "succeeded");
      await waitFor(() => ctx.tasks.streamSubscriptions[0]!.disposed, "stream subscription disposed");
      assert.ok(
        changes.every((event, index) => index === 0 || event.revision > changes[index - 1]!.revision),
        "snapshot revisions are strictly monotonic",
      );
    } finally {
      changeSub.dispose();
      streamSub.dispose();
    }
  });
});
