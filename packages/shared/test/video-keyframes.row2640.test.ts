import assert from "node:assert/strict";
import test from "node:test";
import { buildCommandArgs, commandRouteSchema } from "../src/movie-command-routes.ts";
import { judgeKeyframe, keyframeFromArg, keyframeWindow, keyframeToArg, validateKeyframes } from "../src/video-keyframes.ts";

const frames = [
  { path: "/a.png", frameIndex: 0, strength: 1, mode: "replace" as const },
  { path: "/b.png", frameIndex: 48, strength: 0.6, mode: "guide" as const },
  { path: "/c.png", frameIndex: 96, strength: 1, mode: "replace" as const },
];

test("accepts keyframes on latent boundaries and the last frame", () => {
  assert.deepEqual(validateKeyframes(frames, 97).errors, []);
});

test("refuses off-boundary, duplicate and out-of-range frames", () => {
  const bad = validateKeyframes([{ ...frames[0]!, frameIndex: 5 }, { ...frames[1]!, frameIndex: 48 }, { ...frames[2]!, frameIndex: 48 }, { ...frames[0]!, frameIndex: 200 }], 97);
  assert.equal(bad.ok, false);
  assert.equal(bad.errors.length, 3);
});

test("argument form round-trips, including a path with a colon", () => {
  const frame = { path: "/tmp/x:y.png", frameIndex: 8, strength: 0.5, mode: "guide" as const };
  assert.deepEqual(keyframeFromArg(keyframeToArg(frame)), frame);
});

test("route args repeat one --keyframe per still and add --frames once", () => {
  const route = commandRouteSchema.parse({
    id: "ltx",
    label: "LTX",
    kind: "local",
    executable: "/usr/bin/true",
    maxClipSeconds: 8,
    traits: { videoModel: true, keyframes: true },
    args: ["--prompt={prompt}", { when: "keyframes", args: ["--frames={frames}", "--keyframe={keyframe}"] }],
  });
  const request = { prompt: "p", durationSeconds: 4, width: 64, height: 64, fps: 24, seed: 1, referenceImages: [], outPath: "/o.mp4", frames: 97, keyframes: frames };
  const args = buildCommandArgs(route, request);
  assert.equal(args.filter((arg) => arg.startsWith("--keyframe=")).length, 3);
  assert.equal(args.filter((arg) => arg.startsWith("--frames=")).length, 1);
  assert.deepEqual(buildCommandArgs(route, { ...request, keyframes: undefined }), ["--prompt=p"]);
});

test("tolerance: replace is tight, guide is loose, unmeasured fails", () => {
  assert.equal(judgeKeyframe(frames[0]!, 5).withinTolerance, true);
  assert.equal(judgeKeyframe(frames[0]!, 40).withinTolerance, false);
  assert.equal(judgeKeyframe(frames[1]!, 30).withinTolerance, true);
  assert.equal(judgeKeyframe(frames[1]!, null).withinTolerance, false);
});

test("a later keyframe is measured inside the eight-frame latent window with a wider tolerance", () => {
  const later = { path: "/a.png", frameIndex: 16, strength: 1, mode: "replace" as const };
  assert.deepEqual(keyframeWindow(later), { first: 9, last: 16 });
  assert.deepEqual(keyframeWindow({ ...later, frameIndex: 0 }), { first: 0, last: 0 });
  assert.equal(judgeKeyframe(later, 20).withinTolerance, true);
  assert.equal(judgeKeyframe({ ...later, frameIndex: 0 }, 36).withinTolerance, false);
});
