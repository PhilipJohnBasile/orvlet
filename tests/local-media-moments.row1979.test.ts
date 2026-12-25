// Run with: pnpm exec tsx --test tests/local-media-moments.row1979.test.ts
// specs/local-file-search.md, "Audio and video moments" (ledger row 1979): the Local Host service
// with a FAKE meaning model, a FAKE transcribe port and a fake frame helper: exact transcript
// strings first, reciprocal-rank fusion of frames and segments in one shared space, exact search
// with no meaning model, incremental transcription/embedding and the bounds. The real CLIP +
// Whisper run is tests/local-media-moments-real.row1979.test.ts.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { findMediaMoments } from "../packages/shared/src/local-media-moments.ts";
import { boundSegments, embedSegments } from "../packages/services/src/local-search/localMediaTranscripts.ts";
import { createLocalFileSearchService, type LocalSearchMeaningPort } from "../packages/services/src/local-search/localFileSearchService.ts";
import type { MediaSegment } from "../packages/shared/src/local-media-moments.ts";

const LH = [1, 0, 0, 0]; // "lighthouse renovation" in the fake shared space
const TRACTOR = [0, 1, 0, 0]; // "red tractor" spoken
const VOLCANO = [0, 0, 1, 0]; // the volcano scene drawn in frames
const BUDGET = [0, 0, 0, 1]; // "budget meeting" as a query, meaning-only
/** A unit vector at `degrees` from [1,0,0,0] in the 1-2 plane: cosine with [1,0,0,0] is cos(degrees). */
const atAngle = (degrees: number): [number, number, number, number] => {
  const radians = (degrees * Math.PI) / 180;
  return [Math.cos(radians), Math.sin(radians), 0, 0];
};

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row1979-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const library = join(root, "library");
  await mkdir(library, { recursive: true });
  await writeFile(join(library, "podcast.m4a"), "audio:podcast");
  await writeFile(join(library, "scene.mp4"), "video:scene");
  // The frame helper: red at 1 s, volcano at 6 s.
  const helper = join(root, "frames.sh");
  await writeFile(
    helper,
    `#!/bin/sh\nout="$4"\nprintf 'image:red' > "$out/f0.jpg"\nprintf 'image:volcano' > "$out/f1.jpg"\necho "{\\"ok\\":true,\\"durationSeconds\\":10,\\"frames\\":[{\\"timeSeconds\\":1,\\"path\\":\\"$out/f0.jpg\\"},{\\"timeSeconds\\":6,\\"path\\":\\"$out/f1.jpg\\"}]}"\n`,
  );
  await chmod(helper, 0o755);
  return { root, library, helper };
}

/** A fake transcribe port: the podcast says three lines; the video says one. */
function fakeTranscribe() {
  const calls: string[] = [];
  const lines: Record<string, Array<{ s: number; e: number; text: string }>> = {
    "podcast.m4a": [
      { s: 0.5, e: 2.4, text: "today's meeting covered the harbour budget" },
      { s: 4.3, e: 6.9, text: "the lighthouse renovation is nearly done" },
      { s: 8.0, e: 10.0, text: "next week we discuss tides" },
    ],
    "scene.mp4": [{ s: 3.1, e: 5.0, text: "a red tractor crosses the field" }],
  };
  const port = async (path: string) => {
    calls.push(path.split("/").pop()!);
    return { segments: lines[path.split("/").pop()!] ?? [] };
  };
  return { port, calls };
}

/** A fake meaning model: text gets a topic vector, image bytes map to a scene vector. */
function fakeMeaning(model = "library/clip/_root"): LocalSearchMeaningPort & { calls: number; current: string | null } {
  const port = {
    calls: 0,
    current: model as string | null,
    async model() {
      return port.current ? { model: port.current } : { unavailable: "No image-text (CLIP) model is chosen." };
    },
    async embed(_model: string, inputs: Parameters<LocalSearchMeaningPort["embed"]>[1]) {
      port.calls += 1;
      return {
        identity: "sha256:fixture",
        vectors: inputs.map((input) => {
          const content = input.type === "text" ? input.text : Buffer.from(input.bytes).toString();
          if (/lighthouse|renovation/iu.test(content)) return LH;
          if (/tractor/iu.test(content)) return TRACTOR;
          if (/volcano/iu.test(content)) return VOLCANO;
          if (/budget|harbour finance/iu.test(content)) return BUDGET;
          return [0, 0, 0, 0];
        }),
      };
    },
  };
  return port;
}

