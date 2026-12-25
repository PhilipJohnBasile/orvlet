// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/workChatTranscript.test.ts
// specs/bot-rooms.md, "Threads" and "Reads like the video": the channel shows top-level messages
// with thread chips (replies, who is working, who needs the owner's OK); a thread shows its first
// message, a replies divider, captions from briefings, folded approval answers, hand-off dividers
// and a live row for each bot working there; cards and plans show only in their own scope.
import assert from "node:assert/strict";
import test from "node:test";
import type { TeamRoomView } from "@orvlet/services";
import { commandParts } from "../src/work-chat/RoomApprovalCards.js";
import { listNames, threadChipStatus } from "../src/work-chat/RoomThreadChip.js";
import {
  agoLabel,
  approvalsInScope,
  buildTranscriptRows,
  elapsedLabel,
  plansInScope,
  waitingThreads,
  type TranscriptRow,
} from "../src/work-chat/transcriptModel.js";

const T = new Date(2026, 9, 28, 10, 0, 0).getTime();
const msg = (id: string, from: string, body: string, minute: number, thread?: string) => ({
  id,
  from,
  body,
  at: T + minute * 60_000,
  seq: minute,
  ...(thread ? { thread } : {}),
});

const room: Pick<TeamRoomView, "messages" | "members" | "approvals" | "plans"> = {
  members: [
    { profileId: "coder", name: "coder", taskId: "t1", thread: "sched" },
    { profileId: "reviewer", name: "reviewer", alias: "rev", taskId: "t2", thread: "m1" },
  ],
  messages: [
    msg("m1", "user", "@coder fix the pricing bug", 1),
    msg("s1", "orvlet-rooms", "coder was briefed with: the room brief, the last message.", 2, "m1"),
    msg("b1", "coder", "Reproduced it. Ready for @rev.", 3, "m1"),
    msg("s2", "orvlet-rooms", 'You chose "Allow once" for coder: Bash — npm test', 4, "m1"),
    msg("s3", "orvlet-rooms", 'You chose "Allow once" for coder: Bash — git status', 5, "m1"),
    msg("s4", "orvlet-rooms", "coder handed this to reviewer. reviewer was briefed with: the last 3 messages.", 6, "m1"),
    msg("m2", "user", "unrelated note", 7),
    msg("sched", "orvlet-rooms", "Scheduled (every 60 min) for @coder: check the build", 8),
    msg("s5", "orvlet-rooms", "coder was briefed with: the room brief.", 8, "sched"),
    msg("b2", "coder", "Build is green.", 9, "sched"),
  ],
  approvals: [
    {
      taskId: "t2",
      requestId: "q1",
      profileId: "reviewer",
      botName: "reviewer",
      tool: "Bash",
      reason: "Run tests",
      options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
    },
  ],
  plans: [{ messageId: "b1", summary: "Add a reviewer", actions: ["Add reviewer"], thread: "m1" }],
};
const working = new Set(["reviewer"]);
const kinds = (rows: TranscriptRow[]) => rows.map((row) => (row.kind === "message" ? `message:${row.message.id}` : row.kind === "note" ? `note:${row.icon}` : row.kind));

test("the channel shows top-level messages, each thread summarised on its first message", () => {
  const rows = buildTranscriptRows(room, working);
  assert.deepEqual(kinds(rows), ["day", "message:m1", "message:m2", "note:schedule"]);
  const root = rows[1] as Extract<TranscriptRow, { kind: "message" }>;
  assert.deepEqual(root.summary, { count: 1, lastAt: T + 3 * 60_000, repliers: ["coder"], working: ["rev"], waiting: ["rev", "coder"] });
  assert.equal((rows[2] as Extract<TranscriptRow, { kind: "message" }>).summary, undefined);
  const scheduled = rows[3] as Extract<TranscriptRow, { kind: "note" }>;
  assert.equal(scheduled.text, "Scheduled run for @coder");
  assert.equal(scheduled.detail, "check the build");
  assert.equal(scheduled.summary?.count, 1, "a scheduled run's thread is summarised on its note");
  assert.deepEqual(threadChipStatus(root.summary!), { tone: "waiting", text: "rev and coder need your OK" });
});

test("a thread shows its first message, a replies divider, captions, folded answers, a hand-off and the live row", () => {
  const rows = buildTranscriptRows(room, working, "m1");
  assert.deepEqual(kinds(rows), ["day", "message:m1", "replies", "message:b1", "note:check", "note:handoff", "live"]);
  assert.equal((rows[2] as Extract<TranscriptRow, { kind: "replies" }>).count, 1);
  assert.equal((rows[3] as Extract<TranscriptRow, { kind: "message" }>).caption, "Read the room brief, the last message");
  const answers = rows[4] as Extract<TranscriptRow, { kind: "note" }>;
  assert.equal(answers.text, "You answered 2 requests from coder");
  assert.equal(answers.detail, "Allow once — Bash — npm test\nAllow once — Bash — git status");
  assert.equal((rows[5] as Extract<TranscriptRow, { kind: "note" }>).text, "coder handed this to reviewer");
  assert.deepEqual(rows[6], { kind: "live", key: "live-reviewer", profileId: "reviewer", name: "rev", since: T + 6 * 60_000, caption: "Read the last 3 messages" });
  assert.ok(!rows.some((row) => row.kind === "message" && row.message.id === "m2"), "other threads and the channel stay out");
});

