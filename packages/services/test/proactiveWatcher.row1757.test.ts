// The proactive watcher service on the Host (specs/proactive-watcher.md, row 1757): a real private
// file, a real Work chat room log, a restart, a delivery and one approved exact action.
// Run with: pnpm exec tsx --test packages/services/test/proactiveWatcher.row1757.test.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  commitTeamBoardEvents,
  readTeamBoard,
  teamBoardDir,
  teamBoardWorkspaceKey,
} from "@orvlet/shared/team-board-node";
import {
  emptyProactiveWatcherFile,
  type ProactiveWatcherFile,
  type ProactiveWatcherSourceItem,
} from "@orvlet/shared/proactive-watcher";
import { createProactiveWatcherService, type ProactiveWatcherSource } from "../src/proactive-watcher/proactiveWatcherService.js";
import { createProactiveWatcherStateStore } from "../src/proactive-watcher/proactiveWatcherStateStore.js";
import { ProactiveWatcherActionError } from "../src/proactive-watcher/proactiveWatcherActionExecutor.js";
import { deliverProactiveWatcherAction, deliverProactiveWatcherBrief, isProactiveWatcherBriefDelivered } from "../src/proactive-watcher/proactiveWatcherDelivery.js";

const TEST_CHECKOUT_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const at = (hour: number, minute = 0, day = 29) => new Date(2026, 9, day, hour, minute).getTime();

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-proactive-watcher-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = join(root, "data");
  const workspacePath = join(root, "work");
  const filePath = join(root, "proactive-watcher.json");
  const workspace = { workspacePath };
  const dir = teamBoardDir(dataRoot, workspace);
  await commitTeamBoardEvents(
    dir,
    { name: "user" },
    [{ type: "room.created", room: { id: "room_1", slug: "briefs", title: "Briefs" } }],
    () => at(8),
    teamBoardWorkspaceKey(workspace),
  );
  return { root, dataRoot, workspacePath, filePath, dir };
}

function fileFor(now: number, patch: Partial<ProactiveWatcherFile> = {}): ProactiveWatcherFile {
  return {
    ...emptyProactiveWatcherFile(now),
    enabled: true,
    intervalHours: 6,
    morningHour: 9,
    topics: ["invoice", "release"],
    room: { workspacePath: "/work", roomId: "room_1" },
    lastCheckAt: now - 8 * 3_600_000,
    ...patch,
  };
}

function item(id: string, title: string, patch: Partial<ProactiveWatcherSourceItem> = {}): ProactiveWatcherSourceItem {
  return {
    id,
    source: "Mail",
    title,
    summary: "A bounded summary.",
    occurredAt: at(8),
    needsAttention: true,
    priority: 2,
    ...patch,
  };
}

test("one check sends one brief into the real Work chat room and a restart never repeats it", async (t) => {
  const { dataRoot, workspacePath, filePath, dir } = await fixture(t);
  const now = at(9, 30);
  const file = fileFor(now, { room: { workspacePath, roomId: "room_1" } });
  await writeFile(filePath, JSON.stringify(file));
  const items: ProactiveWatcherSourceItem[] = [
    item("m1", "Invoice from Acme is due today", {
      summary: "Acme sent invoice INV-42.",
      action: { kind: "send", summary: "Reply to Alex about the invoice" },
    }),
    item("m2", "Lunch menu", { needsAttention: true }),
  ];
  const source: ProactiveWatcherSource = { id: "mail", label: "Mail", readItems: async () => items };
  const made = (clock: number) =>
    createProactiveWatcherService({
      filePath,
      sources: [source],
      timers: { now: () => clock, every: () => ({ stop: () => undefined }) },
      deliver: (brief, room) => deliverProactiveWatcherBrief({ dataRoot, room, body: brief, now: () => clock }),
    });
  const first = made(now);
  const check = await first.checkNow();
  assert.equal(check.checked, true);
  assert.equal(check.sent, true);
  assert.deepEqual(check.itemIds, ["m1"]);
  const board = await readTeamBoard(dir);
  const messages = board.messages.get("#briefs") ?? [];
  assert.equal(messages.length, 1);
  assert.match(messages[0]!.body, /Morning brief/u);
  assert.match(messages[0]!.body, /Invoice from Acme is due today/u);
  assert.doesNotMatch(messages[0]!.body, /Lunch menu/u);
  assert.match(messages[0]!.body, /Action \(needs approval\): Reply to Alex about the invoice/u);
  assert.equal(messages[0]!.from, "orvlet-rooms");
  first.dispose();

  const saved = JSON.parse(await readFile(filePath, "utf8")) as ProactiveWatcherFile;
  assert.equal(saved.lastBriefDate, "2026-10-29");
  assert.equal(saved.pendingActions.length, 1);

  const restarted = made(at(9, 45));
  const again = await restarted.checkNow();
  assert.equal(again.checked, true);
  assert.equal(again.sent, false);
  assert.equal((await readTeamBoard(dir)).messages.get("#briefs")?.length, 1);
  restarted.dispose();
});

test("a check with nothing that needs attention posts nothing and leaves the day open", async (t) => {
  const { dataRoot, workspacePath, filePath, dir } = await fixture(t);
  const now = at(9, 30);
  await writeFile(filePath, JSON.stringify(fileFor(now, { room: { workspacePath, roomId: "room_1" } })));
  const service = createProactiveWatcherService({
    filePath,
    sources: [{ id: "mail", label: "Mail", readItems: async () => [item("m1", "Invoice", { needsAttention: false })] }],
    timers: { now: () => now, every: () => ({ stop: () => undefined }) },
    deliver: (brief, room) => deliverProactiveWatcherBrief({ dataRoot, room, body: brief, now: () => now }),
  });
  const check = await service.checkNow();
  assert.equal(check.checked, true);
  assert.equal(check.sent, false);
  assert.equal(check.reason, "nothing-needs-attention");
  assert.equal((await readTeamBoard(dir)).messages.get("#briefs")?.length ?? 0, 0);
  const saved = JSON.parse(await readFile(filePath, "utf8")) as ProactiveWatcherFile;
  assert.equal(saved.lastBriefDate, undefined);
  service.dispose();
});

test("a source failure is reported and does not stop a healthy source or send a partial brief", async (t) => {
  const { dataRoot, workspacePath, filePath, dir } = await fixture(t);
  const now = at(9, 30);
  await writeFile(filePath, JSON.stringify(fileFor(now, { room: { workspacePath, roomId: "room_1" } })));
  const service = createProactiveWatcherService({
    filePath,
    sources: [
      { id: "broken", label: "Broken", readItems: async () => { throw new Error("The source is unavailable."); } },
      { id: "mail", label: "Mail", readItems: async () => [item("m1", "Invoice due")] },
    ],
    timers: { now: () => now, every: () => ({ stop: () => undefined }) },
    deliver: (brief, room) => deliverProactiveWatcherBrief({ dataRoot, room, body: brief, now: () => now }),
  });
  const check = await service.checkNow();
  assert.equal(check.sent, true);
  assert.match(check.errors.join("\n"), /Broken: The source is unavailable\./u);
  assert.match((await readTeamBoard(dir)).messages.get("#briefs")?.[0]?.body ?? "", /Invoice due/u);
  service.dispose();
});

test("an exact action runs once on approve and not at all on decline", async (t) => {
  const { dataRoot, workspacePath, filePath } = await fixture(t);
  const now = at(9, 30);
  const pending = (id: string) => ({
    id,
    itemId: "m1",
    kind: "send" as const,
    summary: `Reply about invoice ${id}`,
    body: `Following up on invoice ${id}.`,
    origin: { workspaceKey: workspacePath, workspacePath, roomId: "room_1" },
    createdAt: now,
  });
  const file = fileFor(now, {
    room: { workspacePath, roomId: "room_1" },
    lastBriefDate: "2026-10-29",
    pendingActions: [pending("act_send1"), pending("act_send2")],
  });
  await writeFile(filePath, JSON.stringify(file));
  const executed: Array<{ summary: string; room: string }> = [];
  const service = createProactiveWatcherService({
    filePath,
    timers: { now: () => now, every: () => ({ stop: () => undefined }) },
    executeAction: async (action, context) => executed.push({ summary: action.summary, room: context.room.roomId }),
    deliver: (brief, room) => deliverProactiveWatcherBrief({ dataRoot, room, body: brief, now: () => now }),
  });
  const declined = await service.answerWatcherAction({ actionId: "act_send2", approve: false });
  assert.equal(declined.ok, true);
  assert.equal(declined.approved, false);
  assert.deepEqual(executed, []);
  const approved = await service.answerWatcherAction({ actionId: "act_send1", approve: true });
  assert.equal(approved.ok, true);
  assert.equal(approved.approved, true);
  assert.deepEqual(executed, [{ summary: "Reply about invoice act_send1", room: "room_1" }]);
  const again = await service.answerWatcherAction({ actionId: "act_send1", approve: true });
  assert.equal(again.ok, false);
  assert.match(again.message ?? "", /no longer pending/u);
  const saved = JSON.parse(await readFile(filePath, "utf8")) as ProactiveWatcherFile;
  assert.deepEqual(saved.pendingActions, []);
  service.dispose();
});

test("settings stay off until the user turns them on, and turning on needs topics", async (t) => {
  const { filePath } = await fixture(t);
  const now = at(10);
  const service = createProactiveWatcherService({
    filePath,
    sources: [{ id: "mail", label: "Mail", readItems: async () => [item("m1", "Invoice due")] }],
    timers: { now: () => now, every: () => ({ stop: () => undefined }) },
  });
  assert.equal((await service.getWatcher()).file, null);
  await assert.rejects(service.updateWatcher({ enabled: true, intervalHours: 6 }), /at least one topic/u);
  const view = await service.updateWatcher({ enabled: true, topics: ["invoice"], intervalHours: 4, morningHour: 8, room: null });
  assert.equal(view.file?.enabled, true);
  assert.equal(view.file?.intervalHours, 4);
  assert.equal(view.file?.morningHour, 8);
  assert.deepEqual(view.file?.topics, ["invoice"]);
  const check = await service.checkNow();
  assert.equal(check.checked, true);
  assert.equal(check.sent, false);
  assert.match(check.reason ?? "", /Choose a Work chat room/u);
  service.dispose();
});

