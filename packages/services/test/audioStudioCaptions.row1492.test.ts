// Run with: pnpm exec tsx --test packages/services/test/audioStudioCaptions.row1492.test.ts
// Captions in the audio studio (specs/timed-translated-captions.md, "In the app", row 1492): the
// real Host request path with a stub engine port (transcription + forced alignment) and a stub
// workspace text generation. Both tracks are written and read back from disk; latency is measured;
// an unsupported target spends no model call; a glossary miss and a mid-stream change are visible;
// missing routes refuse before any work; cancellation writes nothing. No model, no network.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AudioStudioRequest, AudioStudioResponse, CaptionsDetail } from "@orvlet/shared/audio-studio";
import { encodePcm16Wav } from "@orvlet/shared/dubbing-project";
import { createAudioStudio, type CaptionTextGenerate } from "../src/audio-studio/audioStudio.js";
import type { CaptionHostContext } from "../src/audio-studio/captions.js";

const WORDS = [
  { text: "Good", start: 0.1, end: 0.4 },
  { text: "morning,", start: 0.45, end: 0.9 },
  { text: "Ana.", start: 0.95, end: 1.5 },
  { text: "The", start: 2.0, end: 2.2 },
  { text: "train", start: 2.25, end: 2.6 },
  { text: "leaves", start: 2.65, end: 3.0 },
  { text: "at", start: 3.05, end: 3.2 },
  { text: "9:45.", start: 3.25, end: 4.0 },
  { text: "See", start: 4.6, end: 4.8 },
  { text: "you", start: 4.85, end: 5.0 },
  { text: "Ana.", start: 5.05, end: 5.6 },
];

const TRANSLATIONS: Record<string, Record<string, string>> = {
  fr: { "Good morning, Ana.": "Bonjour, Ana.", "The train leaves at 9:45.": "Le train part à 9:45.", "See you Ana.": "À bientôt Ana." },
  // The German model "forgets" the glossary name: the line must be refused, not shown.
  de: { "See you Ana.": "Bis bald, Anna." },
};

function media(): CaptionHostContext["media"] & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    transcribe: async (request) => {
      calls.push(`transcribe:${request.whisperModelPath}:${request.language ?? ""}`);
      return { text: WORDS.map((word) => word.text).join(" ") } as Awaited<ReturnType<NonNullable<CaptionHostContext["media"]>["transcribe"]>>;
    },
    alignTranscript: async (request) => {
      calls.push(`align:${request.whisperModelPath}`);
      return {
        format: "json",
        alignment: { model: "stub", text: request.transcript, durationSeconds: 6, language: "en", words: WORDS, mismatches: { unmatchedTranscriptWords: 0, extraRecognizedWords: 0 } },
      } as Awaited<ReturnType<NonNullable<CaptionHostContext["media"]>["alignTranscript"]>>;
    },
  };
}

async function fixture(t: test.TestContext, options: { engine?: boolean; whisper?: boolean; generate?: CaptionTextGenerate } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-captions-studio-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const project = join(base, "project");
  await mkdir(project, { recursive: true });
  const whisper = join(base, "models", "whisper");
  await mkdir(whisper, { recursive: true });
  const wav = join(base, "clip.wav");
  await writeFile(wav, encodePcm16Wav({ sampleRate: 16_000, channels: [new Float32Array(6 * 16_000).fill(0.05)] }));
  const engine = media();
  const generated: Array<{ prompt: string; selection: unknown; workspacePath: string; querySource: string }> = [];
  const generate: CaptionTextGenerate =
    options.generate ??
    (async (params) => {
      generated.push({ prompt: params.prompt, selection: params.selection, workspacePath: params.workspacePath, querySource: params.querySource });
      await new Promise((resolve) => setTimeout(resolve, 15));
      const language = /to (\w+)\./u.exec(params.prompt)?.[1] ?? "";
      const line = params.prompt.split("Subtitle line:\n")[1] ?? "";
      return { text: `"${TRANSLATIONS[language]?.[line] ?? ""}"` };
    });
  const studio = createAudioStudio(async ({ taskId }) => taskId === "task-1", {
    routesFile: () => join(base, "data", "routes.json"),
    cli: () => null,
    ...(options.engine === false ? {} : { captionMedia: engine }),
    generateText: generate,
    captionIntakeTools: async () => ({ ffmpeg: null, afconvert: null }),
  });
  const call = <T extends AudioStudioResponse>(request: AudioStudioRequest) => studio.handle({ taskId: "task-1", workspacePath: project, request }) as Promise<T>;
  await call({ kind: "saveRoutes", config: { version: 1, models: options.whisper === false ? {} : { whisper } } });
  return { base, project, wav, whisper, engine, generated, call };
}

const SELECTION = { providerId: "local", modelId: "qwen3-4b" };