test("findMediaMoments: exact words first, then rank fusion of frames and segments", () => {
  // Query direction [1,0,0,0]; each candidate sits at a known angle, so its cosine is known.
  const segments: MediaSegment[] = [
    { s: 6.0, e: 8.0, text: "the lighthouse renovation is nearly done", v: LH }, // cosine 1
    { s: 1.0, e: 3.0, text: "harbour finance update", v: atAngle(50) }, // cosine ~0.643, above the 0.6 segment floor
    { s: 9.0, e: 10.0, text: "weather report", v: atAngle(80) }, // cosine ~0.17, below the floor
  ];
  const frames = [
    { t: 5, v: atAngle(35) }, // cosine ~0.819, rank 1 among frames
    { t: 2, v: atAngle(80) }, // cosine ~0.17, below the frame floor
  ];
  // An exact string, case-insensitive, ranks first and carries both labels when meaning agrees.
  const exact = findMediaMoments({ query: "LIGHTHOUSE renovation", queryVector: LH, frames, segments });
  assert.deepEqual(exact[0], { timeSeconds: 6, endSeconds: 8, source: "transcript", matchedBy: ["text", "meaning"], text: "the lighthouse renovation is nearly done" });
  assert.equal(exact[1]!.source, "frame", "the best frame fuses in behind the exact hit");

  // Meaning-only: frames and segments rank separately, then fuse by reciprocal rank (k = 60).
  // Rank-1 segment (1/61 @ s=6) and rank-1 frame (1/61 @ t=5) tie; the earlier time wins, then
  // the rank-2 segment (1/62 @ s=1). The below-floor frame and segment never appear.
  const fused = findMediaMoments({ query: "a finance volcano", queryVector: LH, frames, segments });
  assert.deepEqual(
    fused.map((moment) => [moment.source, moment.timeSeconds, moment.matchedBy]),
    [
      ["frame", 5, ["meaning"]],
      ["transcript", 6, ["meaning"]],
      ["transcript", 1, ["meaning"]],
    ],
  );
});

test("boundSegments and embedSegments: bounds and abort", async () => {
  const many = Array.from({ length: 2_100 }, (_, index) => ({ s: 2_100 - index, e: 2_101 - index, text: ` line ${index} ` }));
  many.push({ s: 3 * 60 * 60, e: 3 * 60 * 61, text: "after the transcription limit" });
  many.push({ s: 1, e: 2, text: "   " });
  const bounded = boundSegments(many);
  assert.equal(bounded.length, 2_000, "at most 2,000 segments per file");
  assert.deepEqual(bounded[0], { s: 1, e: 2, text: "line 2099" }, "sorted by start, trimmed, empty spans dropped");
  assert.ok(bounded.every((segment) => segment.s < 2 * 60 * 60), "nothing after the transcription limit is kept");
  const clipped = boundSegments([{ s: 0, e: 1, text: "x".repeat(500) }]);
  assert.equal(clipped[0]!.text.length, 300, "segment text is cut to 300 characters");

  const embedded = await embedSegments([{ s: 0, e: 1, text: "a" }, { s: 1, e: 2, text: "b" }], async (texts) => texts.map((_, index) => [index]));
  assert.deepEqual(embedded, [
    { s: 0, e: 1, text: "a", v: [0] },
    { s: 1, e: 2, text: "b", v: [1] },
  ]);
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(await embedSegments([{ s: 0, e: 1, text: "a" }], async () => [[0]], aborted.signal), undefined, "an aborted pass stores nothing");
});