test("persists in_flight before dispatch, rolls back definite pre-send errors, blocks retry on uncertain or post-send persistence failure, and recovers safely after restart", async (t) => {
  const { root, dataRoot, workspacePath, dir } = await fixture(t);
  const stateDir = join(root, "state");
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(async () => {
    await chmod(stateDir, 0o700).catch(() => undefined);
  });
  const filePath = join(stateDir, "proactive-watcher.json");
  const now = at(9, 45);
  const origin = { workspaceKey: workspacePath, workspacePath, roomId: "room_1" };

  const makeAction = (id: string) => ({
    id,
    itemId: `item-${id}`,
    kind: "send" as const,
    summary: `Send reminder ${id}`,
    body: `Body for ${id}`,
    origin,
    target: { type: "room" as const, roomId: "room_1" },
    createdAt: now,
  });

  await writeFile(
    filePath,
    JSON.stringify(
      fileFor(now, {
        room: { workspacePath, roomId: "room_1" },
        topics: ["invoice", "preserve-me"],
        pendingActions: [makeAction("act_retryable"), makeAction("act_uncertain"), makeAction("act_postfail")],
      }),
    ),
  );

  const diskStatesDuringSend: string[] = [];
  let attempts = { act_retryable: 0, act_uncertain: 0, act_postfail: 0 };
  let failRetryablePreSend = true;

  const createWatcher = () =>
    createProactiveWatcherService({
      filePath,
      timers: { now: () => now, every: () => ({ stop: () => undefined }) },
      deliver: (brief, room, context) =>
        deliverProactiveWatcherBrief({
          dataRoot,
          room,
          body: brief,
          ...(context?.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
          now: () => now,
        }),
      executeAction: async (action, context) => {
        const onDisk = JSON.parse(await readFile(filePath, "utf8")) as ProactiveWatcherFile;
        const current = onDisk.pendingActions.find((entry) => entry.id === action.id);
        diskStatesDuringSend.push(`${action.id}:${current?.dispatch?.state ?? "none"}:${context.idempotencyKey}`);
        attempts[action.id as keyof typeof attempts] += 1;

        if (action.id === "act_retryable" && failRetryablePreSend) {
          throw new ProactiveWatcherActionError("Work offline is on, so nothing was sent.", { outcomeUncertain: false });
        }
        if (action.id === "act_uncertain") {
          throw new ProactiveWatcherActionError("Socket closed after request body was written.", { outcomeUncertain: true });
        }
        if (action.id === "act_postfail") {
          // Simulate persistence failure AFTER the external send already succeeded.
          await chmod(stateDir, 0o500);
        }
      },
    });

  const service = createWatcher();

  // 1a. Pre-send persistence failure: if in_flight cannot be persisted, executeAction is never invoked.
  await chmod(stateDir, 0o500);
  await assert.rejects(service.answerWatcherAction({ actionId: "act_retryable", approve: true }));
  await chmod(stateDir, 0o700);
  assert.equal(attempts.act_retryable, 0, "executeAction must never run when pre-send state write fails");

  // 1b. Definite pre-send failure records in_flight before calling executeAction, then rolls back dispatch so retry works.
  const firstTry = await service.answerWatcherAction({ actionId: "act_retryable", approve: true });
  assert.equal(firstTry.ok, false);
  assert.match(firstTry.message ?? "", /Work offline/u);
  assert.equal(attempts.act_retryable, 1);
  const afterRollback = JSON.parse(await readFile(filePath, "utf8")) as ProactiveWatcherFile;
  assert.equal(afterRollback.pendingActions.find((entry) => entry.id === "act_retryable")?.dispatch, undefined);

  failRetryablePreSend = false;
  const secondTry = await service.answerWatcherAction({ actionId: "act_retryable", approve: true });
  assert.equal(secondTry.ok, true);
  assert.equal(secondTry.approved, true);
  assert.equal(attempts.act_retryable, 2);
  assert.ok(diskStatesDuringSend.includes("act_retryable:in_flight:pw-action:act_retryable"));

  // 2. Ambiguous provider failure persists uncertain and refuses blind retry.
  const uncertainTry = await service.answerWatcherAction({ actionId: "act_uncertain", approve: true });
  assert.equal(uncertainTry.ok, false);
  assert.match(uncertainTry.message ?? "", /automatic retry is blocked/u);
  assert.equal(attempts.act_uncertain, 1);

  const afterUncertain = JSON.parse(await readFile(filePath, "utf8")) as ProactiveWatcherFile;
  assert.equal(afterUncertain.pendingActions.find((entry) => entry.id === "act_uncertain")?.dispatch?.state, "uncertain");

  const blindRetry = await service.answerWatcherAction({ actionId: "act_uncertain", approve: true });
  assert.equal(blindRetry.ok, false);
  assert.equal(attempts.act_uncertain, 1, "blind retry after uncertain outcome must never re-send");

  // 3. Post-send persistence failure: send ran once, completion write failed -> retry is blocked in-process AND after restart.
  const postFailResult = await service.answerWatcherAction({ actionId: "act_postfail", approve: true });
  await chmod(stateDir, 0o700);
  assert.equal(postFailResult.ok, false);
  assert.match(postFailResult.message ?? "", /file could not be updated; automatic retry is blocked/u);
  assert.equal(attempts.act_postfail, 1);

  // Before in-process retry, simulate an immediate process restart where only the pre-send `in_flight` record survived on disk.
  const rawAfterPostFail = JSON.parse(await readFile(filePath, "utf8")) as ProactiveWatcherFile;
  assert.equal(rawAfterPostFail.pendingActions.find((entry) => entry.id === "act_postfail")?.dispatch?.state, "in_flight");
  service.dispose();

  const restarted = createWatcher();
  const restartedView = await restarted.getWatcher();
  assert.equal(restartedView.actionStatuses?.act_postfail?.canApprove, false);
  assert.match(restartedView.actionStatuses?.act_postfail?.warning ?? "", /automatic retry is blocked/u);

  const retryAfterRestart = await restarted.answerWatcherAction({ actionId: "act_postfail", approve: true });
  assert.equal(retryAfterRestart.ok, false);
  assert.equal(attempts.act_postfail, 1, "restart after post-send persistence failure or crash must never re-send");

  // Decline clears uncertain actions cleanly while preserving all user settings.
  assert.equal((await restarted.answerWatcherAction({ actionId: "act_uncertain", approve: false })).ok, true);
  assert.equal((await restarted.answerWatcherAction({ actionId: "act_postfail", approve: false })).ok, true);
  const settled = JSON.parse(await readFile(filePath, "utf8")) as ProactiveWatcherFile;
  assert.deepEqual(settled.pendingActions, []);
  assert.deepEqual(settled.topics, ["invoice", "preserve-me"]);
  restarted.dispose();

  // 4. Work chat room brief and action deliveries deduplicate deterministically by idempotencyKey.
  await deliverProactiveWatcherBrief({
    dataRoot,
    room: { workspacePath, roomId: "room_1" },
    body: "Morning brief dedup check",
    idempotencyKey: "pw-brief:test:room_1:2026-10-29",
    now: () => now,
  });
  await deliverProactiveWatcherBrief({
    dataRoot,
    room: { workspacePath, roomId: "room_1" },
    body: "Morning brief dedup check",
    idempotencyKey: "pw-brief:test:room_1:2026-10-29",
    now: () => now + 1_000,
  });
  await deliverProactiveWatcherAction({
    dataRoot,
    room: { workspacePath, roomId: "room_1" },
    body: "Approved room message dedup check",
    idempotencyKey: "pw-action:act_room_dedup",
    now: () => now + 2_000,
  });
  await deliverProactiveWatcherAction({
    dataRoot,
    room: { workspacePath, roomId: "room_1" },
    body: "Approved room message dedup check",
    idempotencyKey: "pw-action:act_room_dedup",
    now: () => now + 3_000,
  });
  const roomMessages = (await readTeamBoard(dir)).messages.get("#briefs") ?? [];
  assert.equal(roomMessages.filter((entry) => entry.body === "Morning brief dedup check").length, 1);
  assert.equal(roomMessages.filter((entry) => entry.body === "Approved room message dedup check").length, 1);
});

test("concurrent approvals on the same instance and across two service instances execute at most once", async (t) => {
  const { workspacePath, filePath } = await fixture(t);
  const now = at(10, 30);
  const origin = { workspaceKey: workspacePath, workspacePath, roomId: "room_1" };
  const makeAction = (id: string) => ({
    id,
    itemId: id,
    kind: "send" as const,
    summary: `Concurrent send ${id}`,
    body: `Hello ${id}`,
    origin,
    target: { type: "room" as const, roomId: "room_1" },
    createdAt: now,
  });

  await writeFile(
    filePath,
    JSON.stringify(
      fileFor(now, {
        room: { workspacePath, roomId: "room_1" },
        pendingActions: [makeAction("act_same_instance"), makeAction("act_cross_instance")],
      }),
    ),
  );

  let sameCount = 0;
  let crossCount = 0;
  let markCrossStarted!: () => void;
  const crossStarted = new Promise<void>((resolve) => {
    markCrossStarted = resolve;
  });
  let releaseCrossSend!: () => void;
  const crossGate = new Promise<void>((resolve) => {
    releaseCrossSend = resolve;
  });

  const makeService = () =>
    createProactiveWatcherService({
      filePath,
      timers: { now: () => now, every: () => ({ stop: () => undefined }) },
      executeAction: async (action) => {
        if (action.id === "act_same_instance") {
          sameCount += 1;
          await new Promise((resolve) => setTimeout(resolve, 25));
          return;
        }
        crossCount += 1;
        markCrossStarted();
        await crossGate;
      },
    });

  const serviceA = makeService();
  const serviceB = makeService();

  // Same-instance concurrent approvals
  const sameOutcomes = await Promise.all([
    serviceA.answerWatcherAction({ actionId: "act_same_instance", approve: true }),
    serviceA.answerWatcherAction({ actionId: "act_same_instance", approve: true }),
    serviceA.answerWatcherAction({ actionId: "act_same_instance", approve: true }),
  ]);
  assert.equal(sameCount, 1);
  assert.equal(sameOutcomes.filter((entry) => entry.ok && entry.approved).length, 1);
  assert.equal(sameOutcomes.filter((entry) => !entry.ok).length, 2);

  // Cross-instance concurrent approvals while serviceA is mid-flight
  const inFlightPromise = serviceA.answerWatcherAction({ actionId: "act_cross_instance", approve: true });
  await crossStarted;
  const competingResult = await serviceB.answerWatcherAction({ actionId: "act_cross_instance", approve: true });
  assert.equal(competingResult.ok, false);
  assert.match(competingResult.message ?? "", /already being sent/u);

  const competingDecline = await serviceB.answerWatcherAction({ actionId: "act_cross_instance", approve: false });
  assert.equal(competingDecline.ok, false);
  assert.match(competingDecline.message ?? "", /currently being sent/u);

  releaseCrossSend();
  const winnerResult = await inFlightPromise;
  assert.equal(winnerResult.ok, true);
  assert.equal(winnerResult.approved, true);
  assert.equal(crossCount, 1);

  serviceA.dispose();
  serviceB.dispose();
});

test("live-PID file lock is never stolen on age while dead-PID lock is reclaimed", async (t) => {
  const { workspacePath, filePath } = await fixture(t);
  const now = at(10);
  await writeFile(filePath, JSON.stringify(fileFor(now, { room: { workspacePath, roomId: "room_1" } })), { mode: 0o600 });

  // Spawn a real live OS process holding an aged lock (>15 minutes old) on filePath.
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 10_000)"], { stdio: "ignore" });
  t.after(() => {
    try {
      holder.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  });
  assert.ok(holder.pid && holder.pid > 0);

  const lockDir = `${filePath}.lock`;
  await mkdir(lockDir, { mode: 0o700 });
  const ownerFile = join(lockDir, `owner-${holder.pid}-old.json`);
  await writeFile(
    ownerFile,
    `${JSON.stringify({ pid: holder.pid, createdAt: Date.now() - 15 * 60_000, token: `${holder.pid}-old` })}\n`,
    { mode: 0o600 },
  );

  const service = createProactiveWatcherService({
    filePath,
    lockMaxWaitMs: 120,
    timers: { now: () => now, every: () => ({ stop: () => undefined }) },
  });
  t.after(() => service.dispose());

  // Even though createdAt is 15 minutes old, holder.pid is alive so the lock MUST NOT be stolen!
  await assert.rejects(
    () => service.updateWatcher({ intervalHours: 4 }),
    /The proactive watcher state file is busy/u,
  );
  const stillHeld = JSON.parse(await readFile(ownerFile, "utf8")) as { pid: number };
  assert.equal(stillHeld.pid, holder.pid);
  const unchangedOnDisk = JSON.parse(await readFile(filePath, "utf8")) as ProactiveWatcherFile;
  assert.equal(unchangedOnDisk.intervalHours, 6);

  // Once the holder process terminates, its abandoned lock IS reclaimed cleanly.
  const exited = new Promise<void>((resolveExit) => holder.once("exit", () => resolveExit()));
  holder.kill("SIGKILL");
  await exited;

  const updated = await service.updateWatcher({ intervalHours: 4 });
  assert.equal(updated.file?.intervalHours, 4);
});

test("slow source check neither blocks nor overwrites concurrent approvals, declines, or settings edits", async (t) => {
  const { dataRoot, workspacePath, filePath } = await fixture(t);
  let clock = at(10);
  const origin = { workspaceKey: workspacePath, workspacePath, roomId: "room_1" };
  await writeFile(
    filePath,
    JSON.stringify(
      fileFor(clock - 8 * 3_600_000, {
        lastCheckAt: clock - 8 * 3_600_000,
        room: { workspacePath, roomId: "room_1" },
        topics: ["invoice"],
        pendingActions: [
          {
            id: "act_concurrent_approve",
            itemId: "item_existing_approve",
            kind: "send",
            summary: "Send existing invoice ack",
            body: "Existing invoice acknowledged.",
            origin,
            target: { type: "room", roomId: "room_1" },
            createdAt: clock - 3_600_000,
          },
          {
            id: "act_concurrent_decline",
            itemId: "item_existing_decline",
            kind: "send",
            summary: "Decline stale draft",
            body: "Do not send.",
            origin,
            target: { type: "room", roomId: "room_1" },
            createdAt: clock - 3_600_000,
          },
        ],
      }),
    ),
    { mode: 0o600 },
  );

  let notifyReadEntered!: () => void;
  const readEntered = new Promise<void>((resolve) => {
    notifyReadEntered = resolve;
  });
  let releaseRead!: () => void;
  const readGate = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });

  const slowSource: ProactiveWatcherSource = {
    id: "slow-mail",
    label: "Slow Mail",
    async readItems() {
      notifyReadEntered();
      await readGate;
      return [
        // Re-emitting the item that was approved mid-check must NOT resurrect it!
        {
          id: "item_existing_approve",
          source: "Mail",
          title: "Invoice #91",
          summary: "Already approved while check ran.",
          occurredAt: clock - 60_000,
          needsAttention: true,
          priority: 2,
          action: {
            kind: "send",
            summary: "Send existing invoice ack",
            body: "Existing invoice acknowledged.",
          },
        },
        // New item matching the newly added topic ("renewal")!
        {
          id: "item_new_renewal",
          source: "Mail",
          title: "Annual renewal quote ready",
          summary: "Renewal needs confirmation today.",
          occurredAt: clock - 30_000,
          needsAttention: true,
          priority: 3,
          action: {
            kind: "send",
            summary: "Confirm renewal receipt",
            body: "Received the renewal quote.",
          },
        },
      ];
    },
  };
  const noisySource: ProactiveWatcherSource = {
    id: "noisy-src",
    label: "Noisy Source",
    async readItems() {
      await readGate;
      return [
        {
          id: "item_noisy_disabled",
          source: "Noisy",
          title: "Invoice spam from noisy source",
          summary: "Disabled while check was running.",
          occurredAt: clock - 20_000,
          needsAttention: true,
          priority: 3,
        },
      ];
    },
  };

  const approvedIds: string[] = [];
  const service = createProactiveWatcherService({
    filePath,
    sources: [slowSource, noisySource],
    timers: { now: () => clock, every: () => ({ stop: () => undefined }) },
    deliver: (brief, room, context) =>
      deliverProactiveWatcherBrief({
        dataRoot,
        room,
        body: brief,
        ...(context?.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
        now: () => clock,
      }),
    executeAction: async (action, context) => {
      approvedIds.push(action.id);
      await deliverProactiveWatcherAction({
        dataRoot,
        room: context.room,
        body: action.body!,
        idempotencyKey: context.idempotencyKey,
        now: () => clock,
      });
    },
  });
  t.after(() => service.dispose());

  const checkPromise = service.checkNow();
  await readEntered;

  // While slowSource.readItems is still suspended, approvals and settings updates complete immediately!
  const approveRes = await service.answerWatcherAction({ actionId: "act_concurrent_approve", approve: true });
  assert.deepEqual(approveRes, { ok: true, approved: true });
  assert.deepEqual(approvedIds, ["act_concurrent_approve"]);

  const declineRes = await service.answerWatcherAction({ actionId: "act_concurrent_decline", approve: false });
  assert.deepEqual(declineRes, { ok: true, approved: false });

  clock += 1_000;
  const updatedView = await service.updateWatcher({
    intervalHours: 2,
    morningHour: 8,
    topics: ["invoice", "renewal"],
    disabledSources: ["noisy-src"],
  });
  assert.equal(updatedView.file?.intervalHours, 2);
  assert.deepEqual(updatedView.file?.pendingActions, []);

  // Now let the slow check complete and verify nothing was overwritten or resurrected!
  clock += 1_000;
  releaseRead();
  const checkRes = await checkPromise;
  assert.equal(checkRes.checked, true, checkRes.reason);
  assert.equal(checkRes.sent, true, checkRes.reason);
  assert.deepEqual(checkRes.itemIds, ["item_new_renewal"]);

  const finalState = (await service.getWatcher()).file!;
  assert.equal(finalState.intervalHours, 2);
  assert.equal(finalState.morningHour, 8);
  assert.deepEqual(finalState.topics, ["invoice", "renewal"]);
  assert.deepEqual(finalState.disabledSources, ["noisy-src"]);
  assert.deepEqual(
    finalState.pendingActions.map((entry) => entry.itemId),
    ["item_new_renewal"],
  );

  // Turning off the watcher mid-check aborts delivery and preserves enabled: false.
  let notifySecondRead!: () => void;
  const secondReadEntered = new Promise<void>((resolve) => {
    notifySecondRead = resolve;
  });
  let releaseSecondRead!: () => void;
  const secondReadGate = new Promise<void>((resolve) => {
    releaseSecondRead = resolve;
  });
  const toggleService = createProactiveWatcherService({
    filePath,
    sources: [
      {
        id: "slow-2",
        label: "Slow 2",
        async readItems() {
          notifySecondRead();
          await secondReadGate;
          return [];
        },
      },
    ],
    timers: { now: () => clock + 86_400_000, every: () => ({ stop: () => undefined }) },
  });
  t.after(() => toggleService.dispose());
  const secondCheck = toggleService.checkNow();
  await secondReadEntered;
  await toggleService.updateWatcher({ enabled: false });
  releaseSecondRead();
  const secondOutcome = await secondCheck;
  assert.equal(secondOutcome.checked, false);
  assert.equal(secondOutcome.reason, "off");
  assert.equal((await toggleService.getWatcher()).file?.enabled, false);
});

