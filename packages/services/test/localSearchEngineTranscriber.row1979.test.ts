// Run with: pnpm exec tsx --tsconfig <abs>/packages/services/tsconfig.json --test packages/services/test/localSearchEngineTranscriber.row1979.test.ts
// specs/local-file-search.md, "Audio and video moments" (row 1979): the Local Host's engine-backed
// speech port with a stub engine (transcription + forced alignment) over a real WAV on disk, and the
// pass's behaviour when no speech route exists. No model, no network.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { encodePcm16Wav } from "@orvlet/shared/dubbing-project";
import { createLocalFileSearchService } from "../src/local-search/localFileSearchService.js";
import { createLocalSearchEngineTranscriber } from "../src/local-search/localSearchEngineTranscriber.js";
import { LocalSearchTranscribeUnavailableError } from "../src/local-search/localMediaTranscripts.js";
import type { OrvletEngineMediaService } from "../src/model-provider/orvletEngineMedia.js";

const WORDS = [
  { text: "the", start: 4.3, end: 4.5 },
  { text: "lighthouse", start: 4.5, end: 5.2 },
  { text: "renovation.", start: 5.2, end: 6.0 },
];

function engine() {
  const calls: string[] = [];
  const media = {
    calls,
    transcribe: async (request: { whisperModelPath?: string }) => {
      calls.push(`transcribe:${request.whisperModelPath}`);
      return { text: "the lighthouse renovation." };
    },
    alignTranscript: async (request: { transcript: string; whisperModelPath?: string }) => {
      calls.push(`align:${request.whisperModelPath}`);
      return {
        format: "json",
        alignment: { model: "stub", text: request.transcript, durationSeconds: 8, language: "en", words: WORDS, mismatches: { unmatchedTranscriptWords: 0, extraRecognizedWords: 0 } },
      };
    },
  };
  return media as unknown as Pick<OrvletEngineMediaService, "transcribe" | "alignTranscript"> & { calls: string[] };
}

async function library(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row1979-engine-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, "library");
  await mkdir(folder, { recursive: true });
  const wav = join(folder, "podcast.wav");
  await writeFile(wav, encodePcm16Wav({ sampleRate: 16_000, channels: [new Float32Array(8 * 16_000).fill(0.05)] }));
  return { root, folder, wav };
}

test("the port turns a WAV into measured spans with the user's Whisper folder", async (t) => {
  const { wav } = await library(t);
  const media = engine();
  const port = createLocalSearchEngineTranscriber({ media: () => media, whisperModelPath: async () => " /models/whisper-small " });
  const spoken = await port(wav);
  assert.deepEqual(spoken.segments, [{ s: 4.3, e: 6, text: "the lighthouse renovation." }]);
  assert.deepEqual(media.calls, ["transcribe:/models/whisper-small", "align:/models/whisper-small"]);
});

test("no engine or no Whisper folder is 'unavailable', not a failure, and no engine call is made", async (t) => {
  const { wav } = await library(t);
  const media = engine();
  await assert.rejects(
    createLocalSearchEngineTranscriber({ media: () => undefined, whisperModelPath: async () => "/w" })(wav),
    (error) => error instanceof LocalSearchTranscribeUnavailableError && /Orvlet Engine/.test(error.message),
  );
  await assert.rejects(
    createLocalSearchEngineTranscriber({ media: () => media, whisperModelPath: async () => undefined })(wav),
    (error) => error instanceof LocalSearchTranscribeUnavailableError && /Whisper folder/.test(error.message),
  );
  assert.deepEqual(media.calls, []);
});

test("a pass without a speech route indexes by name with no error, then transcribes once a route exists", async (t) => {
  const f = await library(t);
  const media = engine();
  let whisper: string | undefined;
  const logs: string[] = [];
  const service = createLocalFileSearchService({
    directory: join(f.root, "data"),
    transcribe: createLocalSearchEngineTranscriber({ media: () => media, whisperModelPath: async () => whisper }),
    log: (message) => logs.push(message),
  });
  await service.setLocalSearchSettings({ enabled: true, folders: [f.folder] });
  await service.idle();
  let status = await service.getLocalSearchStatus();
  assert.equal(status.files.audio, 1);
  assert.equal(status.lastPass?.errors, 0, "unavailability is not an error");
  assert.ok(logs.includes("speech search unavailable"));
  const byName = await service.searchLocalFiles({ query: "podcast" });
  assert.equal(byName.results[0]?.name, "podcast.wav");
  assert.equal((await service.searchLocalFiles({ query: "lighthouse renovation" })).results.length, 0, "no spoken text yet");

  whisper = "/models/whisper-small";
  // The file is unchanged and has no transcript yet, so the next pass transcribes it.
  await service.reindexLocalSearch();
  await service.idle();
  status = await service.getLocalSearchStatus();
  assert.equal(status.lastPass?.errors, 0);
  const found = await service.searchLocalFiles({ query: "lighthouse renovation" });
  assert.equal(found.results[0]?.name, "podcast.wav");
  assert.equal(found.results[0]?.moments?.[0]?.timeSeconds, 4.3);
  service.dispose();
});
