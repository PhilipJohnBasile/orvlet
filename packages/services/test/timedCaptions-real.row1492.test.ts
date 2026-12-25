// Run with (opt-in; REAL local models, nothing is downloaded):
//   ORVLET_ROW1492_WHISPER=<faster-whisper-base snapshot folder> ORVLET_ROW1492_MODEL=<cached chat model id fragment>
//   ORVLET_ENGINE_EXECUTABLE=<orvlet-engine> [ORVLET_ROW1492_RECEIPT=<file.json>]
//   pnpm exec tsx --test packages/services/test/timedCaptions-real.row1492.test.ts
// Row 1492 real routes (specs/timed-translated-captions.md, "Real routes"): a two-language fixture
// spoken by macOS text-to-speech (no microphone) is transcribed by a real local Whisper checkpoint
// through the Orvlet Engine, every caption bound comes from Whisper forced alignment, and a real
// local chat model served by the same engine translates each line. Checks are measurements: the
// source track overlaps the measured reference spans within the stated tolerance, the translated
// track copies those spans, the mid-stream language change and the unsupported target are visible
// states, names and numbers survive (contract issues otherwise), and export/reload drifts 0 ms.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { encodePcm16Wav, monoOf, parsePcm16Wav } from "@orvlet/shared/dubbing-project";
import { captionTimingReport, type TimedCaptionSourceSegment } from "@orvlet/shared/timed-captions";
import { startOrvletEngineProcess } from "../../desktop/src/main/orvletEngineProcess.ts";
import {
  createEngineCaptionTranscriber,
  createModelCaptionTranslator,
  createOpenAiCompatibleCompletion,
} from "../src/captions/timedCaptionRoutes.js";
import { exportTimedCaptions, loadTimedCaptions } from "../src/captions/timedCaptionsExport.js";
import { produceTimedCaptions, type TimedCaptionTranslate } from "../src/captions/timedCaptionsService.js";
import { createOrvletEngineMediaService } from "../src/model-provider/orvletEngineMedia.js";

const env = process.env;
const whisper = env.ORVLET_ROW1492_WHISPER;
const modelMatch = env.ORVLET_ROW1492_MODEL;
const engineExecutable = env.ORVLET_ENGINE_EXECUTABLE ?? resolve(import.meta.dirname, "../../desktop/native/orvlet-engine/.build/release/orvlet-engine");
const skip = !whisper || !modelMatch
  ? "set ORVLET_ROW1492_WHISPER and ORVLET_ROW1492_MODEL to run the real routes"
  : !existsSync(engineExecutable)
    ? `no Orvlet Engine at ${engineExecutable}`
    : false;

/** The fixture: English source lines and the reference Spanish/French translations (written for this test). */
const FIXTURE = [
  { en: "Marie Curie moved to Paris in 1891.", ref: "Marie Curie se mudó a París en 1891." },
  { en: "She shared the prize with 2 other scientists.", ref: "Compartió el premio con otros 2 científicos." },
  { en: "Her notebooks are still kept in Paris.", ref: "Ses carnets sont toujours conservés à Paris." },
  { en: "The lab had 4 rooms and one window.", ref: "Le laboratoire avait 4 pièces et une fenêtre." },
];
const GLOSSARY = ["Marie Curie", "Paris"];
const TOLERANCE_MS = 400;
const RATE = 16_000;
const LEAD_MS = 600;
const GAP_MS = 1_200;