test("cross-process active dispatch lease prevents false uncertain recovery and survives completion race, while crashed child recovers to uncertain", async (t) => {
  const { workspacePath, filePath } = await fixture(t);
  const now = at(10);
  const origin = { workspaceKey: workspacePath, workspacePath, roomId: "room_1" };
  await writeFile(
    filePath,
    JSON.stringify(
      fileFor(now, {
        room: { workspacePath, roomId: "room_1" },
        pendingActions: [
          {
            id: "act_child_live",
            itemId: "item_child_live",
            kind: "send",
            summary: "Send from child process A",
            body: "Live child dispatch.",
            origin,
            target: { type: "room", roomId: "room_1" },
            createdAt: now,
          },
          {
            id: "act_child_crash",
            itemId: "item_child_crash",
            kind: "send",
            summary: "Send from crashing child process B",
            body: "Crashing child dispatch.",
            origin,
            target: { type: "room", roomId: "room_1" },
            createdAt: now,
          },
        ],
      }),
    ),
    { mode: 0o600 },
  );

  const serviceUrl = new URL("../src/proactive-watcher/proactiveWatcherService.ts", import.meta.url).href;
  const workerScript = `
    import { createProactiveWatcherService } from ${JSON.stringify(serviceUrl)};
    const [filePath, actionId] = process.argv.slice(1);
    const svc = createProactiveWatcherService({
      filePath,
      timers: { now: () => ${now}, every: () => ({ stop: () => undefined }) },
      executeAction: async () => {
        process.stdout.write("STARTED\\n");
        await new Promise((resolve) => {
          process.stdin.once("data", () => {
            process.stdin.pause();
            resolve(undefined);
          });
        });
      },
    });
    const res = await svc.answerWatcherAction({ actionId, approve: true });
    process.stdout.write("RESULT:" + JSON.stringify(res) + "\\n");
    svc.dispose();
  `;

  const spawnWorker = (actionId: string) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", workerScript, filePath, actionId], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    t.after(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    });
    const waitStarted = new Promise<void>((resolveStart, rejectStart) => {
      let buf = "";
      let errBuf = "";
      child.stderr.on("data", (chunk) => {
        errBuf += String(chunk);
      });
      child.stdout.on("data", (chunk) => {
        buf += String(chunk);
        if (buf.includes("STARTED\n")) resolveStart();
      });
      child.once("exit", (code, sig) => {
        if (!buf.includes("STARTED\n")) {
          rejectStart(new Error(`Worker exited before STARTED (code=${code}, sig=${sig}): ${errBuf}`));
        }
      });
    });
    return { child, waitStarted };
  };

  const parent = createProactiveWatcherService({
    filePath,
    timers: { now: () => now + 50, every: () => ({ stop: () => undefined }) },
    executeAction: async () => undefined,
  });
  t.after(() => parent.dispose());

  // 1. Live cross-process dispatch: parent sees active lease, never marks uncertain, refuses approve/decline, and never resurrects on race!
  const live = spawnWorker("act_child_live");
  await live.waitStarted;

  const duringLiveView = await parent.getWatcher();
  const inFlightEntry = duringLiveView.file?.pendingActions.find((entry) => entry.id === "act_child_live");
  assert.equal(inFlightEntry?.dispatch?.state, "in_flight", "active child lease must NOT be marked uncertain");
  assert.equal(inFlightEntry?.dispatch?.ownerPid, live.child.pid);
  assert.equal(duringLiveView.actionStatuses?.act_child_live?.canApprove, false);
  assert.match(duringLiveView.actionStatuses?.act_child_live?.warning ?? "", /currently being sent/u);

  const dupApprove = await parent.answerWatcherAction({ actionId: "act_child_live", approve: true });
  assert.equal(dupApprove.ok, false);
  assert.match(dupApprove.message ?? "", /already being sent/u);

  const dupDecline = await parent.answerWatcherAction({ actionId: "act_child_live", approve: false });
  assert.equal(dupDecline.ok, false);
  assert.match(dupDecline.message ?? "", /currently being sent/u);

  // Release child completion while concurrently polling parent.getWatcher() to exercise the completion vs recovery race!
  const liveExit = new Promise<number | null>((resolveExit) => live.child.once("exit", (code) => resolveExit(code)));
  live.child.stdin.end("go\n");
  await Promise.all([
    liveExit,
    parent.getWatcher(),
    parent.getWatcher(),
    parent.getWatcher(),
  ]);
  assert.equal(await liveExit, 0);

  const afterLiveDone = await parent.getWatcher();
  assert.equal(
    afterLiveDone.file?.pendingActions.some((entry) => entry.id === "act_child_live"),
    false,
    "completed cross-process action must never be resurrected by concurrent recovery",
  );

  // 2. Crashed cross-process dispatch (SIGKILL): parent reconciles orphaned in_flight -> uncertain under lock!
  const crash = spawnWorker("act_child_crash");
  await crash.waitStarted;
  const crashExit = new Promise<void>((resolveExit) => crash.child.once("exit", () => resolveExit()));
  crash.child.kill("SIGKILL");
  await crashExit;

  const afterCrashView = await parent.getWatcher();
  const crashedEntry = afterCrashView.file?.pendingActions.find((entry) => entry.id === "act_child_crash");
  assert.equal(crashedEntry?.dispatch?.state, "uncertain");
  assert.equal(afterCrashView.actionStatuses?.act_child_crash?.canApprove, false);

  const retryAfterCrash = await parent.answerWatcherAction({ actionId: "act_child_crash", approve: true });
  assert.equal(retryAfterCrash.ok, false);
  assert.match(retryAfterCrash.message ?? "", /automatic retry is blocked/u);

  const declinedCrash = await parent.answerWatcherAction({ actionId: "act_child_crash", approve: false });
  assert.deepEqual(declinedCrash, { ok: true, approved: false });
  assert.deepEqual((await parent.getWatcher()).file?.pendingActions, []);
});

