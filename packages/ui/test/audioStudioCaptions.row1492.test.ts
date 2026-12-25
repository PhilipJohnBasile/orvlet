// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/audioStudioCaptions.row1492.test.ts
// The two-track caption display (specs/timed-translated-captions.md, "In the app", row 1492): one
// row per source caption with its translation and latency or the issue that kept it out, the state
// banner, the language ranges (a mid-stream change shown where it starts) and the drift line.
import assert from "node:assert/strict";
import test from "node:test";
import type { CaptionsDetail } from "@orvlet/shared/audio-studio";
import { buildCaptionDisplay, formatCaptionTime } from "../src/design-canvas/audioStudioCaptionsModel.js";

function detail(overrides: Partial<CaptionsDetail> = {}): CaptionsDetail {
  return {
    kind: "captions-detail",
    captions: {
      id: "cap-00000001",
      title: "Station",
      createdAt: "2026-10-20T10:00:00.000Z",
      dir: "/p/audio-studio/captions/cap-00000001",
      source: { fileName: "clip.mp4", bytes: 10, sha256: "a".repeat(64), intake: "ffmpeg", durationMs: 6_000 },
      sourceLanguage: "en",
      targetLanguage: "fr",
      change: { fromCaption: 3, targetLanguage: "de" },
      glossary: ["Ana"],
      model: "local/qwen3-4b",
      supportedTargetLanguages: ["fr", "de"],
    },
    state: "partial",
    sourceTrack: [
      { id: "seg-1", startMs: 100, endMs: 1_500, text: "Good morning, Ana." },
      { id: "seg-2", startMs: 2_000, endMs: 4_000, text: "The train leaves at 9:45." },
      { id: "seg-3", startMs: 4_600, endMs: 5_600, text: "See you Ana." },
    ],
    translatedTrack: [
      { id: "seg-1", sourceSegmentId: "seg-1", startMs: 100, endMs: 1_500, text: "Bonjour, Ana.", targetLanguage: "fr", latencyMs: 120 },
      { id: "seg-2", sourceSegmentId: "seg-2", startMs: 2_000, endMs: 4_000, text: "Le train part à 9:45.", targetLanguage: "fr", latencyMs: 90 },
    ],
    issues: [{ segmentId: "seg-3", code: "glossary_term_missing", message: "The translation dropped Ana." }],
    languageRanges: [
      { targetLanguage: "fr", fromSegmentId: null },
      { targetLanguage: "de", fromSegmentId: "seg-3" },
    ],
    drift: { sourceWorstMs: 0, translatedWorstMs: 0, allWithinZero: true, parseErrors: 0 },
    files: { manifest: "/m", sourceSrt: "/s.srt", sourceVtt: "/s.vtt", translatedSrt: "/t.srt", translatedVtt: "/t.vtt" },
    ...overrides,
  };
}

test("rows pair each source caption with its translation or its issue; the change is marked where it starts", () => {
  const display = buildCaptionDisplay(detail());
  assert.deepEqual(
    display.rows.map((row) => [row.index, row.source, row.translated?.text ?? null, row.translated?.latencyMs ?? null, row.issue?.code ?? null, row.rangeLanguage]),
    [
      [1, "Good morning, Ana.", "Bonjour, Ana.", 120, null, "fr"],
      [2, "The train leaves at 9:45.", "Le train part à 9:45.", 90, null, null],
      [3, "See you Ana.", null, null, "glossary_term_missing", "de"],
    ],
  );
  assert.equal(display.state, "partial");
  assert.match(display.banner, /Some captions are not translated/u);
  assert.equal(display.ranges, "fr from caption 1, then de from caption 3");
  assert.deepEqual(display.latency, { count: 2, medianMs: 105, worstMs: 120 });
  assert.equal(display.drift, "Export and reload: 0 ms drift on both tracks.");
});

test("the unsupported-language state shows every line with its reason and no latency", () => {
  const display = buildCaptionDisplay(
    detail({
      state: "unsupported-language",
      translatedTrack: [],
      issues: ["seg-1", "seg-2", "seg-3"].map((segmentId) => ({ segmentId, code: "unsupported_language" as const, message: "tlh is not supported." })),
      languageRanges: [{ targetLanguage: "tlh", fromSegmentId: null }],
    }),
  );
  assert.ok(display.rows.every((row) => row.translated === null && row.issue?.code === "unsupported_language"));
  assert.equal(display.latency, null);
  assert.match(display.banner, /does not support the target language/u);
  assert.equal(formatCaptionTime(65_432), "1:05.432");
});
