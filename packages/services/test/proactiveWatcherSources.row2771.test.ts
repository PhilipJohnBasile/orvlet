// Calendar and Messages sources of the proactive watcher (specs/proactive-watcher.md, rows 2771 and
// 2778). The helpers that talk to the real Apple Data process are exercised through their parsers;
// an approved send posts the exact body into a real Work chat room.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  commitTeamBoardEvents,
  readTeamBoard,
  teamBoardDir,
  teamBoardWorkspaceKey,
} from "@orvlet/shared/team-board-node";
import { emptyProactiveWatcherFile } from "@orvlet/shared/proactive-watcher";
import { parseCalendarEvents, proactiveWatcherCalendarItems } from "../src/proactive-watcher/proactiveWatcherCalendarSource.js";
import { proactiveWatcherMessageItems } from "../src/proactive-watcher/proactiveWatcherMessagesSource.js";
import { createProactiveWatcherService } from "../src/proactive-watcher/proactiveWatcherService.js";
import { deliverProactiveWatcherAction } from "../src/proactive-watcher/proactiveWatcherDelivery.js";

const now = new Date(2026, 9, 29, 9, 0).getTime();

test("calendar events map to bounded items, include today's upcoming event and propose a reminder", () => {
  const events = parseCalendarEvents([
    {
      id: "ev1",
      title: "Invoice INV-42 due today",
      start: new Date(now + 2 * 3_600_000).toISOString(),
      end: new Date(now + 3 * 3_600_000).toISOString(),
      calendar: "Work",
      location: "Room 2",
    },
    { id: "ev2", title: "Lunch", start: new Date(now + 30 * 86_400_000).toISOString() },
    { id: "", title: "No id", start: new Date(now).toISOString() },
  ]);
  assert.equal(events.length, 2);
  const items = proactiveWatcherCalendarItems(events, now - 6 * 3_600_000, now);
  assert.equal(items.length, 1);
  assert.equal(items[0]?.id, "calendar:ev1");
  assert.match(items[0]?.summary ?? "", /Work/u);
  assert.match(items[0]?.summary ?? "", /Room 2/u);
  assert.equal(items[0]?.occurredAt, now);
  assert.equal(items[0]?.action?.kind, "send");
  assert.equal(items[0]?.action?.body, "Reminder: Invoice INV-42 due today");
});

test("messages map to items only in the window and only when someone else wrote", () => {
  const items = proactiveWatcherMessageItems(
    [
      { chatId: 7, chatName: "Alex", sender: "Alex", text: "Can you review the release notes?", sentAt: now - 60_000 },
      { chatId: 7, chatName: "Alex", sender: "Alex", text: "Old question", sentAt: now - 9 * 86_400_000 },
      { chatId: 8, sender: "Sam", text: "No name chat", sentAt: now - 1_000 },
    ],
    now - 86_400_000,
    now,
  );
  assert.equal(items.length, 2);
  assert.equal(items[0]?.source, "Messages");
  assert.match(items[0]?.title ?? "", /Alex in Alex/u);
  assert.equal(items[0]?.summary, "Can you review the release notes?");
  assert.match(items[1]?.id ?? "", /^messages:8:/u);
});

test("an approved send posts its exact body into the Work chat room", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-watcher-send-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = join(root, "data");
  const workspacePath = join(root, "work");
  const filePath = join(root, "watcher.json");
  const workspace = { workspacePath };
  const dir = teamBoardDir(dataRoot, workspace);
  await commitTeamBoardEvents(
    dir,
    { name: "user" },
    [{ type: "room.created", room: { id: "room_1", slug: "briefs", title: "Briefs" } }],
    () => now,
    teamBoardWorkspaceKey(workspace),
  );
  const file = {
    ...emptyProactiveWatcherFile(now),
    enabled: true,
    topics: ["invoice"],
    room: { workspacePath, roomId: "room_1" },
    lastBriefDate: "2026-10-29",
    pendingActions: [
      { id: "act_send1", itemId: "calendar:ev1", kind: "send" as const, summary: "Send a reminder", body: "Reminder: invoice INV-42 is due today.", origin: { workspaceKey: workspacePath, workspacePath, roomId: "room_1" }, createdAt: now },
    ],
  };
  await writeFile(filePath, JSON.stringify(file));
  const service = createProactiveWatcherService({
    filePath,
    timers: { now: () => now, every: () => ({ stop: () => undefined }) },
    deliver: () => Promise.resolve(),
    executeAction: (action, context) =>
      deliverProactiveWatcherAction({ dataRoot, room: context.room, body: action.body ?? "", now: () => now }),
  });
  const before = (await readTeamBoard(dir)).messages.get("#briefs") ?? [];
  assert.equal(before.length, 0);
  const answer = await service.answerWatcherAction({ actionId: "act_send1", approve: true });
  assert.equal(answer.approved, true);
  const after = (await readTeamBoard(dir)).messages.get("#briefs") ?? [];
  assert.equal(after.length, 1);
  assert.equal(after[0]?.body, "Reminder: invoice INV-42 is due today.");
  assert.equal(after[0]?.from, "user");
  service.dispose();
});

test("a send without an exact body is refused and stays pending", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-watcher-send-refused-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filePath = join(root, "watcher.json");
  const workspacePath = join(root, "work");
  const file = {
    ...emptyProactiveWatcherFile(now),
    enabled: true,
    topics: ["invoice"],
    room: { workspacePath, roomId: "room_1" },
    pendingActions: [{ id: "act_send2", itemId: "m1", kind: "send" as const, summary: "Send a reminder", origin: { workspaceKey: workspacePath, workspacePath, roomId: "room_1" }, createdAt: now }],
  };
  await writeFile(filePath, JSON.stringify(file));
  const service = createProactiveWatcherService({
    filePath,
    timers: { now: () => now, every: () => ({ stop: () => undefined }) },
    executeAction: async (action) => {
      if (action.kind !== "send" || !action.body) throw new Error("This action has no exact message to send.");
    },
  });
  const answer = await service.answerWatcherAction({ actionId: "act_send2", approve: true });
  assert.equal(answer.ok, false);
  const saved = JSON.parse(await readFile(filePath, "utf8")) as { pendingActions: unknown[] };
  assert.equal(saved.pendingActions.length, 1);
  service.dispose();
});