test("maximum-length uncertain dispatch error persists via validated store.write, reloads cleanly on restart, and clears on Decline", async (t) => {
  const { workspacePath, filePath } = await fixture(t);
  const now = at(10);
  const origin = { workspaceKey: workspacePath, workspacePath, roomId: "room_1" };
  const initialFile = fileFor(now, {
    room: { workspacePath, roomId: "room_1" },
    pendingActions: [
      {
        id: "act_max_err",
        itemId: "item_max_err",
        kind: "send",
        summary: "Send invoice update",
        body: "Invoice update body.",
        origin,
        target: { type: "room", roomId: "room_1" },
        createdAt: now,
      },
    ],
  });
  await writeFile(filePath, JSON.stringify(initialFile), { mode: 0o600 });

  // Direct store.write rejects invalid schema payloads before touching disk.
  const directStore = createProactiveWatcherStateStore({ filePath, now: () => now });
  await assert.rejects(() =>
    directStore.write({
      ...initialFile,
      intervalHours: 999_999,
    }),
  );
  const intactAfterReject = JSON.parse(await readFile(filePath, "utf8")) as ProactiveWatcherFile;
  assert.equal(intactAfterReject.intervalHours, 6);

  // Trigger an uncertain error with >4,000 characters plus newlines and control bytes.
  const service1 = createProactiveWatcherService({
    filePath,
    timers: { now: () => now, every: () => ({ stop: () => undefined }) },
    executeAction: async () => {
      throw new ProactiveWatcherActionError(`Upstream 502\r\n\u0007${"X".repeat(4_000)}`, { outcomeUncertain: true });
    },
  });
  const failed = await service1.answerWatcherAction({ actionId: "act_max_err", approve: true });
  assert.equal(failed.ok, false);
  assert.equal(failed.message?.length, 1_000);
  service1.dispose();

  const onDisk = JSON.parse(await readFile(filePath, "utf8")) as ProactiveWatcherFile;
  assert.equal(onDisk.pendingActions[0]?.dispatch?.state, "uncertain");
  assert.equal(onDisk.pendingActions[0]?.dispatch?.error?.length, 1_000);
  assert.ok(onDisk.pendingActions[0]?.dispatch?.error?.endsWith("Check the destination and click Decline to clear it."));

  // Restart with a brand-new service instance: reloads cleanly with zero file schema errors, blocks Approve, allows Decline!
  const service2 = createProactiveWatcherService({
    filePath,
    timers: { now: () => now + 100, every: () => ({ stop: () => undefined }) },
    deliver: async () => undefined,
    executeAction: async () => undefined,
  });
  t.after(() => service2.dispose());

  const reloaded = await service2.getWatcher();
  assert.equal(reloaded.error, undefined);
  assert.equal(reloaded.actionStatuses?.act_max_err?.canApprove, false);
  assert.equal(reloaded.actionStatuses?.act_max_err?.warning?.length, 1_000);

  const blockedApprove = await service2.answerWatcherAction({ actionId: "act_max_err", approve: true });
  assert.equal(blockedApprove.ok, false);

  const cleared = await service2.answerWatcherAction({ actionId: "act_max_err", approve: false });
  assert.deepEqual(cleared, { ok: true, approved: false });
  assert.deepEqual((await service2.getWatcher()).file?.pendingActions, []);
});

test("concurrent checks across separate Host instances and OS processes brief once and never resurrect completed actions", async (t) => {
  const { workspacePath, filePath } = await fixture(t);
  const now = at(9, 30);
  await writeFile(
    filePath,
    JSON.stringify(
      fileFor(now, {
        lastCheckAt: now - 7 * 3_600_000,
        room: { workspacePath, roomId: "room_1" },
      }),
    ),
    { mode: 0o600 },
  );

  const sharedItems: ProactiveWatcherSourceItem[] = [
    item("m_race_1", "Invoice from Acme is due today", {
      summary: "Acme invoice INV-900 requires confirmation.",
      action: {
        kind: "send",
        summary: "Confirm Acme invoice INV-900",
        body: "Confirmed INV-900.",
        target: { type: "room", roomId: "room_1" },
      },
    }),
  ];

  // Part 1: Host A enters deliver(); while Host A is delivering, separate Host B runs checkNow().
  // Without durable cross-process check coordination + answeredActionIds, Host B also enters deliver()
  // and after Host A commits + user approves & sends act_1, slow Host B's post-deliver commit resurrects act_1!
  let hostADelivering!: () => void;
  const waitHostADelivering = new Promise<void>((r) => { hostADelivering = r; });
  let releaseHostADeliver!: () => void;
  const gateHostADeliver = new Promise<void>((r) => { releaseHostADeliver = r; });

  let hostBDelivering!: () => void;
  const waitHostBDelivering = new Promise<void>((r) => { hostBDelivering = r; });
  let releaseHostBDeliver!: () => void;
  const gateHostBDeliver = new Promise<void>((r) => { releaseHostBDeliver = r; });

  const deliveredBy: string[] = [];
  const executedIds: string[] = [];

  const hostA = createProactiveWatcherService({
    filePath,
    sources: [{ id: "mail", label: "Mail", readItems: async () => sharedItems }],
    timers: { now: () => now, every: () => ({ stop: () => undefined }) },
    deliver: async () => {
      deliveredBy.push("A");
      hostADelivering();
      await gateHostADeliver;
    },
    executeAction: async (action) => {
      executedIds.push(action.id);
    },
  });
  const hostB = createProactiveWatcherService({
    filePath,
    sources: [{ id: "mail", label: "Mail", readItems: async () => sharedItems }],
    timers: { now: () => now + 10, every: () => ({ stop: () => undefined }) },
    deliver: async () => {
      deliveredBy.push("B");
      hostBDelivering();
      await gateHostBDeliver;
    },
    executeAction: async (action) => {
      executedIds.push(action.id);
    },
  });
  t.after(() => {
    releaseHostADeliver();
    releaseHostBDeliver();
    hostA.dispose();
    hostB.dispose();
  });

  const checkAPromise = hostA.checkNow();
  const aState = await Promise.race([
    checkAPromise.then((res) => ({ kind: "done" as const, res })),
    waitHostADelivering.then(() => ({ kind: "delivering" as const })),
  ]);
  if (aState.kind === "done") {
    assert.fail(`hostA.checkNow() returned without calling deliver: ${JSON.stringify(aState.res)}`);
  }

  // Start Host B while Host A is inside deliver(). Either Host B backs off immediately (repaired)
  // or enters deliver() concurrently (unrepaired bug).
  const checkBPromise = hostB.checkNow();
  const bState = await Promise.race([
    checkBPromise.then((res) => ({ kind: "done" as const, res })),
    waitHostBDelivering.then(() => ({ kind: "delivering" as const })),
  ]);

  // Let Host A finish deliver & commit, then approve & execute the action on Host A!
  releaseHostADeliver();
  const checkA = await checkAPromise;
  assert.equal(checkA.sent, true, checkA.reason);
  const viewAfterA = await hostA.getWatcher();
  const actionId = viewAfterA.file?.pendingActions[0]?.id;
  assert.ok(actionId);

  const approvedOnA = await hostA.answerWatcherAction({ actionId, approve: true });
  assert.deepEqual(approvedOnA, { ok: true, approved: true });
  assert.equal(executedIds.length, 1);
  assert.deepEqual((await hostA.getWatcher()).file?.pendingActions, []);

  // Release Host B if it entered deliver() and inspect final state.
  releaseHostBDeliver();
  const checkB = bState.kind === "done" ? bState.res : await checkBPromise;
  assert.deepEqual(
    (await hostA.getWatcher()).file?.pendingActions,
    [],
    "slow concurrent Host B must never resurrect an already-completed action",
  );
  assert.equal(checkB.sent, false, "concurrent Host B must not send a duplicate morning brief");
  assert.deepEqual(deliveredBy, ["A"], "exact-once brief delivery across concurrent Host instances");
  const secondApprove = await hostB.answerWatcherAction({ actionId, approve: true });
  assert.equal(secondApprove.ok, false, "resurrected duplicate execution must be impossible");
  assert.equal(executedIds.length, 1, "exact-once action execution");
  assert.ok(
    (await hostA.getWatcher()).file?.answeredActionIds?.includes(actionId),
    "completed action ID is durably recorded in answeredActionIds",
  );

  // Part 2: Two separate OS processes entering checkNow() while child holds active brief lease during slow deliver.
  const { workspacePath: wp2, filePath: fp2 } = await fixture(t);
  const day2 = at(9, 45);
  await writeFile(
    fp2,
    JSON.stringify(
      fileFor(day2, {
        lastCheckAt: day2 - 7 * 3_600_000,
        room: { workspacePath: wp2, roomId: "room_1" },
      }),
    ),
    { mode: 0o600 },
  );
  const svcModuleUrl = new URL("../src/proactive-watcher/proactiveWatcherService.ts", import.meta.url).href;
  const childCheckScript = [
    `import { createProactiveWatcherService } from ${JSON.stringify(svcModuleUrl)};`,
    `const [fp, wp, tsStr] = process.argv.slice(1);`,
    `const ts = Number(tsStr);`,
    `const svc = createProactiveWatcherService({`,
    `  filePath: fp,`,
    `  sources: [{ id: "mail", label: "Mail", readItems: async () => [{`,
    `    id: "m_proc_1", source: "Mail", title: "Release blocker due today", summary: "Blocker.",`,
    `    occurredAt: ts - 60000, needsAttention: true, priority: 3,`,
    `    action: { kind: "send", summary: "Ack blocker", body: "Ack.", target: { type: "room", roomId: "room_1" } }`,
    `  }] }],`,
    `  timers: { now: () => ts, every: () => ({ stop: () => undefined }) },`,
    `  deliver: async () => {`,
    `    process.stdout.write("DELIVERING\\n");`,
    `    await new Promise((r) => process.stdin.once("data", () => { process.stdin.pause(); r(undefined); }));`,
    `  },`,
    `});`,
    `const res = await svc.checkNow();`,
    `process.stdout.write("CHECK_RES:" + JSON.stringify(res) + "\\n");`,
    `svc.dispose();`,
  ].join("\n");

  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", childCheckScript, fp2, wp2, String(day2)], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => {
    try { child.kill("SIGKILL"); } catch {}
  });
  await new Promise<void>((resolveDelivering, rejectDelivering) => {
    let out = "";
    let err = "";
    child.stderr.on("data", (c) => { err += String(c); });
    child.stdout.on("data", (c) => {
      out += String(c);
      if (out.includes("DELIVERING\n")) resolveDelivering();
    });
    child.once("exit", (code, sig) => {
      if (!out.includes("DELIVERING\n")) rejectDelivering(new Error(`Child exited early (${code}/${sig}): ${err}`));
    });
  });

  let parentDelivered = 0;
  const parentHost = createProactiveWatcherService({
    filePath: fp2,
    sources: [{ id: "mail", label: "Mail", readItems: async () => sharedItems }],
    timers: { now: () => day2 + 5, every: () => ({ stop: () => undefined }) },
    deliver: async () => { parentDelivered += 1; },
    executeAction: async () => undefined,
  });
  t.after(() => parentHost.dispose());

  const concurrentParentCheck = await parentHost.checkNow();
  assert.equal(concurrentParentCheck.sent, false, "parent OS process must not duplicate brief while child holds brief lease");
  assert.equal(parentDelivered, 0);

  const childDone = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
  child.stdin.end("go\n");
  assert.equal(await childDone, 0);
  assert.equal((await parentHost.getWatcher()).file?.pendingActions.length, 1);
});