/** Speaks each line with `say` into 16 kHz WAV and joins them with silence; reference spans are measured. */
async function speakFixture(dir: string): Promise<{ wav: Uint8Array; reference: TimedCaptionSourceSegment[]; voice: string }> {
  const voices = execFileSync("/usr/bin/say", ["-v", "?"], { encoding: "utf8" });
  const voice = /^Samantha\s/mu.test(voices) ? "Samantha" : "";
  const parts: Float32Array[] = [new Float32Array(Math.round((LEAD_MS / 1_000) * RATE))];
  const reference: TimedCaptionSourceSegment[] = [];
  let offset = parts[0]!.length;
  for (const [index, line] of FIXTURE.entries()) {
    const file = join(dir, `line-${index + 1}.wav`);
    execFileSync("/usr/bin/say", [...(voice ? ["-v", voice] : []), "--file-format=WAVE", "--data-format=LEI16@16000", "-o", file, line.en]);
    const samples = monoOf(parsePcm16Wav(await readFile(file)));
    const threshold = 10 ** (-40 / 20);
    let first = 0;
    while (first < samples.length && Math.abs(samples[first]!) < threshold) first += 1;
    let last = samples.length - 1;
    while (last > first && Math.abs(samples[last]!) < threshold) last -= 1;
    reference.push({
      id: `seg-${index + 1}`,
      startMs: Math.round(((offset + first) / RATE) * 1_000),
      endMs: Math.round(((offset + last + 1) / RATE) * 1_000),
      text: line.en,
    });
    parts.push(samples);
    offset += samples.length;
    const gap = new Float32Array(Math.round((GAP_MS / 1_000) * RATE));
    parts.push(gap);
    offset += gap.length;
  }
  const joined = new Float32Array(offset);
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.length;
  }
  return { wav: encodePcm16Wav({ sampleRate: RATE, channels: [joined] }), reference, voice: voice || "system default" };
}

