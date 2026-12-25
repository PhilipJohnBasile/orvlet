// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/voiceBackgroundJobs.test.ts
// Spoken background-job announcements for voice mode (specs/voice-conversation.md, "Background
// jobs", row 1491): a job seen running is announced once when long-running and once when it
// leaves running, linked by its anchorRowId; history and repeated snapshots announce nothing.
import assert from "node:assert/strict";
import test from "node:test";
import type { BackgroundWorkSummary } from "@orvlet/shared/orvlet-protocol-v4";
import {
  VOICE_BACKGROUND_JOB_PROGRESS_MS,
  voiceBackgroundJobAnnouncements,
} from "../src/lib/voiceBackgroundJobs.js";

function work(overrides: Partial<BackgroundWorkSummary> = {}): BackgroundWorkSummary {
  return {
    workId: "work-1",
    kind: "bash",
    title: "Run the test suite",
    status: "running",
    startedAt: 1_000,
    anchorRowId: 42,
    ...overrides,
  };
}

test("a job that finishes while voice mode runs is announced once, linked to its transcript row", () => {
  const announced = new Set<string>();
  const running = [work()];
  const finished = [work({ status: "resultPending", endedAt: 5_000 })];
  assert.deepEqual(voiceBackgroundJobAnnouncements(running, finished, announced, 5_000), [
    { workId: "work-1", kind: "finished", text: "Run the test suite finished.", anchorRowId: 42 },
  ]);
  // The same finished snapshot delivered again says nothing (no replayed announcement).
  assert.deepEqual(voiceBackgroundJobAnnouncements(finished, finished, announced, 6_000), []);
  assert.deepEqual(voiceBackgroundJobAnnouncements(running, finished, announced, 7_000), []);
});

test("failed and cancelled jobs are announced with their own words, once each", () => {
  const announced = new Set<string>();
  const running = [work(), work({ workId: "work-2", title: "Build the app", anchorRowId: 43 })];
  const done = [
    work({ status: "failed", endedAt: 9_000 }),
    work({
      workId: "work-2",
      title: "Build the app",
      status: "cancelled",
      endedAt: 9_500,
      anchorRowId: 43,
    }),
  ];
  assert.deepEqual(
    voiceBackgroundJobAnnouncements(running, done, announced, 10_000).map((a) => [
      a.kind,
      a.text,
      a.anchorRowId,
    ]),
    [
      ["failed", "Run the test suite failed.", 42],
      ["cancelled", "Build the app was cancelled.", 43],
    ],
  );
});

test("a job still running past the progress threshold is announced once, then its finish", () => {
  const announced = new Set<string>();
  const running = [work({ startedAt: 0 })];
  const before = VOICE_BACKGROUND_JOB_PROGRESS_MS - 1;
  assert.deepEqual(voiceBackgroundJobAnnouncements(running, running, announced, before), []);
  const at = VOICE_BACKGROUND_JOB_PROGRESS_MS;
  assert.deepEqual(
    voiceBackgroundJobAnnouncements(running, running, announced, at).map((a) => a.text),
    ["Run the test suite is still running."],
  );
  assert.deepEqual(voiceBackgroundJobAnnouncements(running, running, announced, at + 60_000), []);
  const finished = [work({ startedAt: 0, status: "resultPending", endedAt: at + 90_000 })];
  assert.deepEqual(
    voiceBackgroundJobAnnouncements(running, finished, announced, at + 90_000).map((a) => a.kind),
    ["finished"],
  );
});

test("jobs already finished at the first snapshot, and jobs that vanish, are never announced", () => {
  const announced = new Set<string>();
  const finished = [work({ status: "resultPending", endedAt: 500 })];
  assert.deepEqual(voiceBackgroundJobAnnouncements([], finished, announced, 1_000), []);
  assert.deepEqual(voiceBackgroundJobAnnouncements([work()], [], announced, 2_000), []);
});

test("titles are trimmed for speech and an empty title falls back by kind", () => {
  const announced = new Set<string>();
  const long = "x".repeat(200);
  const running = [
    work({ title: `  ${long}  ` }),
    work({ workId: "work-2", title: "  ", kind: "subagent", anchorRowId: null }),
  ];
  const done = [
    work({ title: long, status: "resultPending" }),
    work({
      workId: "work-2",
      title: "",
      kind: "subagent",
      status: "resultPending",
      anchorRowId: null,
    }),
  ];
  const [first, second] = voiceBackgroundJobAnnouncements(running, done, announced, 3_000);
  assert.ok(first && first.text.length <= 90 && first.text.endsWith("finished."));
  assert.equal(second?.text, "The background job finished.");
  assert.equal(second?.anchorRowId, null);
});