test("service check at pendingActions capacity (20) preserves all in_flight and uncertain barriers on disk", async (t) => {
  const { workspacePath, filePath } = await fixture(t);
  const now = at(9, 30);
  const origin = { workspaceKey: workspacePath, workspacePath, roomId: "room_1" };
  const protectedEntries = Array.from({ length: 20 }, (_, idx) => ({
    id: `act_prot_${String(idx).padStart(2, "0")}`,
    itemId: `prot_item_${idx}`,
    kind: "send" as const,
    summary: `Protected action ${idx}`,
    body: `Body ${idx}`,
    origin,
    target: { type: "room" as const, roomId: "room_1" },
    dispatch: {
      state: "uncertain" as const,
      idempotencyKey: `idem_prot_${idx}`,
      startedAt: now - 10_000,
      updatedAt: now - 10_000,
      error: "Outcome uncertain; check destination.",
    },
    createdAt: now - 20_000 + idx,
  }));
  await writeFile(
    filePath,
    JSON.stringify(
      fileFor(now, {
        lastCheckAt: now - 7 * 3_600_000,
        room: { workspacePath, roomId: "room_1" },
        pendingActions: protectedEntries,
      }),
    ),
    { mode: 0o600 },
  );

  const service = createProactiveWatcherService({
    filePath,
    sources: [
      {
        id: "mail",
        label: "Mail",
        readItems: async () => [
          item("cap_new_1", "Invoice cap overflow due today", {
            summary: "Overflow invoice.",
            action: {
              kind: "send",
              summary: "Reply overflow",
              body: "Overflow body.",
              target: { type: "room", roomId: "room_1" },
            },
          }),
        ],
      },
    ],
    timers: { now: () => now, every: () => ({ stop: () => undefined }) },
    deliver: async () => undefined,
    executeAction: async () => undefined,
  });
  t.after(() => service.dispose());

  const checkRes = await service.checkNow();
  assert.equal(checkRes.sent, true, checkRes.reason);
  const view = await service.getWatcher();
  assert.equal(view.error, undefined);
  assert.equal(view.file?.pendingActions.length, 20);
  assert.deepEqual(
    view.file?.pendingActions.map((entry) => entry.id),
    protectedEntries.map((entry) => entry.id),
    "all 20 uncertain retry barriers must remain intact on disk",
  );
});


test("crash right after brief delivery followed by changed source data recovers brief A's exact items and actions instead of persisting B's", async (t) => {
  const { dataRoot, workspacePath, filePath, dir } = await fixture(t);
  const day1 = at(9, 30, 29);
  const day2 = at(9, 30, 30);
  await writeFile(
    filePath,
    JSON.stringify(
      fileFor(day1, {
        room: { workspacePath, roomId: "room_1" },
        lastCheckAt: day1 - 8 * 3_600_000,
      }),
    ),
    { mode: 0o600 },
  );

  // Child OS process evaluates brief A ("Invoice A-101 due today" + action A), commits brief A to the Work chat board,
  // and crashes immediately BEFORE proactive-watcher.json post-delivery state write can run!
  const crashScript = [
    "import { createProactiveWatcherService } from './packages/services/src/proactive-watcher/proactiveWatcherService.ts';",
    "import { deliverProactiveWatcherBrief } from './packages/services/src/proactive-watcher/proactiveWatcherDelivery.ts';",
    "const [fp, dr, wp, nowStr] = process.argv.slice(1);",
    "const now = Number(nowStr);",
    "const svc = createProactiveWatcherService({",
    "  filePath: fp,",
    "  sources: [{",
    "    id: 'mail',",
    "    label: 'Mail',",
    "    readItems: async () => [{",
    "      id: 'item_A',",
    "      source: 'Mail',",
    "      title: 'Invoice A-101 due today',",
    "      summary: 'Acme invoice A-101 needs reply.',",
    "      occurredAt: now - 3600000,",
    "      needsAttention: true,",
    "      priority: 3,",
    "      topics: ['invoice'],",
    "      action: {",
    "        kind: 'send',",
    "        summary: 'Reply to Acme about invoice A-101',",
    "        body: 'Paying invoice A-101 today.',",
    "        target: { type: 'room', roomId: 'room_1' },",
    "      },",
    "    }],",
    "  }],",
    "  timers: { now: () => now, every: () => ({ stop: () => undefined }) },",
    "  deliver: async (brief, room, context) => {",
    "    await deliverProactiveWatcherBrief({ dataRoot: dr, room, body: brief, ...(context?.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}), now: () => now });",
    "    process.exit(1);",
    "  },",
    "  executeAction: async () => undefined,",
    "});",
    "await svc.checkNow();",
  ].join("\n");

  const crashedExit = await new Promise<number | null>((resolveExit, rejectExit) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", crashScript, filePath, dataRoot, workspacePath, String(day1)],
      { cwd: TEST_CHECKOUT_ROOT, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.once("error", rejectExit);
    child.once("exit", (code) => {
      if (code !== 1) rejectExit(new Error(`Expected child crash exit 1, got ${code}: ${stderr}`));
      else resolveExit(code);
    });
  });
  assert.equal(crashedExit, 1);

  // Confirm brief A was durably committed to the Work chat room board before the crash:
  const boardAfterCrash = await readTeamBoard(dir);
  const briefMessagesAfterCrash = (boardAfterCrash.messages.get("#briefs") ?? []).filter((m) => m.from === "orvlet-rooms");
  assert.equal(briefMessagesAfterCrash.length, 1);
  assert.match(briefMessagesAfterCrash[0]!.body, /Invoice A-101 due today/);

  // Now source data changes completely to item_B ("Release B-999 failed" + action B)!
  let clock = day1 + 60_000;
  const restarted = createProactiveWatcherService({
    filePath,
    sources: [
      {
        id: "mail",
        label: "Mail",
        readItems: async () => [
          item("item_B", "Release B-999 failed today", {
            summary: "Nightly release B-999 failed.",
            topics: ["release"],
            action: {
              kind: "send",
              summary: "Post incident note for release B-999",
              body: "Investigating release B-999.",
              target: { type: "room", roomId: "room_1" },
            },
          }),
        ],
      },
    ],
    timers: { now: () => clock, every: () => ({ stop: () => undefined }) },
    deliver: (brief, room, context) =>
      deliverProactiveWatcherBrief({
        dataRoot,
        room,
        body: brief,
        ...(context?.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
        now: () => clock,
      }),
    executeAction: async () => undefined,
  });
  t.after(() => restarted.dispose());

  const retryCheck = await restarted.checkNow();
  assert.equal(retryCheck.checked, true);

  const boardAfterRestart = await readTeamBoard(dir);
  const briefMessagesAfterRestart = (boardAfterRestart.messages.get("#briefs") ?? []).filter((m) => m.from === "orvlet-rooms");
  assert.equal(briefMessagesAfterRestart.length, 1, "Work chat must still contain only the single delivered brief A");
  assert.match(briefMessagesAfterRestart[0]!.body, /Invoice A-101 due today/);

  const viewAfterRestart = await restarted.getWatcher();
  assert.equal(viewAfterRestart.error, undefined);
  assert.deepEqual(
    viewAfterRestart.file?.seenItemIds,
    ["item_A"],
    "persisted seenItemIds must match delivered brief A, never changed item_B",
  );
  assert.equal(viewAfterRestart.file?.pendingActions.length, 1);
  assert.equal(
    viewAfterRestart.file?.pendingActions[0]?.summary,
    "Reply to Acme about invoice A-101",
    "persisted pendingActions must match delivered brief A, never undelivered brief B",
  );

  // On the next morning (day 2), item_B is still unseen and now gets its own genuine brief!
  clock = day2;
  const nextMorningCheck = await restarted.checkNow();
  assert.equal(nextMorningCheck.sent, true);
  assert.deepEqual(nextMorningCheck.itemIds, ["item_B"]);
  const boardDay2 = await readTeamBoard(dir);
  const briefsDay2 = (boardDay2.messages.get("#briefs") ?? []).filter((m) => m.from === "orvlet-rooms");
  assert.equal(briefsDay2.length, 2);

  // Also prove next-day restart reconciliation via isBriefDelivered BEFORE any checkNow() runs:
  const day3 = at(9, 30, 31);
  const day4 = at(9, 30, 32);
  await writeFile(
    filePath,
    JSON.stringify({
      ...(await restarted.getWatcher()).file!,
      lastCheckAt: day3 - 8 * 3_600_000,
    }),
    { mode: 0o600 },
  );
  const crashedExitDay3 = await new Promise<number | null>((resolveExit, rejectExit) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", crashScript.replaceAll("item_A", "item_C").replaceAll("A-101", "C-303"), filePath, dataRoot, workspacePath, String(day3)],
      { cwd: TEST_CHECKOUT_ROOT, stdio: ["ignore", "pipe", "pipe"] },
    );
    child.once("error", rejectExit);
    child.once("exit", (code) => resolveExit(code));
  });
  assert.equal(crashedExitDay3, 1);

  const nextMorningHost = createProactiveWatcherService({
    filePath,
    sources: [{ id: "mail", label: "Mail", readItems: async () => [] }],
    timers: { now: () => day4, every: () => ({ stop: () => undefined }) },
    deliver: (brief, room, context) =>
      deliverProactiveWatcherBrief({
        dataRoot,
        room,
        body: brief,
        ...(context?.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
        now: () => day4,
      }),
    isBriefDelivered: (room, idempotencyKey) =>
      isProactiveWatcherBriefDelivered({ dataRoot, room, idempotencyKey }),
    executeAction: async () => undefined,
  });
  t.after(() => nextMorningHost.dispose());

  // Even before checkNow() runs on day 4, getWatcher() reconciles the committed room event for C-303!
  const reconciledBeforeCheck = await nextMorningHost.getWatcher();
  assert.ok(reconciledBeforeCheck.file?.seenItemIds.includes("item_C"), "committed room event recovers item_C across midnight");
  assert.ok(
    reconciledBeforeCheck.file?.pendingActions.some((a) => a.summary.includes("C-303")),
    "committed room event recovers C-303 pending action before next check",
  );
  assert.equal(reconciledBeforeCheck.file?.pendingBrief, undefined);
});