test("cards and plans show in their own thread only; the channel lists threads waiting for the owner", () => {
  assert.equal(approvalsInScope(room, "m1").length, 1);
  assert.equal(approvalsInScope(room, null).length, 0);
  assert.equal(approvalsInScope(room, "sched").length, 0);
  assert.equal(plansInScope(room, "m1").length, 1);
  assert.equal(plansInScope(room, null).length, 0);
  assert.deepEqual(waitingThreads(room), [{ thread: "m1", names: ["rev", "coder"] }]);
  const quiet = { ...room, approvals: [], plans: [] };
  assert.deepEqual(waitingThreads(quiet), []);
  assert.deepEqual(threadChipStatus(buildTranscriptRows(quiet, working).flatMap((row) => (row.kind === "message" && row.summary ? [row.summary] : []))[0]!), {
    tone: "working",
    text: "rev is working…",
  });
});

test("a bot working outside threads shows its live row in the channel", () => {
  const legacy = { ...room, members: [{ profileId: "coder", name: "coder", taskId: "t1" }], approvals: [], plans: [] };
  const rows = buildTranscriptRows(legacy, new Set(["coder"]));
  assert.equal(rows.at(-1)?.kind, "live");
  assert.ok(!buildTranscriptRows(legacy, new Set(["coder"]), "m1").some((row) => row.kind === "live"));
});

test("labels: elapsed time, last reply, name lists", () => {
  assert.equal(elapsedLabel(T, T + 42_000), "0:42");
  assert.equal(elapsedLabel(T, T + 3_725_000), "1:02:05");
  assert.equal(agoLabel(T, T + 20_000), "just now");
  assert.equal(agoLabel(T, T + 3 * 60_000), "3m ago");
  assert.equal(agoLabel(T, T + 5 * 3_600_000), "5h ago");
  assert.equal(listNames(["rev"]), "rev");
  assert.equal(listNames(["rev", "coder"]), "rev and coder");
  assert.equal(listNames(["rev", "coder", "scout", "pm"]), "rev, coder and 2 others");
});

test("approval card: the exact command, a leading cd dimmed and never removed", () => {
  assert.deepEqual(commandParts('cd "/my project" && npm test'), [
    { text: 'cd "/my project" && ', dim: true },
    { text: "npm test", dim: false },
  ]);
  assert.deepEqual(commandParts("npm test && cd /tmp"), [{ text: "npm test && cd /tmp", dim: false }]);
  assert.equal(commandParts("cd /repo && git commit -m fix").map((part) => part.text).join(""), "cd /repo && git commit -m fix");
});

test("a failed turn shows as a warning note and as the thread chip's status until someone replies", () => {
  const failed = {
    ...room,
    approvals: [],
    plans: [],
    members: [{ profileId: "coder", name: "coder", taskId: "t1", thread: "m1" }],
    messages: [
      msg("m1", "user", "@coder fix it", 1),
      msg("s1", "orvlet-rooms", "coder was briefed with: the room brief.", 2, "m1"),
      msg("s2", "orvlet-rooms", "coder hit an error and did not answer: Provider runtime headers request timed out.", 3, "m1"),
    ],
  };
  const chip = (buildTranscriptRows(failed, new Set())[1] as Extract<TranscriptRow, { kind: "message" }>).summary!;
  const status = threadChipStatus(chip)!;
  assert.equal(status.tone, "alert");
  assert.match(status.text, /^coder hit an error and did not answer: Provider runtime headers request timed o…$/u, "clipped to 80 characters");
  assert.equal((buildTranscriptRows(failed, new Set(), "m1").find((row) => row.kind === "note") as Extract<TranscriptRow, { kind: "note" }>).icon, "alert");
  const answered = { ...failed, messages: [...failed.messages, msg("b1", "coder", "Done now.", 4, "m1")] };
  assert.equal(threadChipStatus((buildTranscriptRows(answered, new Set())[1] as Extract<TranscriptRow, { kind: "message" }>).summary!), null);
});

test("a note between two messages of one bot breaks their grouping", () => {
  const rows = buildTranscriptRows(
    {
      ...room,
      approvals: [],
      plans: [],
      messages: [
        msg("m1", "user", "@coder go", 1),
        msg("b1", "coder", "Running the tests.", 2, "m1"),
        msg("s1", "orvlet-rooms", 'You chose "Allow once" for coder: Bash — npm test', 3, "m1"),
        msg("b2", "coder", "Fixed.", 4, "m1"),
      ],
    },
    new Set(),
    "m1",
  );
  const b2 = rows.find((row) => row.kind === "message" && row.message.id === "b2") as Extract<TranscriptRow, { kind: "message" }>;
  assert.equal(b2.grouped, false);
});