test("real Whisper + alignment + a real local chat model produce aligned, translated, reloadable captions (row 1492)", {
  skip,
  timeout: 30 * 60_000,
}, async () => {
  const work = await mkdtemp(join(tmpdir(), "orvlet-row1492-"));
  const token = randomBytes(32).toString("hex");
  const engine = await startOrvletEngineProcess({
    executablePath: engineExecutable,
    token,
    engineOptions: { home: env.HOME!, stateDirectory: join(work, "engine-state"), promptReuse: false, idleUnloadSeconds: 0 } as never,
    logger: { info() {}, warn() {} } as never,
    startTimeoutMs: 120_000,
  });
  try {
    const models = (await engine.request("listModels")) as Array<{ id: string }>;
    const found = models.find((candidate) => candidate.id.includes(modelMatch!));
    assert.ok(found, `a cached model matching ${modelMatch} is required; nothing is downloaded`);
    const loadStarted = performance.now();
    await engine.request("load", { model: found.id, contextTokens: 4_096 }, { timeoutMs: 600_000 });
    const loadMs = Math.round(performance.now() - loadStarted);
    const baseUrl = `http://127.0.0.1:${engine.port}/v1`;
    const media = createOrvletEngineMediaService({ endpoint: async () => ({ baseUrl, token, generation: 0 }) });
    const transcribe = createEngineCaptionTranscriber({ media, whisperModelPath: whisper! });
    const complete = createOpenAiCompatibleCompletion({ baseUrl, token, model: found.id });
    const calls: { segmentId: string; targetLanguage: string }[] = [];
    const modelTranslate = createModelCaptionTranslator({ complete, glossary: GLOSSARY });
    const translate: TimedCaptionTranslate = async (request) => {
      calls.push({ segmentId: request.segmentId, targetLanguage: request.targetLanguage });
      return modelTranslate(request);
    };

    const fixture = await speakFixture(work);
    await writeFile(join(work, "fixture.wav"), fixture.wav);
    const started = performance.now();
    const result = await produceTimedCaptions({
      media: { fileName: "fixture.wav", wav: fixture.wav },
      sourceLanguage: "en",
      targetLanguage: "es",
      supportedTargetLanguages: ["es", "fr"],
      targetLanguageChanges: [{ atSegmentId: "seg-3", targetLanguage: "fr" }],
      glossary: GLOSSARY,
      transcribe,
      translate,
    });
    const endToEndMs = Math.round(performance.now() - started);
    const timing = captionTimingReport(fixture.reference, result.tracks.sourceTrack, TOLERANCE_MS);

    // Unsupported target: a visible state and no model call.
    const unsupportedCalls = calls.length;
    const unsupported = await produceTimedCaptions({
      media: { fileName: "fixture.wav", wav: fixture.wav },
      sourceLanguage: "en",
      targetLanguage: "tlh",
      supportedTargetLanguages: ["es", "fr"],
      glossary: GLOSSARY,
      transcribe,
      translate,
    });

    const exportDir = join(work, "export");
    await exportTimedCaptions(exportDir, result);
    const reloaded = await loadTimedCaptions(exportDir);

    const receipt = {
      row: 1492,
      engine: { executable: engineExecutable, port: "loopback" },
      whisper,
      translationModel: found.id,
      translationModelLoadMs: loadMs,
      fixture: { voice: fixture.voice, sampleRate: RATE, durationMs: result.media.durationMs, reference: fixture.reference, referenceTranslations: FIXTURE.map((line) => line.ref) },
      toleranceMs: TOLERANCE_MS,
      sourceTrack: result.tracks.sourceTrack,
      translatedTrack: result.tracks.translatedTrack,
      state: result.tracks.state,
      issues: result.tracks.issues,
      languageRanges: result.tracks.languageRanges,
      timing,
      endToEndMs,
      translationCalls: calls.slice(0, unsupportedCalls),
      unsupported: { state: unsupported.tracks.state, issues: unsupported.tracks.issues, translationCalls: calls.length - unsupportedCalls },
      reload: { source: reloaded.sourceTiming, translated: reloaded.translatedTiming, parseErrors: reloaded.parseErrors },
    };
    if (env.ORVLET_ROW1492_RECEIPT) await writeFile(env.ORVLET_ROW1492_RECEIPT, `${JSON.stringify(receipt, null, 2)}\n`);

    assert.equal(result.tracks.sourceTrack.length, FIXTURE.length, "one caption per spoken line");
    assert.equal(timing.allWithinTolerance, true, `source spans within ${TOLERANCE_MS} ms of the measured reference: ${JSON.stringify(timing)}`);
    for (const segment of result.tracks.translatedTrack) {
      const source = result.tracks.sourceTrack.find((entry) => entry.id === segment.sourceSegmentId);
      assert.deepEqual([segment.startMs, segment.endMs], [source?.startMs, source?.endMs], "translation never re-times a caption");
      assert.ok((segment.latencyMs ?? -1) >= 0, "each translated line carries its measured latency");
    }
    assert.deepEqual(result.tracks.languageRanges, [
      { targetLanguage: "es", fromSegmentId: null },
      { targetLanguage: "fr", fromSegmentId: "seg-3" },
    ]);
    assert.deepEqual(calls.slice(0, unsupportedCalls).map((call) => call.targetLanguage), ["es", "es", "fr", "fr"]);
    assert.equal(unsupported.tracks.state, "unsupported-language");
    assert.equal(unsupported.tracks.translatedTrack.length, 0, "no wrong-language text for an unsupported target");
    assert.equal(calls.length - unsupportedCalls, 0, "an unsupported target spends no model call");
    // Names and numbers: a dropped name or changed number is an issue, never shown as translated.
    for (const segment of result.tracks.translatedTrack) {
      for (const term of GLOSSARY) {
        const source = result.tracks.sourceTrack.find((entry) => entry.id === segment.id)!;
        if (source.text.includes(term)) assert.ok(segment.text.includes(term));
      }
    }
    for (const report of [reloaded.sourceTiming, reloaded.translatedTiming]) {
      assert.equal(report.allWithinTolerance, true);
      assert.ok(report.segments.every((segment) => segment.worstOffsetMs === 0), "0 ms drift after export and reload");
    }
    assert.deepEqual(reloaded.parseErrors, []);
  } finally {
    await engine.stop();
    await rm(work, { recursive: true, force: true });
  }
});
