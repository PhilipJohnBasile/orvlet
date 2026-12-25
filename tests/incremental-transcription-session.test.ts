// Incremental transcription sessions (specs/incremental-transcription-session.md, row 1065):
// ordered admission with bounded buffering, partial replacement, deterministic finalization
// and SRT/WebVTT rendering. Pure aggregation only — no recognizer, microphone or model runs.
import assert from "node:assert/strict";
import test from "node:test";
import {
  admitTranscriptionChunk,
  createIncrementalTranscriptionSession,
  finalizeTranscriptionSession,
  formatTranscriptionSrt,
  formatTranscriptionVtt,
  VOICE_TRANSCRIPT_MAX_CHARS,
  type IncrementalTranscriptionChunk,
  type IncrementalTranscriptionSession,
} from "../packages/shared/src/index.ts";

function admitAll(
  chunks: IncrementalTranscriptionChunk[],
  session: IncrementalTranscriptionSession = createIncrementalTranscriptionSession(),
) {
  let current = session;
  for (const chunk of chunks) {
    const result = admitTranscriptionChunk(current, chunk);
    assert.equal(result.accepted, true, `chunk ${chunk.seq} should be accepted`);
    current = result.session;
  }
  return current;
}

test("partial chunks replace the open segment and a final chunk closes it deterministically", () => {
  const session = admitAll([
    { seq: 0, text: "turn" },
    { seq: 1, text: "turn on the" },
    { seq: 2, text: "turn on the lights", final: true, startedAtMs: 1_000, endedAtMs: 3_500 },
    { seq: 3, text: "and lock up", final: true, startedAtMs: 4_000, endedAtMs: 5_000 },
  ]);
  assert.equal(session.partialText, "");
  const done = finalizeTranscriptionSession(session);
  assert.equal(done.text, "turn on the lights and lock up");
  assert.equal(done.durationMs, 4_000);
  assert.deepEqual(
    done.segments.map((segment) => [segment.startMs, segment.endMs]),
    [
      [1_000, 3_500],
      [4_000, 5_000],
    ],
  );
});

test("out-of-order chunks are buffered in order, and duplicates change nothing", () => {
  const empty = createIncrementalTranscriptionSession();
  const held = admitTranscriptionChunk(empty, {
    seq: 1,
    text: "second",
    final: true,
    startedAtMs: 10,
    endedAtMs: 20,
  });
  assert.equal(held.accepted, true);
  assert.equal(held.session.segments.length, 0);
  const duplicate = admitTranscriptionChunk(held.session, { seq: 1, text: "again" });
  assert.deepEqual(duplicate, { accepted: false, reason: "duplicate", session: held.session });
  const drained = admitTranscriptionChunk(held.session, { seq: 0, text: "first" });
  assert.equal(drained.accepted, true);
  assert.equal(finalizeTranscriptionSession(drained.session).text, "second");
  const replay = admitTranscriptionChunk(drained.session, { seq: 0, text: "first" });
  assert.equal(replay.accepted, false);
  assert.equal(replay.session, drained.session);
});

test("buffering beyond the bound is backpressure, and the session is returned unchanged", () => {
  const session = createIncrementalTranscriptionSession({ maxBufferedChunks: 2 });
  const two = admitAll(
    [
      { seq: 2, text: "c" },
      { seq: 3, text: "d" },
    ],
    session,
  );
  const refused = admitTranscriptionChunk(two, { seq: 4, text: "e" });
  assert.deepEqual(refused, { accepted: false, reason: "backpressure", session: two });
  // The missing predecessors can still arrive and drain the buffer.
  const drained = admitAll(
    [
      { seq: 0, text: "a" },
      { seq: 1, text: "b" },
    ],
    two,
  );
  assert.equal(drained.nextSeq, 4);
  assert.equal(drained.partialText, "d");
});

test("invalid chunks are rejected without touching the session", () => {
  const session = createIncrementalTranscriptionSession();
  for (const chunk of [
    { seq: -1, text: "x" },
    { seq: 0.5, text: "x" },
    { seq: 0, text: "x".repeat(VOICE_TRANSCRIPT_MAX_CHARS + 1) },
    { seq: 0, text: "x", startedAtMs: 20, endedAtMs: 10 },
    { seq: 0, text: "x", startedAtMs: Number.NaN },
    { seq: 0, text: "x", words: [{ text: "x", startSec: 2, endSec: 1 }] },
  ] satisfies IncrementalTranscriptionChunk[]) {
    const result = admitTranscriptionChunk(session, chunk);
    assert.equal(result.accepted, false);
    assert.equal(result.session, session);
  }
});

test("segment times come from timed words only, and untimed segments stay untimed", () => {
  const session = admitAll([
    {
      seq: 0,
      text: "hello world",
      final: true,
      words: [
        { text: "hello", startSec: null, endSec: null },
        { text: "world", startSec: 0.4, endSec: 0.9 },
      ],
    },
    { seq: 1, text: "no times here", final: true },
  ]);
  const done = finalizeTranscriptionSession(session);
  assert.deepEqual([done.segments[0]!.startMs, done.segments[0]!.endMs], [400, 900]);
  assert.deepEqual([done.segments[1]!.startMs, done.segments[1]!.endMs], [null, null]);
  assert.equal(done.durationMs, 500);
  // SRT/WebVTT omit the untimed segment instead of inventing cue times for it.
  assert.equal(formatTranscriptionSrt(done), "1\n00:00:00,000 --> 00:00:00,500\nhello world\n");
  assert.equal(
    formatTranscriptionVtt(done),
    "WEBVTT\n\n00:00:00.000 --> 00:00:00.500\nhello world\n",
  );
});

test("finalization can include the open partial, and the retention cap counts its drops", () => {
  const session = admitAll(
    [
      { seq: 0, text: "one", final: true },
      { seq: 1, text: "two", final: true },
      { seq: 2, text: "three", final: true },
      { seq: 3, text: "four so far" },
    ],
    createIncrementalTranscriptionSession({ maxSegments: 2 }),
  );
  assert.equal(session.droppedSegments, 1);
  assert.deepEqual(
    session.segments.map((segment) => segment.text),
    ["two", "three"],
  );
  assert.equal(finalizeTranscriptionSession(session).text, "two three");
  assert.equal(
    finalizeTranscriptionSession(session, { includePartial: true }).text,
    "two three four so far",
  );
  assert.equal(finalizeTranscriptionSession(session).droppedSegments, 1);
});
