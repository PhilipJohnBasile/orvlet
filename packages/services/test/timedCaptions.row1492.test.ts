// Run with: pnpm exec tsx --test packages/services/test/timedCaptions.row1492.test.ts
// Timed source + translated captions pipeline (specs/timed-translated-captions.md, row 1492):
// a synthetic WAV fixture generated here, fake transcription/translation ports, aligned tracks,
// folder export, reload, and 0 ms timing reports. No model, no microphone, no listening review.
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { encodePcm16Wav } from "@orvlet/shared/dubbing-project";
import { exportTimedCaptions, loadTimedCaptions } from "../src/captions/timedCaptionsExport.js";
import { produceTimedCaptions, TimedCaptionsError } from "../src/captions/timedCaptionsService.js";

const RATE = 16_000;
const DURATION_MS = 8_000;

/** Synthetic fixture media: 8 s mono WAV with tone bursts inside each caption span. */
function fixtureWav(): Uint8Array {
  const samples = new Float32Array((DURATION_MS / 1000) * RATE);
  const bursts: [number, number, number][] = [
    [0, 2_000, 440],
    [2_400, 5_000, 554],
    [5_500, 8_000, 659],
  ];
  for (const [startMs, endMs, frequency] of bursts) {
    const from = Math.round((startMs / 1000) * RATE);
    const to = Math.round((endMs / 1000) * RATE);
    for (let index = from; index < to; index += 1) {
      samples[index] = 0.3 * Math.sin((2 * Math.PI * frequency * (index - from)) / RATE);
    }
  }
  return encodePcm16Wav({ sampleRate: RATE, channels: [samples] });
}

const SOURCE_SEGMENTS = [
  { id: "s1", startMs: 0, endMs: 2_000, text: "Good morning, Ana." },
  { id: "s2", startMs: 2_400, endMs: 5_000, text: "The train leaves at 9:45 from platform 3." },
  { id: "s3", startMs: 5_500, endMs: 8_000, text: "Bring 12 copies for Ana." },
];

const FRENCH: Record<string, string> = {
  "Good morning, Ana.": "Bonjour, Ana.",
  "The train leaves at 9:45 from platform 3.": "Le train part à 9:45 du quai 3.",
  "Bring 12 copies for Ana.": "Apporte 12 copies pour Ana.",
};

function baseOptions(overrides: Record<string, unknown> = {}) {
  const translateCalls: { segmentId: string; targetLanguage: string }[] = [];
  return {
    translateCalls,
    options: {
      media: { fileName: "fixture.wav", wav: fixtureWav() },
      sourceLanguage: "en",
      targetLanguage: "fr",
      supportedTargetLanguages: ["fr", "de"],
      glossary: ["Ana"],
      transcribe: async () => SOURCE_SEGMENTS,
      translate: async (request: { segmentId: string; text: string; targetLanguage: string }) => {
        translateCalls.push({ segmentId: request.segmentId, targetLanguage: request.targetLanguage });
        const text = FRENCH[request.text];
        if (!text) throw new Error(`No fake translation for: ${request.text}`);
        return text;
      },
      ...overrides,
    },
  };
}

describe("produceTimedCaptions over fixture media", () => {
  it("yields aligned source and translated tracks whose timings survive export and reload", async () => {
    const { options, translateCalls } = baseOptions();
    const result = await produceTimedCaptions(options);
    assert.equal(result.media.durationMs, DURATION_MS);
    assert.equal(result.media.sampleRate, RATE);
    assert.equal(result.tracks.state, "ready");
    assert.deepEqual(result.tracks.issues, []);
    assert.deepEqual(result.failedTranslationSegmentIds, []);
    assert.deepEqual(translateCalls, [
      { segmentId: "s1", targetLanguage: "fr" },
      { segmentId: "s2", targetLanguage: "fr" },
      { segmentId: "s3", targetLanguage: "fr" },
    ]);
    // Translated spans are the source spans, unchanged, with measured latencies present.
    assert.deepEqual(
      result.tracks.translatedTrack.map((segment) => [segment.id, segment.startMs, segment.endMs]),
      SOURCE_SEGMENTS.map((segment) => [segment.id, segment.startMs, segment.endMs]),
    );
    assert.ok(result.tracks.translatedTrack.every((segment) => segment.latencyMs !== undefined));
    // In-memory round trip at 0 ms.
    assert.deepEqual(result.roundTrip.parseErrors, []);
    assert.equal(result.roundTrip.source.allWithinTolerance, true);
    assert.equal(result.roundTrip.translated.allWithinTolerance, true);

    // Folder export, then reload: timings and text survive on disk too.
    const directory = await mkdtemp(join(tmpdir(), "orvlet-captions-1492-"));
    const files = await exportTimedCaptions(directory, result);
    assert.match(await readFile(files.sourceSrt, "utf8"), /00:00:02,400 --> 00:00:05,000/u);
    assert.match(await readFile(files.translatedVtt, "utf8"), /Le train part à 9:45 du quai 3\./u);
    const loaded = await loadTimedCaptions(directory);
    assert.deepEqual(loaded.parseErrors, []);
    assert.equal(loaded.manifest.state, "ready");
    assert.equal(loaded.sourceTiming.allWithinTolerance, true);
    assert.equal(loaded.translatedTiming.allWithinTolerance, true);
    assert.deepEqual(
      loaded.translatedTiming.segments.map((segment) => segment.worstOffsetMs),
      [0, 0, 0],
    );
    assert.deepEqual(
      loaded.translatedTrack.map((segment) => segment.text),
      result.tracks.translatedTrack.map((segment) => segment.text),
    );
  });

  it("spends no translation call on an unsupported target and reports the named state", async () => {
    const { options, translateCalls } = baseOptions({ targetLanguage: "sw" });
    const result = await produceTimedCaptions(options);
    assert.deepEqual(translateCalls, []);
    assert.equal(result.tracks.state, "unsupported-language");
    assert.deepEqual(result.tracks.translatedTrack, []);
    assert.equal(result.exports.translatedVtt, "WEBVTT\n");
    assert.equal(result.exports.translatedSrt, "");
  });

  it("refuses non-WAV media and transcription segments outside the clip before translating", async () => {
    const notWav = baseOptions({ media: { fileName: "clip.mp4", wav: new Uint8Array([0, 1, 2, 3]) } });
    await assert.rejects(
      produceTimedCaptions(notWav.options),
      (error: unknown) => error instanceof TimedCaptionsError && error.code === "invalid_media",
    );
    const outside = baseOptions({
      transcribe: async () => [{ id: "s9", startMs: 7_000, endMs: 9_500, text: "Too late." }],
    });
    await assert.rejects(
      produceTimedCaptions(outside.options),
      (error: unknown) => error instanceof TimedCaptionsError && error.code === "outside_clip",
    );
    assert.deepEqual(outside.translateCalls, []);
  });

  it("a failed translation yields partial with the segment missing, never invented text", async () => {
    const { options } = baseOptions({
      translate: async (request: { segmentId: string; text: string }) => {
        if (request.segmentId === "s2") throw new Error("route unavailable");
        return FRENCH[request.text]!;
      },
    });
    const result = await produceTimedCaptions(options);
    assert.equal(result.tracks.state, "partial");
    assert.deepEqual(result.failedTranslationSegmentIds, ["s2"]);
    assert.deepEqual(
      result.tracks.translatedTrack.map((segment) => segment.id),
      ["s1", "s3"],
    );
    assert.deepEqual(
      result.tracks.issues.map((issue) => [issue.segmentId, issue.code]),
      [["s2", "missing_translation"]],
    );
  });
});