test("unreadable room board after committed brief A retains pendingBrief, blocks destructive reconciliation against changed source B, and recovers A on board restore", async (t) => {
  const { dataRoot, workspacePath, filePath, dir } = await fixture(t);
  const day1 = at(9, 30, 29);
  const day2 = at(9, 30, 30);
  await writeFile(
    filePath,
    JSON.stringify(
      fileFor(day1, {
        room: { workspacePath, roomId: "room_1" },
        lastCheckAt: day1 - 8 * 3_600_000,
      }),
    ),
    { mode: 0o600 },
  );

  const crashScript = [
    "import { createProactiveWatcherService } from './packages/services/src/proactive-watcher/proactiveWatcherService.ts';",
    "import { deliverProactiveWatcherBrief, isProactiveWatcherBriefDelivered } from './packages/services/src/proactive-watcher/proactiveWatcherDelivery.ts';",
    "const [fp, dr, _wp, nowStr] = process.argv.slice(1);",
    "const now = Number(nowStr);",
    "const svc = createProactiveWatcherService({",
    "  filePath: fp,",
    "  sources: [{",
    "    id: 'mail',",
    "    label: 'Mail',",
    "    readItems: async () => [{",
    "      id: 'item_A',",
    "      source: 'Mail',",
    "      title: 'Invoice A-404 due today',",
    "      summary: 'Acme invoice A-404 needs reply.',",
    "      occurredAt: now - 3600000,",
    "      needsAttention: true,",
    "      priority: 3,",
    "      topics: ['invoice'],",
    "      action: {",
    "        kind: 'send',",
    "        summary: 'Reply to Acme about invoice A-404',",
    "        body: 'Paying invoice A-404 today.',",
    "        target: { type: 'room', roomId: 'room_1' },",
    "      },",
    "    }],",
    "  }],",
    "  timers: { now: () => now, every: () => ({ stop: () => undefined }) },",
    "  deliver: async (brief, room, context) => {",
    "    await deliverProactiveWatcherBrief({ dataRoot: dr, room, body: brief, ...(context?.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}), now: () => now });",
    "    process.exit(1);",
    "  },",
    "  isBriefDelivered: (room, idempotencyKey) => isProactiveWatcherBriefDelivered({ dataRoot: dr, room, idempotencyKey }),",
    "  executeAction: async () => undefined,",
    "});",
    "await svc.checkNow();",
  ].join("\n");

  const crashedExit = await new Promise<number | null>((resolveExit, rejectExit) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", crashScript, filePath, dataRoot, workspacePath, String(day1)],
      { cwd: TEST_CHECKOUT_ROOT, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("error", rejectExit);
    child.once("exit", (code) => {
      if (code !== 1) rejectExit(new Error(`Expected crash exit 1, got ${code}: ${stderr}`));
      else resolveExit(code);
    });
  });
  assert.equal(crashedExit, 1);

  const boardLogPath = join(dir, "board.jsonl");
  // Make the Work chat board unreadable while Brief A is committed in board.jsonl and pendingBrief A is on disk:
  await chmod(boardLogPath, 0o000);
  t.after(async () => {
    await chmod(boardLogPath, 0o600).catch(() => undefined);
  });

  // Source data changes completely to item_B ("Release B-808 failed"):
  let clock = day1 + 60_000;
  const host = createProactiveWatcherService({
    filePath,
    sources: [
      {
        id: "mail",
        label: "Mail",
        readItems: async () => [
          item("item_B", "Release B-808 failed today", {
            summary: "Nightly release B-808 failed.",
            occurredAt: day1,
            topics: ["release"],
            action: {
              kind: "send",
              summary: "Post incident note for release B-808",
              body: "Investigating release B-808.",
              target: { type: "room", roomId: "room_1" },
            },
          }),
        ],
      },
    ],
    timers: { now: () => clock, every: () => ({ stop: () => undefined }) },
    deliver: (brief, room, context) =>
      deliverProactiveWatcherBrief({
        dataRoot,
        room,
        body: brief,
        ...(context?.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
        now: () => clock,
      }),
    isBriefDelivered: (room, idempotencyKey) =>
      isProactiveWatcherBriefDelivered({ dataRoot, room, idempotencyKey }),
    executeAction: async () => undefined,
  });
  t.after(() => host.dispose());

  // While board.jsonl is unreadable, neither getWatcher() nor checkNow() (same day OR next day!) may discard pendingBrief A:
  const outageView = await host.getWatcher();
  assert.deepEqual(
    outageView.file?.pendingBrief?.itemIds,
    ["item_A"],
    "unreadable board must retain pendingBrief A in memory/view instead of treating read error as false",
  );
  const outageCheckDay1 = await host.checkNow();
  assert.equal(outageCheckDay1.sent, false);

  clock = day2;
  const outageCheckDay2 = await host.checkNow();
  assert.equal(outageCheckDay2.sent, false);

  const onDiskDuringOutage = JSON.parse(await readFile(filePath, "utf8")) as ProactiveWatcherFile;
  assert.deepEqual(
    onDiskDuringOutage.pendingBrief?.itemIds,
    ["item_A"],
    "pendingBrief A must remain persisted on disk across unreadable-board checks",
  );
  assert.deepEqual(onDiskDuringOutage.seenItemIds, [], "changed source B must NOT be recorded while Brief A is unresolved");

  // Restore board readability: reconciliation recovers Brief A's exact items & actions first, then Day 2 briefs item_B!
  await chmod(boardLogPath, 0o600);
  clock = day1 + 120_000;
  const recoveredDay1 = await host.checkNow();
  assert.equal(recoveredDay1.sent, false, "day 1 already briefed A; no duplicate brief on recovery");

  const recoveredView = await host.getWatcher();
  assert.equal(recoveredView.file?.pendingBrief, undefined);
  assert.deepEqual(recoveredView.file?.seenItemIds, ["item_A"]);
  assert.equal(recoveredView.file?.pendingActions.length, 1);
  assert.equal(recoveredView.file?.pendingActions[0]?.summary, "Reply to Acme about invoice A-404");

  clock = day2;
  const day2Brief = await host.checkNow();
  assert.equal(day2Brief.sent, true);
  assert.deepEqual(day2Brief.itemIds, ["item_B"]);
  const finalBoard = await readTeamBoard(dir);
  const briefs = (finalBoard.messages.get("#briefs") ?? []).filter((m) => m.from === "orvlet-rooms");
  assert.equal(briefs.length, 2, "exactly one brief on day 1 (A) and one brief on day 2 (B)");
});

test("room or date change during active brief A delivery preserves pendingBrief under live lease and prevents double brief after crash", async (t) => {
  const { dataRoot, workspacePath, filePath, dir } = await fixture(t);
  const day1 = at(9, 30, 29);
  const day2 = at(9, 30, 30);

  // Create a second Work chat room (room_2 / #ops) so the user can switch rooms mid-delivery:
  await commitTeamBoardEvents(
    dir,
    { name: "user" },
    [{ type: "room.created", room: { id: "room_2", slug: "ops", title: "Ops" } }],
    () => at(8, 5, 29),
    teamBoardWorkspaceKey({ workspacePath }),
  );

  await writeFile(
    filePath,
    JSON.stringify(
      fileFor(day1, {
        room: { workspacePath, roomId: "room_1" },
        lastCheckAt: day1 - 8 * 3_600_000,
      }),
    ),
    { mode: 0o600 },
  );

  // Child OS process claims brief.lease + writes pendingBrief A, signals READY on stdout while holding the live lease,
  // waits for stdin, then commits Brief A to room_1 and crashes (exit 1) before post-delivery state write!
  const holdLeaseAndCrashScript = [
    "import { createProactiveWatcherService } from './packages/services/src/proactive-watcher/proactiveWatcherService.ts';",
    "import { deliverProactiveWatcherBrief, isProactiveWatcherBriefDelivered } from './packages/services/src/proactive-watcher/proactiveWatcherDelivery.ts';",
    "const [fp, dr, _wp, nowStr] = process.argv.slice(1);",
    "const now = Number(nowStr);",
    "const svc = createProactiveWatcherService({",
    "  filePath: fp,",
    "  sources: [{",
    "    id: 'mail',",
    "    label: 'Mail',",
    "    readItems: async () => [{",
    "      id: 'item_A',",
    "      source: 'Mail',",
    "      title: 'Invoice A-707 due today',",
    "      summary: 'Acme invoice A-707 needs reply.',",
    "      occurredAt: now - 3600000,",
    "      needsAttention: true,",
    "      priority: 3,",
    "      topics: ['invoice'],",
    "      action: {",
    "        kind: 'send',",
    "        summary: 'Reply to Acme about invoice A-707',",
    "        body: 'Paying invoice A-707 today.',",
    "        target: { type: 'room', roomId: 'room_1' },",
    "      },",
    "    }],",
    "  }],",
    "  timers: { now: () => now, every: () => ({ stop: () => undefined }) },",
    "  deliver: async (brief, room, context) => {",
    "    process.stdout.write('READY\\n');",
    "    await new Promise((resolve) => process.stdin.once('data', resolve));",
    "    await deliverProactiveWatcherBrief({ dataRoot: dr, room, body: brief, ...(context?.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}), now: () => now });",
    "    process.exit(1);",
    "  },",
    "  isBriefDelivered: (room, idempotencyKey) => isProactiveWatcherBriefDelivered({ dataRoot: dr, room, idempotencyKey }),",
    "  executeAction: async () => undefined,",
    "});",
    "await svc.checkNow();",
  ].join("\n");

  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", holdLeaseAndCrashScript, filePath, dataRoot, workspacePath, String(day1)],
    { cwd: TEST_CHECKOUT_ROOT, stdio: ["pipe", "pipe", "pipe"] },
  );
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });

  await new Promise<void>((resolveReady, rejectReady) => {
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += String(chunk);
      if (out.includes("READY")) resolveReady();
    });
    child.once("error", rejectReady);
    child.once("exit", (code) => rejectReady(new Error(`Child exited early with ${code}`)));
  });

  let clock = day1 + 30_000;
  const host2 = createProactiveWatcherService({
    filePath,
    sources: [
      {
        id: "mail",
        label: "Mail",
        readItems: async () => [
          item("item_A", "Invoice A-707 due today", {
            summary: "Acme invoice A-707 needs reply.",
            occurredAt: day1 - 3_600_000,
            topics: ["invoice"],
          }),
        ],
      },
    ],
    timers: { now: () => clock, every: () => ({ stop: () => undefined }) },
    deliver: (brief, room, context) =>
      deliverProactiveWatcherBrief({
        dataRoot,
        room,
        body: brief,
        ...(context?.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
        now: () => clock,
      }),
    isBriefDelivered: (room, idempotencyKey) =>
      isProactiveWatcherBriefDelivered({ dataRoot, room, idempotencyKey }),
    executeAction: async () => undefined,
  });
  t.after(() => host2.dispose());

  // 1. User changes target room from room_1 (#briefs) to room_2 (#ops) while child holds live brief.lease for A:
  await host2.updateWatcher({ room: { workspacePath, roomId: "room_2" } });

  // 2. Host 2 runs checkNow() both on day1 (room changed) AND across midnight (day2, date + room changed) while child's lease is STILL LIVE:
  const activeRoomChangedCheck = await host2.checkNow();
  assert.equal(activeRoomChangedCheck.sent, false, "must not send a second brief while active brief A lease is live");

  clock = day2;
  const activeDateChangedCheck = await host2.checkNow();
  assert.equal(activeDateChangedCheck.sent, false, "must not discard active pendingBrief or send across midnight while lease is live");

  const diskWhileActive = JSON.parse(await readFile(filePath, "utf8")) as ProactiveWatcherFile;
  assert.equal(
    diskWhileActive.pendingBrief?.room.roomId,
    "room_1",
    "active pendingBrief A must remain preserved on disk despite room and date changes while lease is live",
  );

  // 3. Now let child commit Brief A to room_1 and crash before finalizing proactive-watcher.json:
  const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
    child.once("error", rejectExit);
    child.once("exit", (code) => resolveExit(code));
    child.stdin.write("GO\n");
  });
  assert.equal(exitCode, 1);

  // 4. Back on day1 (after child crash), host2.checkNow() reconciles Brief A from room_1 and sends NO second brief to room_2!
  clock = day1 + 90_000;
  const afterCrashDay1 = await host2.checkNow();
  assert.equal(afterCrashDay1.sent, false, "reconciled Brief A in room_1 must block double brief in room_2 on day1");

  const board = await readTeamBoard(dir);
  const room1Briefs = (board.messages.get("#briefs") ?? []).filter((m) => m.from === "orvlet-rooms");
  const room2Briefs = (board.messages.get("#ops") ?? []).filter((m) => m.from === "orvlet-rooms");
  assert.equal(room1Briefs.length, 1, "room_1 received Brief A once");
  assert.equal(room2Briefs.length, 0, "room_2 must NOT receive a duplicate brief on day1");

  const finalView = await host2.getWatcher();
  assert.equal(finalView.file?.pendingBrief, undefined);
  assert.ok(finalView.file?.seenItemIds.includes("item_A"), "item_A is marked seen after reconciling crashed Brief A");
});


