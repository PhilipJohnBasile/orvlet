import assert from "node:assert/strict";
import test from "node:test";
import { voiceEventSchema, voiceHelperEventSchema } from "../packages/shared/src/voiceInput.ts";
import { mapVoiceWordTimestamps } from "../packages/desktop/src/main/voice/voiceTranscriptWordTimings.ts";

const sessionId = "00000000-0000-4000-8000-000000000001";
const words = [
  { text: "hello", start: 0.12, end: 0.34 },
  { text: "world", start: 0.4, end: 0.75 },
];

test("live helper transcript carries bounded source-audio word intervals", () => {
  assert.equal(
    voiceHelperEventSchema.safeParse({
      type: "event",
      session: sessionId,
      event: "transcript",
      text: "hello world",
      final: true,
      words,
    }).success,
    true,
  );
});

test("Main forwards validated word intervals without changing the text event contract", () => {
  assert.equal(
    voiceEventSchema.safeParse({
      sessionId,
      type: "transcript",
      text: "hello world",
      final: true,
      words,
    }).success,
    true,
  );
  assert.equal(
    voiceEventSchema.safeParse({ sessionId, type: "transcript", text: "hello world", final: true })
      .success,
    true,
  );
});

test("word timing rejects invalid, unpaired, and out-of-session ranges", () => {
  for (const invalid of [
    [{ text: "hello", start: 0.3, end: 0.2 }],
    [{ text: "hello", start: 0.2, end: null }],
    [{ text: "hello", start: 0, end: 601 }],
    [{ text: "hello", start: Number.NaN, end: 0.1 }],
  ]) {
    assert.equal(
      voiceHelperEventSchema.safeParse({
        type: "event",
        session: sessionId,
        event: "transcript",
        text: "hello",
        final: true,
        words: invalid,
      }).success,
      false,
    );
  }
});

test("missing platform word ranges remain explicit instead of being inferred", () => {
  assert.equal(
    voiceHelperEventSchema.safeParse({
      type: "event",
      session: sessionId,
      event: "transcript",
      text: "hello",
      final: false,
      words: [{ text: "hello", start: null, end: null }],
    }).success,
    true,
  );
});

test("word mapping skips removed English fillers and keeps the cleaned transcript text", () => {
  assert.deepEqual(
    mapVoiceWordTimestamps("Deploy now", [
      { text: "Um,", start: 0.1, end: 0.2 },
      { text: "deploy", start: 0.21, end: 0.55 },
      { text: "now", start: 0.56, end: 0.8 },
    ]),
    [
      { text: "Deploy", start: 0.21, end: 0.55 },
      { text: "now", start: 0.56, end: 0.8 },
    ],
  );
});

test("word mapping preserves Chinese recognizer segments in a transcript without spaces", () => {
  assert.deepEqual(
    mapVoiceWordTimestamps("我今天去北京大学。", [
      { text: "我", start: 0.1, end: 0.18 },
      { text: "今天", start: 0.19, end: 0.42 },
      { text: "去", start: 0.43, end: 0.51 },
      { text: "北京大学", start: 0.52, end: 0.9 },
    ]),
    [
      { text: "我", start: 0.1, end: 0.18 },
      { text: "今天", start: 0.19, end: 0.42 },
      { text: "去", start: 0.43, end: 0.51 },
      { text: "北京大学", start: 0.52, end: 0.9 },
    ],
  );
});

test("word mapping preserves Japanese recognizer segments in a transcript without spaces", () => {
  assert.deepEqual(
    mapVoiceWordTimestamps("東京大学に行く", [
      { text: "東京", start: 0.1, end: 0.3 },
      { text: "大学", start: 0.31, end: 0.5 },
      { text: "に", start: 0.51, end: 0.58 },
      { text: "行く", start: 0.59, end: 0.8 },
    ]),
    [
      { text: "東京", start: 0.1, end: 0.3 },
      { text: "大学", start: 0.31, end: 0.5 },
      { text: "に", start: 0.51, end: 0.58 },
      { text: "行く", start: 0.59, end: 0.8 },
    ],
  );
});

test("English mapping requires word boundaries instead of matching substrings", () => {
  assert.deepEqual(mapVoiceWordTimestamps("the", [{ text: "he", start: 0, end: 0.2 }]), []);
});
