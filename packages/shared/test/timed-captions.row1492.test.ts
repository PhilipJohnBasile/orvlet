// Run with: pnpm exec tsx --test packages/shared/test/timed-captions.row1492.test.ts
// Timed source and translated captions (specs/timed-translated-captions.md, row 1492): the
// translated track copies source spans, unsupported and mid-stream-changed targets are visible
// states, glossary terms and numbers must survive, and timings check against a reference.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTranslatedCaptionTrack,
  captionLanguageSupported,
  captionTimingReport,
  formatCaptionSrt,
  formatCaptionVtt,
  parseCaptionSrt,
  parseCaptionVtt,
} from "../src/timed-captions.ts";

// A two-language fixture (English source, French translations) with a name and numbers.
const sourceSegments = [
  { id: "s1", startMs: 0, endMs: 2_000, text: "Good morning, Ana." },
  { id: "s2", startMs: 2_400, endMs: 5_000, text: "The train leaves at 9:45 from platform 3." },
  { id: "s3", startMs: 5_500, endMs: 8_000, text: "Bring 12 copies for Ana." },
];
const french = [
  { segmentId: "s1", text: "Bonjour, Ana.", latencyMs: 320 },
  { segmentId: "s2", text: "Le train part à 9:45 du quai 3.", latencyMs: 410 },
  { segmentId: "s3", text: "Apporte 12 copies pour Ana.", latencyMs: 380 },
];

test("a supported fixture yields source and translated tracks with copied spans and latencies", () => {
  const tracks = buildTranslatedCaptionTrack({
    sourceSegments,
    translations: french,
    sourceLanguage: "en",
    targetLanguage: "fr-CA",
    supportedTargetLanguages: ["fr", "de"],
    glossary: ["Ana"],
  });
  assert.equal(tracks.state, "ready");
  assert.deepEqual(tracks.issues, []);
  assert.deepEqual(
    tracks.translatedTrack.map((segment) => [
      segment.id,
      segment.startMs,
      segment.endMs,
      segment.targetLanguage,
      segment.latencyMs,
    ]),
    [
      ["s1", 0, 2_000, "fr-CA", 320],
      ["s2", 2_400, 5_000, "fr-CA", 410],
      ["s3", 5_500, 8_000, "fr-CA", 380],
    ],
  );
  // The translated spans overlap the reference transcript within a stated 250 ms tolerance.
  const report = captionTimingReport(sourceSegments, tracks.translatedTrack, 250);
  assert.equal(report.allWithinTolerance, true);
  assert.deepEqual(
    report.segments.map((segment) => segment.worstOffsetMs),
    [0, 0, 0],
  );
});

test("the timing report flags drift beyond the tolerance and missing segments", () => {
  const drifted = [
    { id: "s1", startMs: 100, endMs: 2_100, text: "x" },
    { id: "s2", startMs: 3_000, endMs: 5_000, text: "x" },
  ];
  const report = captionTimingReport(sourceSegments, drifted, 250);
  assert.equal(report.allWithinTolerance, false);
  assert.deepEqual(
    report.segments.map((segment) => [
      segment.segmentId,
      segment.withinTolerance,
      segment.worstOffsetMs,
    ]),
    [
      ["s1", true, 100],
      ["s2", false, 600],
      ["s3", false, null],
    ],
  );
});

test("an unsupported target language yields no translated text and a named state", () => {
  const tracks = buildTranslatedCaptionTrack({
    sourceSegments,
    translations: french,
    sourceLanguage: "en",
    targetLanguage: "sw",
    supportedTargetLanguages: ["fr", "de"],
  });
  assert.equal(tracks.state, "unsupported-language");
  assert.deepEqual(tracks.translatedTrack, []);
  assert.equal(tracks.sourceTrack.length, 3);
  assert.deepEqual(
    [...new Set(tracks.issues.map((issue) => issue.code))],
    ["unsupported_language"],
  );
});

test("a mid-stream language change keeps earlier segments and marks unsupported ones visibly", () => {
  const tracks = buildTranslatedCaptionTrack({
    sourceSegments,
    translations: french,
    sourceLanguage: "en",
    targetLanguage: "fr",
    supportedTargetLanguages: ["fr"],
    targetLanguageChanges: [{ atSegmentId: "s3", targetLanguage: "sw" }],
  });
  assert.equal(tracks.state, "partial");
  assert.deepEqual(tracks.languageRanges, [
    { targetLanguage: "fr", fromSegmentId: null },
    { targetLanguage: "sw", fromSegmentId: "s3" },
  ]);
  assert.deepEqual(
    tracks.translatedTrack.map((segment) => segment.id),
    ["s1", "s2"],
  );
  assert.deepEqual(
    tracks.issues.map((issue) => [issue.segmentId, issue.code]),
    [["s3", "unsupported_language"]],
  );
});