test("spawned crash-recovery child resolves local checkout relative to test file rather than a hard-coded worktree path", async (t) => {
  const localCheckoutRoot = fileURLToPath(new URL("../../..", import.meta.url));
  const tempParent = await mkdtemp(join(tmpdir(), "orvlet-r5-isolated-checkout-"));
  t.after(() => rm(tempParent, { recursive: true, force: true }));

  const isolatedCheckout = join(tempParent, "checkout");
  await mkdir(join(isolatedCheckout, "packages", "services", "src"), { recursive: true });
  await mkdir(join(isolatedCheckout, "packages", "services", "test"), { recursive: true });

  await symlink(join(localCheckoutRoot, "node_modules"), join(isolatedCheckout, "node_modules"));
  await symlink(join(localCheckoutRoot, "packages", "shared"), join(isolatedCheckout, "packages", "shared"));
  await symlink(
    join(localCheckoutRoot, "packages", "services", "node_modules"),
    join(isolatedCheckout, "packages", "services", "node_modules"),
  );
  await symlink(
    join(localCheckoutRoot, "packages", "services", "src", "account-connectors"),
    join(isolatedCheckout, "packages", "services", "src", "account-connectors"),
  );
  await cp(join(localCheckoutRoot, "packages", "services", "package.json"), join(isolatedCheckout, "packages", "services", "package.json"));
  await cp(join(localCheckoutRoot, "packages", "services", "tsconfig.json"), join(isolatedCheckout, "packages", "services", "tsconfig.json"));
  await cp(
    join(localCheckoutRoot, "packages", "services", "src", "proactive-watcher"),
    join(isolatedCheckout, "packages", "services", "src", "proactive-watcher"),
    { recursive: true },
  );
  await cp(
    fileURLToPath(import.meta.url),
    join(isolatedCheckout, "packages", "services", "test", "proactiveWatcher.row1757.test.ts"),
  );

  // Instrument ONLY the isolated checkout's proactiveWatcherDelivery.ts inside non-`--test` child processes:
  const sentinelPath = join(tempParent, "child-loaded-delivery-url.txt");
  const isolatedDeliveryPath = join(
    isolatedCheckout,
    "packages",
    "services",
    "src",
    "proactive-watcher",
    "proactiveWatcherDelivery.ts",
  );
  const originalDelivery = await readFile(isolatedDeliveryPath, "utf8");
  await writeFile(
    isolatedDeliveryPath,
    `import { writeFileSync as __writeSentinel } from "node:fs";
if (!process.execArgv.includes("--test") && process.env.ORVLET_R5_CHILD_SENTINEL) __writeSentinel(process.env.ORVLET_R5_CHILD_SENTINEL, JSON.stringify({ cwd: process.cwd(), url: import.meta.url }), "utf8");
${originalDelivery}`,
    "utf8",
  );

  const isolatedTestFile = join(isolatedCheckout, "packages", "services", "test", "proactiveWatcher.row1757.test.ts");
  const runResult = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--test",
        "--test-name-pattern=crash right after brief delivery followed by changed source data",
        isolatedTestFile,
      ],
      {
        cwd: isolatedCheckout,
        env: (() => {
          const nextEnv = { ...process.env, ORVLET_R5_CHILD_SENTINEL: sentinelPath };
          delete nextEnv.NODE_TEST_CONTEXT;
          return nextEnv;
        })(),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("error", rejectRun);
    child.once("exit", (code) => resolveRun({ code, stdout, stderr }));
  });
  assert.equal(runResult.code, 0, `Isolated checkout test run failed (${runResult.code}): ${runResult.stderr}\n${runResult.stdout}`);
  assert.match(runResult.stdout, /pass 1/u, `Expected 1 test to pass in isolated checkout, got:\n${runResult.stdout}`);

  const sentinelRaw = await readFile(sentinelPath, "utf8").catch(() => "");
  assert.notEqual(sentinelRaw, "", "Spawned crash-recovery child did not load isolated checkout's proactiveWatcherDelivery.ts");
  const sentinel = JSON.parse(sentinelRaw) as { cwd: string; url: string };
  const expectedCheckoutReal = await realpath(isolatedCheckout);
  const expectedDirReal = await realpath(join(isolatedCheckout, "packages", "services", "src", "proactive-watcher"));
  assert.equal(await realpath(sentinel.cwd), expectedCheckoutReal);
  assert.ok(fileURLToPath(sentinel.url).startsWith(expectedDirReal));
});