test("a query finds the moment: exact transcript, fused frame, spoken by meaning, no model, incremental", async (t) => {
  const f = await fixture(t);
  const transcribe = fakeTranscribe();
  const meaning = fakeMeaning();
  const service = createLocalFileSearchService({
    directory: join(f.root, "data"),
    meaning,
    frameHelperPath: async () => f.helper,
    transcribe: transcribe.port,
  });
  await service.setLocalSearchSettings({ enabled: true, folders: [f.library] });
  await service.idle();
  const status = await service.getLocalSearchStatus();
  assert.deepEqual(status.files, { document: 0, image: 0, video: 1, audio: 1 });
  assert.equal(status.withMeaning, 2, "both media carry segment vectors");

  // Acceptance 1: "lighthouse renovation" returns the podcast with a transcript moment at 4.3 s.
  const lighthouse = await service.searchLocalFiles({ query: "lighthouse renovation" });
  const podcast = lighthouse.results.find((result) => result.name === "podcast.m4a")!;
  assert.ok(podcast, JSON.stringify(lighthouse.results));
  assert.ok(podcast.matchedBy.includes("text"));
  assert.equal(podcast.snippet, "the lighthouse renovation is nearly done");
  assert.equal(podcast.frameTimeSeconds, 4.3);
  assert.equal(podcast.moments?.[0]?.timeSeconds, 4.3);

  // Acceptance 2: "a volcano" returns a frame moment after 3.1 s (the fake's volcano frame is 6 s).
  const volcano = await service.searchLocalFiles({ query: "a volcano" });
  const scene = volcano.results.find((result) => result.name === "scene.mp4")!;
  assert.ok(scene.matchedBy.includes("meaning"));
  assert.equal(scene.moments?.find((moment) => moment.source === "frame")?.timeSeconds, 6);

  // Acceptance 3: "red tractor" returns the spoken moment at 3.1 s.
  const tractor = await service.searchLocalFiles({ query: "red tractor" });
  const spoken = tractor.results.find((result) => result.name === "scene.mp4")!;
  assert.ok(spoken.matchedBy.includes("text"));
  assert.equal(spoken.moments?.[0]?.timeSeconds, 3.1);
  assert.equal(spoken.moments?.[0]?.text, "a red tractor crosses the field");

  // Acceptance 4: "budget meeting" (no shared words) returns the podcast's first spoken segment by meaning.
  const budget = await service.searchLocalFiles({ query: "budget meeting" });
  const byMeaning = budget.results.find((result) => result.name === "podcast.m4a")!;
  assert.ok(byMeaning.matchedBy.includes("meaning"));
  assert.equal(byMeaning.moments?.find((moment) => moment.matchedBy.includes("meaning"))?.timeSeconds, 0.5);

  // Acceptance 5: a second pass over unchanged files transcribes and embeds nothing.
  const transcribed = transcribe.calls.length;
  const embedded = meaning.calls;
  await service.reindexLocalSearch();
  await service.idle();
  assert.equal(transcribe.calls.length, transcribed, "unchanged media are not transcribed again");
  assert.equal(meaning.calls, embedded, "unchanged segment vectors are kept");

  // A changed file is transcribed again.
  await writeFile(join(f.library, "podcast.m4a"), "audio:podcast changed");
  await service.reindexLocalSearch();
  await service.idle();
  assert.equal(transcribe.calls.length, transcribed + 1);

  service.dispose();
});

test("without a meaning model, exact transcript search still finds the moment", async (t) => {
  const f = await fixture(t);
  const meaning = fakeMeaning();
  meaning.current = null;
  const service = createLocalFileSearchService({ directory: join(f.root, "data"), meaning, transcribe: fakeTranscribe().port });
  await service.setLocalSearchSettings({ enabled: true, folders: [f.library] });
  await service.idle();
  const response = await service.searchLocalFiles({ query: "LIGHTHOUSE renovation" });
  assert.equal(response.meaningUsed, false);
  const podcast = response.results.find((result) => result.name === "podcast.m4a")!;
  assert.deepEqual(podcast.matchedBy, ["text"]);
  assert.equal(podcast.moments?.[0]?.timeSeconds, 4.3);
  // A meaning-only phrase finds nothing without a model.
  const budget = await service.searchLocalFiles({ query: "budget meeting" });
  assert.equal(budget.results.length, 0);
  service.dispose();
});

test("a transcription failure is that file's error and does not stop the pass", async (t) => {
  const f = await fixture(t);
  // No meaning model here: the video fails in the transcribe port, not earlier in frame sampling.
  const service = createLocalFileSearchService({
    directory: join(f.root, "data"),
    transcribe: async (path) => {
      if (path.endsWith(".mp4")) throw new Error("no speech could be read");
      return { segments: [{ s: 4.3, e: 6.9, text: "the lighthouse renovation is nearly done" }] };
    },
  });
  await service.setLocalSearchSettings({ enabled: true, folders: [f.library] });
  await service.idle();
  const status = await service.getLocalSearchStatus();
  assert.equal(status.lastPass?.errors, 1);
  const response = await service.searchLocalFiles({ query: "lighthouse renovation" });
  assert.deepEqual(response.results.map((result) => result.name), ["podcast.m4a"], "the good file is still found");
  const index = JSON.parse(await (await import("node:fs/promises")).readFile(join(f.root, "data", "index.json"), "utf8")) as { entries: Array<{ path: string; error?: string }> };
  assert.match(index.entries.find((entry) => entry.path.endsWith(".mp4"))?.error ?? "", /no speech could be read/u);
  service.dispose();
});