test("a translation that drops a glossary name or changes a number is excluded, not shown as good", () => {
  const tracks = buildTranslatedCaptionTrack({
    sourceSegments,
    translations: [
      { segmentId: "s1", text: "Bonjour." },
      { segmentId: "s2", text: "Le train part à 10:45 du quai 3." },
      { segmentId: "s3", text: "Apporte 12 copies pour Ana." },
    ],
    sourceLanguage: "en",
    targetLanguage: "fr",
    supportedTargetLanguages: ["fr"],
    glossary: ["Ana"],
  });
  assert.equal(tracks.state, "partial");
  assert.deepEqual(
    tracks.translatedTrack.map((segment) => segment.id),
    ["s3"],
  );
  assert.deepEqual(
    tracks.issues.map((issue) => [issue.segmentId, issue.code]),
    [
      ["s1", "glossary_term_missing"],
      ["s2", "number_changed"],
    ],
  );
});

test("missing, duplicate and malformed input are issues, never invented captions", () => {
  const tracks = buildTranslatedCaptionTrack({
    sourceSegments: [
      ...sourceSegments,
      { id: "s4", startMs: 9_000, endMs: 9_000, text: "Broken." },
    ],
    translations: [
      { segmentId: "s1", text: "Bonjour, Ana." },
      { segmentId: "s1", text: "Salut, Ana." },
    ],
    sourceLanguage: "en",
    targetLanguage: "fr",
    supportedTargetLanguages: ["fr"],
  });
  assert.equal(tracks.state, "partial");
  assert.deepEqual(
    tracks.sourceTrack.map((segment) => segment.id),
    ["s1", "s2", "s3"],
  );
  assert.deepEqual(
    tracks.translatedTrack.map((segment) => [segment.id, segment.text]),
    [["s1", "Bonjour, Ana."]],
  );
  assert.deepEqual(
    tracks.issues.map((issue) => [issue.segmentId, issue.code]),
    [
      ["s1", "duplicate_translation"],
      ["s2", "missing_translation"],
      ["s3", "missing_translation"],
      ["s4", "bad_span"],
    ],
  );
});

test("WebVTT export and reload preserve ids, text and timings exactly at 0 ms", () => {
  const tracks = buildTranslatedCaptionTrack({
    sourceSegments,
    translations: french,
    sourceLanguage: "en",
    targetLanguage: "fr",
    supportedTargetLanguages: ["fr"],
    glossary: ["Ana"],
  });
  const vtt = formatCaptionVtt(tracks.translatedTrack);
  assert.match(vtt, /^WEBVTT\n/u);
  assert.match(vtt, /s2\n00:00:02\.400 --> 00:00:05\.000\nLe train part à 9:45 du quai 3\./u);
  const parsed = parseCaptionVtt(vtt);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(
    parsed.segments.map((segment) => [segment.id, segment.startMs, segment.endMs, segment.text]),
    tracks.translatedTrack.map((segment) => [segment.id, segment.startMs, segment.endMs, segment.text]),
  );
  const report = captionTimingReport(tracks.translatedTrack, parsed.segments, 0);
  assert.equal(report.allWithinTolerance, true);
  assert.deepEqual(
    report.segments.map((segment) => segment.worstOffsetMs),
    [0, 0, 0],
  );
});

test("SRT export and reload preserve timings and text in cue order", () => {
  const srt = formatCaptionSrt(sourceSegments);
  assert.match(srt, /1\n00:00:00,000 --> 00:00:02,000\nGood morning, Ana\./u);
  const parsed = parseCaptionSrt(srt);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(
    parsed.segments.map((segment) => [segment.id, segment.startMs, segment.endMs, segment.text]),
    [
      ["cue-1", 0, 2_000, "Good morning, Ana."],
      ["cue-2", 2_400, 5_000, "The train leaves at 9:45 from platform 3."],
      ["cue-3", 5_500, 8_000, "Bring 12 copies for Ana."],
    ],
  );
});

test("parsers report malformed input as errors and empty tracks export headers only", () => {
  assert.equal(formatCaptionSrt([]), "");
  assert.equal(formatCaptionVtt([]), "WEBVTT\n");
  assert.deepEqual(parseCaptionVtt(formatCaptionVtt([])), { segments: [], errors: [] });
  const badVtt = parseCaptionVtt("not a vtt file");
  assert.deepEqual(badVtt.segments, []);
  assert.equal(badVtt.errors.length, 1);
  const badSrt = parseCaptionSrt("1\nno timing here\nHello.\n\n2\n00:00:09,000 --> 00:00:08,000\nBackwards.");
  assert.deepEqual(badSrt.segments, []);
  assert.equal(badSrt.errors.length, 2);
  assert.equal(captionLanguageSupported("fr-CA", ["fr"]), true);
  assert.equal(captionLanguageSupported("sw", ["fr"]), false);
});