test("disabling watcher during in-flight brief delivery or orphan recovery preserves delivered pending actions for approval", async (t) => {
  const { root, dataRoot, workspacePath, filePath, dir } = await fixture(t);
  let clock = at(10);
  const store = createProactiveWatcherStateStore({ filePath });
  await store.write(fileFor(clock, { room: { workspacePath, roomId: "room_1" } }));

  const candidate: ProactiveWatcherSourceItem = {
    id: "mail:disable-inflight-1",
    source: "Mail",
    title: "Invoice due today",
    summary: "Acme invoice needs confirmation.",
    occurredAt: at(8, 30),
    needsAttention: true,
    priority: 3,
    topics: ["invoice"],
    action: {
      kind: "send",
      summary: "Confirm Acme invoice in Briefs",
      body: "Acme invoice confirmed.",
      target: { type: "room", roomId: "room_1" },
    },
  };
  const source: ProactiveWatcherSource = {
    id: "mail",
    label: "Mail",
    readItems: async () => [candidate],
  };

  let resolveDelivered!: () => void;
  const deliveredToRoom = new Promise<void>((res) => {
    resolveDelivered = res;
  });
  let releaseDeliver!: () => void;
  const allowDeliverReturn = new Promise<void>((res) => {
    releaseDeliver = res;
  });

  const service = createProactiveWatcherService({
    filePath,
    sources: [source],
    timers: { now: () => clock, every: () => ({ stop: () => undefined }) },
    deliver: async (brief, room, context) => {
      await deliverProactiveWatcherBrief({
        dataRoot,
        room,
        body: brief,
        ...(context?.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
        now: () => clock,
      });
      resolveDelivered();
      await allowDeliverReturn;
    },
    isBriefDelivered: (room, idempotencyKey) =>
      isProactiveWatcherBriefDelivered({ dataRoot, room, idempotencyKey }),
    executeAction: (action, context) =>
      deliverProactiveWatcherAction({
        dataRoot,
        room: context.room,
        body: action.body ?? "",
        idempotencyKey: context.idempotencyKey,
        now: () => clock,
      }),
  });
  t.after(() => service.dispose());

  const checkPromise = service.checkNow();
  await deliveredToRoom;

  // Toggle enabled: false while deliver() is still in flight after committing the room brief.
  const disabledMidFlight = await service.updateWatcher({ enabled: false });
  assert.equal(disabledMidFlight.file?.enabled, false);
  assert.ok(disabledMidFlight.file?.pendingBrief, "in-flight pendingBrief remains protected by active brief lease");

  releaseDeliver();
  const checkOutcome = await checkPromise;
  assert.equal(checkOutcome.sent, true);

  const afterCheck = await service.getWatcher();
  assert.equal(afterCheck.file?.enabled, false);
  assert.equal(afterCheck.file?.pendingBrief, undefined);
  assert.equal(afterCheck.file?.lastBriefDate, "2026-10-29");
  assert.equal(
    afterCheck.file?.pendingActions.length,
    1,
    "staged action announced in the delivered brief must be preserved even when disabled mid-delivery",
  );

  // Re-enable and approve the preserved action -> executes once into the room board.
  const reenabled = await service.updateWatcher({ enabled: true });
  assert.equal(reenabled.file?.pendingActions.length, 1);
  const actionId = reenabled.file!.pendingActions[0]!.id;
  clock = at(10, 5);
  const approved = await service.answerWatcherAction({ actionId, approve: true });
  assert.equal(approved.ok, true);
  assert.equal((await service.getWatcher()).file?.pendingActions.length, 0);
  const board1 = await readTeamBoard(dir);
  const room1Messages = board1.messages.get("#briefs") ?? [];
  assert.equal(room1Messages.length, 2, "expected 1 morning brief + 1 approved action message");
  assert.equal(room1Messages[1]?.body, "Acme invoice confirmed.");

  // Part 2: Orphaned pendingBrief recovered while enabled is false, then re-enabled and approved.
  const filePath2 = join(root, "proactive-watcher-orphan-disabled.json");
  const workspacePath2 = join(root, "work-orphan");
  const dir2 = teamBoardDir(dataRoot, { workspacePath: workspacePath2 });
  await commitTeamBoardEvents(
    dir2,
    { name: "user" },
    [{ type: "room.created", room: { id: "room_1", slug: "briefs", title: "Briefs" } }],
    () => at(8),
    teamBoardWorkspaceKey({ workspacePath: workspacePath2 }),
  );
  const orphanKey = `pw-brief:${workspacePath2}:room_1:2026-10-29`;
  const orphanBriefText = "Morning brief — Thu 29 Oct 2026\n\n1 item needs attention:\n1. [Mail] Release sign-off needed\n\nAction (needs approval): Post release sign-off.";
  await deliverProactiveWatcherBrief({
    dataRoot,
    room: { workspacePath: workspacePath2, roomId: "room_1" },
    body: orphanBriefText,
    idempotencyKey: orphanKey,
    now: () => at(9, 15),
  });
  const store2 = createProactiveWatcherStateStore({ filePath: filePath2 });
  await store2.write({
    ...fileFor(at(9, 15), {
      enabled: false,
      room: { workspacePath: workspacePath2, roomId: "room_1" },
      lastBriefDate: undefined,
    }),
    pendingBrief: {
      idempotencyKey: orphanKey,
      localDate: "2026-10-29",
      room: { workspacePath: workspacePath2, roomId: "room_1" },
      text: orphanBriefText,
      itemIds: ["mail:orphan-disabled-1"],
      actions: [
        {
          id: "act_orphan_disabled_1",
          itemId: "mail:orphan-disabled-1",
          kind: "send",
          summary: "Post release sign-off",
          body: "Release sign-off confirmed.",
          origin: {
            workspaceKey: workspacePath2,
            workspacePath: workspacePath2,
            roomId: "room_1",
          },
          target: { type: "room", roomId: "room_1" },
          createdAt: at(9, 15),
        },
      ],
      evaluatedAt: at(9, 15),
    },
  });

  const orphanService = createProactiveWatcherService({
    filePath: filePath2,
    sources: [],
    timers: { now: () => at(10, 30), every: () => ({ stop: () => undefined }) },
    deliver: (brief, room, context) =>
      deliverProactiveWatcherBrief({
        dataRoot,
        room,
        body: brief,
        ...(context?.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
        now: () => at(10, 30),
      }),
    isBriefDelivered: (room, idempotencyKey) =>
      isProactiveWatcherBriefDelivered({ dataRoot, room, idempotencyKey }),
    executeAction: (action, context) =>
      deliverProactiveWatcherAction({
        dataRoot,
        room: context.room,
        body: action.body ?? "",
        idempotencyKey: context.idempotencyKey,
        now: () => at(10, 30),
      }),
  });
  t.after(() => orphanService.dispose());

  const recovered = await orphanService.getWatcher();
  assert.equal(recovered.file?.enabled, false);
  assert.equal(recovered.file?.pendingBrief, undefined);
  assert.equal(recovered.file?.lastBriefDate, "2026-10-29");
  assert.equal(
    recovered.file?.pendingActions.length,
    1,
    "orphan recovery while disabled must preserve delivered brief actions",
  );
  await orphanService.updateWatcher({ enabled: true });
  const orphanApproved = await orphanService.answerWatcherAction({
    actionId: "act_orphan_disabled_1",
    approve: true,
  });
  assert.equal(orphanApproved.ok, true);
  const board2 = await readTeamBoard(dir2);
  const room2Messages = board2.messages.get("#briefs") ?? [];
  assert.equal(room2Messages.length, 2);
  assert.equal(room2Messages[1]?.body, "Release sign-off confirmed.");
});

test("non-send actions (pay, sign, delete) fail pre-dispatch without writing in_flight, lease files, or invoking executeAction", async (t) => {
  const { root, workspacePath, filePath } = await fixture(t);
  const now = at(9, 30);
  const origin = { workspaceKey: workspacePath, workspacePath, roomId: "room_1" };
  const initialFile = fileFor(now, {
    room: { workspacePath, roomId: "room_1" },
    pendingActions: [
      { id: "act_pay", itemId: "m_pay", kind: "pay", summary: "Pay invoice #12", origin, createdAt: now },
      { id: "act_sign", itemId: "m_sign", kind: "sign", summary: "Sign renewal #12", origin, createdAt: now },
      { id: "act_delete", itemId: "m_delete", kind: "delete", summary: "Delete draft #12", origin, createdAt: now },
    ],
  });
  await writeFile(filePath, JSON.stringify(initialFile), { mode: 0o600 });
  const initialMtimeMs = (await stat(filePath)).mtimeMs;

  let executeCalls = 0;
  const service = createProactiveWatcherService({
    filePath,
    timers: { now: () => now, every: () => ({ stop: () => undefined }) },
    executeAction: async () => {
      executeCalls += 1;
    },
  });
  t.after(() => service.dispose());

  const initialView = await service.getWatcher();
  for (const id of ["act_pay", "act_sign", "act_delete"]) {
    assert.equal(initialView.actionStatuses?.[id]?.canApprove, false);
    const res = await service.answerWatcherAction({ actionId: id, approve: true });
    assert.deepEqual(res, { ok: false, approved: false, message: "This action cannot run on this host." });
  }
  assert.equal(executeCalls, 0);

  const entriesInRoot = await readdir(root);
  assert.equal(
    entriesInRoot.some((name) => name.includes(".leases") || name.endsWith(".lease")),
    false,
    "non-send approval rejection must never create dispatch lease files",
  );
  const onDisk = JSON.parse(await readFile(filePath, "utf8")) as ProactiveWatcherFile;
  assert.equal((await stat(filePath)).mtimeMs, initialMtimeMs, "rejected non-send approval must not rewrite state file");
  assert.equal(onDisk.pendingActions.length, 3);
  for (const pending of onDisk.pendingActions) {
    assert.equal(pending.dispatch, undefined);
  }

  for (const id of ["act_pay", "act_sign", "act_delete"]) {
    const declined = await service.answerWatcherAction({ actionId: id, approve: false });
    assert.deepEqual(declined, { ok: true, approved: false });
  }
  assert.deepEqual((await service.getWatcher()).file?.pendingActions, []);
});

test("intra-day already-briefed and before-morning checks never black-hole unseen items on a since-filtering source", async (t) => {
  const { dataRoot, workspacePath, filePath, dir } = await fixture(t);
  let clock = at(8, 30, 29);
  const sourceItems: ProactiveWatcherSourceItem[] = [
    item("m_day1_morning", "Morning invoice #101 is due today", { occurredAt: at(7, 45, 29) }),
  ];
  const sinceValuesSeen: number[] = [];

  const strictSinceSource: ProactiveWatcherSource = {
    id: "strict-mail",
    label: "Strict Mail",
    async readItems(since) {
      sinceValuesSeen.push(since);
      return sourceItems.filter((entry) => entry.occurredAt >= since);
    },
  };

  const service = createProactiveWatcherService({
    filePath,
    sources: [strictSinceSource],
    timers: { now: () => clock, every: () => ({ stop: () => undefined }) },
    deliver: (brief, room, context) =>
      deliverProactiveWatcherBrief({
        dataRoot,
        room,
        body: brief,
        ...(context?.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
        now: () => clock,
      }),
    isBriefDelivered: (room, idempotencyKey) =>
      isProactiveWatcherBriefDelivered({ dataRoot, room, idempotencyKey }),
  });
  t.after(() => service.dispose());

  await service.updateWatcher({
    enabled: true,
    topics: ["invoice"],
    intervalHours: 4,
    morningHour: 8,
    room: { workspacePath, roomId: "room_1" },
  });

  // Day 1 08:30: first morning brief delivers #101.
  const day1Morning = await service.checkNow();
  assert.equal(day1Morning.sent, true);
  assert.deepEqual(day1Morning.itemIds, ["m_day1_morning"]);

  // Day 1 14:00: an afternoon item arrives; Day 1 15:00 check runs (already-briefed) and advances lastCheckAt.
  sourceItems.push(item("m_day1_afternoon", "Afternoon invoice #404 is due today", { occurredAt: at(14, 0, 29) }));
  clock = at(15, 0, 29);
  const day1AfternoonCheck = await service.checkNow();
  assert.equal(day1AfternoonCheck.checked, true);
  assert.equal(day1AfternoonCheck.sent, false);
  assert.equal(day1AfternoonCheck.reason, "already-briefed");
  assert.equal((await service.getWatcher()).file?.lastCheckAt, clock);

  // Day 2 06:30: pre-morning check runs (before-morning) and advances lastCheckAt again.
  clock = at(6, 30, 30);
  const day2PreMorningCheck = await service.checkNow();
  assert.equal(day2PreMorningCheck.checked, true);
  assert.equal(day2PreMorningCheck.sent, false);
  assert.equal(day2PreMorningCheck.reason, "before-morning");
  assert.equal((await service.getWatcher()).file?.lastCheckAt, clock);

  // Day 2 08:30: morning brief MUST surface yesterday afternoon's unseen item #404 without re-sending #101!
  clock = at(8, 30, 30);
  const day2Morning = await service.checkNow();
  assert.equal(day2Morning.checked, true);
  assert.equal(day2Morning.sent, true, day2Morning.reason);
  assert.deepEqual(day2Morning.itemIds, ["m_day1_afternoon"]);
  assert.ok(
    sinceValuesSeen.every((sinceValue) => sinceValue <= at(14, 0, 29)),
    "readSources must pass the 7-day candidate window rather than lastCheckAt so unseen items stay visible until briefed",
  );

  const messages = (await readTeamBoard(dir)).messages.get("#briefs") ?? [];
  assert.equal(messages.length, 2);
  assert.match(messages[1]?.body ?? "", /Afternoon invoice #404/u);
  assert.doesNotMatch(messages[1]?.body ?? "", /Morning invoice #101/u);

  // Day 3 08:30: #404 is now in seenItemIds and must not be briefed a second time.
  clock = at(8, 30, 31);
  const day3Morning = await service.checkNow();
  assert.equal(day3Morning.checked, true);
  assert.equal(day3Morning.sent, false);
  assert.equal(day3Morning.reason, "nothing-needs-attention");
});

