// Run with: pnpm exec tsx --test packages/services/test/movieEngineRoute.test.ts
// The engine-image-stills route (specs/movie-projects.md, "Generator routes") with a fake engine
// that returns real PNG files and the real local ffmpeg/ffprobe.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { MovieCancelledError, locateMovieTools, probeMedia } from "../src/movie-projects/movieMedia.js";
import { createEngineStillsRoute, engineStillSize, type MovieImageEngine } from "../src/movie-projects/movieRoutes.js";

const run = promisify(execFile);
const tools = await locateMovieTools().catch(() => null);
const skip = tools ? false : "ffmpeg/ffprobe are not installed";

async function png(dir: string, name: string, colour: string): Promise<Uint8Array> {
  const file = join(dir, name);
  await run(tools!.ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=${colour}:s=320x192`, "-frames:v", "1", file]);
  return new Uint8Array(await readFile(file));
}

test("engineStillSize snaps to multiples of 16 within 256..2048", () => {
  assert.deepEqual(engineStillSize(1920, 1080), { width: 512, height: 288 });
  assert.deepEqual(engineStillSize(640, 360), { width: 512, height: 288 });
  assert.deepEqual(engineStillSize(100, 1000), { width: 256, height: 512 });
});

test("engine stills route: one clip from N model stills, refused without a model", { skip }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-engine-route-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const seen: unknown[] = [];
  let model: string | null = "orvlet/test-image-model";
  const engine: MovieImageEngine = {
    imageModel: async () => model,
    generateImage: async (request) => {
      seen.push(request);
      const colours = ["red", "green", "blue", "yellow"];
      const images = [];
      for (let i = 0; i < (request.count ?? 1); i++) images.push({ seed: (request.seed ?? 0) + i, png: await png(dir, `s${i}.png`, colours[i]!) });
      return { model: model!, images, width: 512, height: 288, steps: 4, seconds: 0.1 };
    },
  };
  const route = createEngineStillsRoute(engine);
  assert.equal(route.info.kind, "local");
  assert.deepEqual(await route.available(), { ok: true });
  const outPath = join(dir, "clip.mp4");
  await route.generate({ prompt: "a lighthouse", durationSeconds: 5, width: 640, height: 360, fps: 24, seed: 7, referenceImages: [], outPath });
  assert.equal((seen[0] as { count: number }).count, 3);
  assert.equal((seen[0] as { size: string }).size, "512x288");
  assert.equal((seen[0] as { seed: number }).seed, 7);
  const info = await probeMedia(tools!, outPath);
  assert.equal(info.width, 640);
  assert.equal(info.height, 360);
  assert.equal(Math.round(info.fps), 24);
  assert.ok(Math.abs(info.durationSeconds - 5) < 0.2, `duration ${info.durationSeconds}`);
  assert.equal(info.hasAudio, false);

  model = null;
  const state = await route.available();
  assert.equal(state.ok, false);
  assert.match((state as { reason: string }).reason, /No image model is chosen/);

  const short: MovieImageEngine = { imageModel: async () => "m", generateImage: async () => ({ model: "m", images: [], width: 512, height: 288, steps: 1, seconds: 0 }) };
  await assert.rejects(
    createEngineStillsRoute(short).generate({ prompt: "x", durationSeconds: 2, width: 640, height: 360, fps: 24, seed: 1, referenceImages: [], outPath: join(dir, "bad.mp4") }),
    /returned 0 of 1 stills/,
  );
});

test("engine stills route: corrupt stills leave no truncated file at outPath", { skip }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-engine-route-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const garbage: MovieImageEngine = {
    imageModel: async () => "m",
    generateImage: async () => ({
      model: "m",
      images: [{ seed: 1, png: new TextEncoder().encode("this is not a png") }],
      width: 512,
      height: 288,
      steps: 1,
      seconds: 0,
    }),
  };
  const outPath = join(dir, "clip.mp4");
  await assert.rejects(
    createEngineStillsRoute(garbage).generate({ prompt: "x", durationSeconds: 2, width: 640, height: 360, fps: 24, seed: 1, referenceImages: [], outPath }),
  );
  assert.equal(await stat(outPath).then(() => true, () => false), false, "no invalid mp4 remains");
});

test("engine stills route: cancelling stops the model request and the encode", { skip }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-engine-route-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let seenSignal: AbortSignal | undefined;
  const hanging: MovieImageEngine = {
    imageModel: async () => "m",
    generateImage: (request) => {
      seenSignal = request.signal;
      return new Promise((_resolve, reject) => request.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    },
  };
  const controller = new AbortController();
  const outPath = join(dir, "clip.mp4");
  const pending = createEngineStillsRoute(hanging).generate({ prompt: "x", durationSeconds: 2, width: 640, height: 360, fps: 24, seed: 1, referenceImages: [], outPath, signal: controller.signal });
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(pending, /aborted/);
  assert.equal(seenSignal, controller.signal, "the route hands its signal to the engine request");
  // Aborted before the start: refused at once, before any model work.
  const early = new AbortController();
  early.abort();
  await assert.rejects(
    createEngineStillsRoute(hanging).generate({ prompt: "x", durationSeconds: 2, width: 640, height: 360, fps: 24, seed: 1, referenceImages: [], outPath, signal: early.signal }),
    MovieCancelledError,
  );
});