test("produce captions: both tracks on disk, latency, glossary refusal, a mid-stream change, list and read", async (t) => {
  const f = await fixture(t);
  const detail = await f.call<CaptionsDetail>({
    kind: "produceCaptions",
    title: "Station",
    sourcePath: f.wav,
    sourceLanguage: "en",
    targetLanguage: "fr",
    change: { fromCaption: 3, targetLanguage: "de" },
    glossary: ["Ana"],
    selection: SELECTION,
  });
  assert.equal(detail.kind, "captions-detail");
  assert.deepEqual(f.engine.calls, [`transcribe:${f.whisper}:en`, `align:${f.whisper}`], "transcribed and aligned with the Whisper folder");
  assert.deepEqual(
    detail.sourceTrack.map((segment) => [segment.startMs, segment.endMs, segment.text]),
    [
      [100, 1_500, "Good morning, Ana."],
      [2_000, 4_000, "The train leaves at 9:45."],
      [4_600, 5_600, "See you Ana."],
    ],
  );
  assert.deepEqual(detail.translatedTrack.map((segment) => [segment.sourceSegmentId, segment.text, segment.targetLanguage, segment.startMs, segment.endMs]), [
    ["seg-1", "Bonjour, Ana.", "fr", 100, 1_500],
    ["seg-2", "Le train part à 9:45.", "fr", 2_000, 4_000],
  ]);
  assert.ok(detail.translatedTrack.every((segment) => typeof segment.latencyMs === "number" && segment.latencyMs >= 10), "measured latency per line");
  assert.equal(detail.state, "partial");
  assert.deepEqual(detail.issues.map((issue) => [issue.segmentId, issue.code]), [["seg-3", "glossary_term_missing"]]);
  assert.deepEqual(detail.languageRanges, [
    { targetLanguage: "fr", fromSegmentId: null },
    { targetLanguage: "de", fromSegmentId: "seg-3" },
  ]);
  assert.deepEqual(detail.drift, { sourceWorstMs: 0, translatedWorstMs: 0, allWithinZero: true, parseErrors: 0 });
  assert.equal(detail.captions.source.intake, "wav");
  assert.equal(detail.captions.model, "local/qwen3-4b");
  assert.equal(f.generated.length, 3);
  assert.ok(f.generated.every((entry) => entry.querySource === "timed-captions" && entry.workspacePath === f.project));
  assert.deepEqual(f.generated[0]!.selection, SELECTION);
  assert.match(f.generated[0]!.prompt, /Keep these names exactly as written: Ana\./u);
  for (const file of Object.values(detail.files)) assert.ok(existsSync(file), `${file} exists`);
  assert.match(await readFile(detail.files.translatedVtt, "utf8"), /00:00:00\.100 --> 00:00:01\.500/u);
  const listed = await f.call<{ kind: "captions"; captions: Array<{ id: string; state: string; captions: number }> }>({ kind: "listCaptions" });
  assert.deepEqual(listed.captions.map((entry) => [entry.id, entry.state, entry.captions]), [[detail.captions.id, "partial", 3]]);
  const read = await f.call<CaptionsDetail>({ kind: "readCaptions", captionsId: detail.captions.id });
  assert.deepEqual(read, detail, "reading back gives the same display data");
});

test("an unsupported target spends no model call and shows unsupported-language", async (t) => {
  const f = await fixture(t);
  const detail = await f.call<CaptionsDetail>({ kind: "produceCaptions", title: "Klingon", sourcePath: f.wav, sourceLanguage: "en", targetLanguage: "tlh", glossary: [], selection: SELECTION });
  assert.equal(detail.state, "unsupported-language");
  assert.equal(detail.translatedTrack.length, 0);
  assert.deepEqual([...new Set(detail.issues.map((issue) => issue.code))], ["unsupported_language"]);
  assert.equal(f.generated.length, 0, "no translation call");
});

test("missing routes are refused before any work; invalid requests too", async (t) => {
  const noWhisper = await fixture(t, { whisper: false });
  await assert.rejects(noWhisper.call({ kind: "produceCaptions", title: "x", sourcePath: noWhisper.wav, sourceLanguage: "en", targetLanguage: "fr", glossary: [], selection: SELECTION }), /Whisper folder/u);
  assert.equal(noWhisper.engine.calls.length, 0);
  const noEngine = await fixture(t, { engine: false });
  await assert.rejects(noEngine.call({ kind: "produceCaptions", title: "x", sourcePath: noEngine.wav, sourceLanguage: "en", targetLanguage: "fr", glossary: [], selection: SELECTION }), /Orvlet Engine/u);
  await assert.rejects(noEngine.call({ kind: "produceCaptions", title: "x", sourcePath: noEngine.wav, sourceLanguage: "english!", targetLanguage: "fr", glossary: [], selection: SELECTION }), /not valid/u);
  await assert.rejects(noEngine.call({ kind: "readCaptions", captionsId: "../escape" }), /not valid/u);
  // A non-WAV file without ffmpeg or afconvert is refused (the stub tools are absent).
  await writeFile(join(noWhisper.base, "clip.mp4"), "not really a video");
  const f = await fixture(t);
  await assert.rejects(f.call({ kind: "produceCaptions", title: "x", sourcePath: join(noWhisper.base, "clip.mp4"), sourceLanguage: "en", targetLanguage: "fr", glossary: [], selection: SELECTION }), /neither ffmpeg nor macOS afconvert/u);
  assert.equal(existsSync(join(f.project, "audio-studio", "captions")), false, "nothing was written");
});

test("cancelling a production stops at the next line and writes nothing", async (t) => {
  let release: (() => void) | null = null;
  const started = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = await fixture(t, {
    generate: async (params) =>
      new Promise((_resolve, reject) => {
        release?.();
        params.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      }),
  });
  const running = f.call({ kind: "produceCaptions", title: "x", sourcePath: f.wav, sourceLanguage: "en", targetLanguage: "fr", glossary: [], selection: SELECTION, jobId: "job-cap1" });
  await started;
  const cancelled = await f.call<{ kind: "cancelled"; cancelled: boolean }>({ kind: "cancel", jobId: "job-cap1" });
  assert.equal(cancelled.cancelled, true);
  await assert.rejects(running, (error: unknown) => error instanceof Error && error.name === "AbortError");
  const folders = await readdir(join(f.project, "audio-studio", "captions")).catch(() => []);
  assert.deepEqual(folders, [], "no captions folder after a cancel");
});
