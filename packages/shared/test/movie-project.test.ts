// Run with: pnpm exec tsx --test packages/shared/test/movie-project.test.ts
// Pure movie model (specs/movie-projects.md): edits, limits, timeline, captions, conform plan.
import assert from "node:assert/strict";
import test from "node:test";
import { movieProjectSchema, type MovieProject, type MovieRevision } from "../src/movie-project.js";
import { MovieEditError, applyMovieEdit } from "../src/movie-project-edits.js";
import { buildSrt, deriveTimeline, timelineHashInput } from "../src/movie-project-timeline.js";

const base = (): MovieProject =>
  movieProjectSchema.parse({
    schema: 1, id: "m1", title: "T", rev: 0, createdAt: "t", updatedAt: "t",
    output: { width: 640, height: 360, fps: 24 }, script: "", scenes: [], references: [],
  });
const revision = (id: string, over: Partial<MovieRevision["probe"]> = {}): MovieRevision => ({
  id, createdAt: "t", kind: "generated", path: `shots/s/${id}.mp4`, sha256: "a".repeat(64),
  probe: { width: 640, height: 360, fps: 24, durationSeconds: 4, hasAudio: true, ...over }, referenceHashes: {},
});

test("edits are pure, bounded and refuse unknown targets", () => {
  let movie = applyMovieEdit(base(), { type: "addScene", id: "sc", title: "Scene" });
  movie = applyMovieEdit(movie, { type: "addShot", id: "sh", sceneId: "sc", title: "Shot", durationSeconds: 4, caption: "Opening caption" });
  assert.equal(movie.scenes[0]!.shots.length, 1);
  assert.equal(movie.scenes[0]!.shots[0]!.caption, "Opening caption");
  assert.throws(
    () => applyMovieEdit(movie, { type: "addShot", id: "long-caption", sceneId: "sc", title: "X", durationSeconds: 4, caption: "x".repeat(301) }),
    /at most 300 characters/,
  );
  assert.throws(() => applyMovieEdit(movie, { type: "addShot", id: "sh", sceneId: "sc", title: "X", durationSeconds: 4 }), MovieEditError);
  assert.throws(() => applyMovieEdit(movie, { type: "updateShot", shotId: "sh", durationSeconds: 61 }), /0\.5 to 60/);
  assert.throws(() => applyMovieEdit(movie, { type: "setOutput", output: { width: 641, height: 360, fps: 24 } }), /even/);
  assert.throws(() => applyMovieEdit(movie, { type: "updateShot", shotId: "sh", referenceIds: ["nope"] }), /does not exist/);
  assert.equal(base().scenes.length, 0, "the input is never mutated");
});

test("timeline: slots, gaps, conform actions, captions and hash input", () => {
  let movie = applyMovieEdit(base(), { type: "addScene", id: "sc", title: "Scene" });
  for (const [id, seconds] of [["a", 4], ["b", 2.5], ["c", 3]] as const)
    movie = applyMovieEdit(movie, { type: "addShot", id, sceneId: "sc", title: id.toUpperCase(), durationSeconds: seconds });
  movie = applyMovieEdit(movie, { type: "updateShot", shotId: "a", caption: "Hello" });
  const shots = movie.scenes[0]!.shots;
  shots[0]!.revisions.push(revision("r1", { fps: 30, width: 320, height: 240, durationSeconds: 5, hasAudio: false }));
  shots[0]!.activeRevisionId = "r1";
  const timeline = deriveTimeline(movie, { maxClipSeconds: 6 });
  assert.equal(timeline.totalSeconds, 9.5);
  assert.equal(timeline.exceedsSingleClip, true);
  assert.deepEqual(timeline.shots.map((shot) => [shot.startSeconds, shot.endSeconds, shot.state]), [[0, 4, "ready"], [4, 6.5, "gap"], [6.5, 9.5, "gap"]]);
  assert.deepEqual(timeline.shots[0]!.conform.map((action) => action.kind), ["trim", "fps", "scale", "silence"]);
  assert.equal(buildSrt(timeline), "1\n00:00:00,000 --> 00:00:04,000\nHello\n");
  const first = timelineHashInput(movie, "refuse");
  assert.notEqual(first, timelineHashInput(movie, "black"));
  const moved = applyMovieEdit(movie, { type: "moveShot", shotId: "c", toSceneId: "sc", toIndex: 0 });
  assert.notEqual(timelineHashInput(moved, "refuse"), first);
});

test("narration: schema, overrun warning, clear edit and timeline hash", () => {
  let movie = applyMovieEdit(base(), { type: "addScene", id: "sc", title: "Scene" });
  movie = applyMovieEdit(movie, { type: "addShot", id: "a", sceneId: "sc", title: "A", durationSeconds: 3 });
  const plain = timelineHashInput(movie, "refuse");
  const shot = movie.scenes[0]!.shots[0]!;
  shot.narration = { text: "Hello", voice: "v", model: "apple-speech", path: "shots/a/n.wav", sha256: "b".repeat(64), durationSeconds: 2, at: "t" };
  assert.doesNotThrow(() => movieProjectSchema.parse(movie));
  assert.notEqual(timelineHashInput(movie, "refuse"), plain, "narration changes the exported file, so the hash");
  assert.equal(deriveTimeline(movie).shots[0]!.narrationSeconds, 2);
  assert.deepEqual(deriveTimeline(movie).warnings.filter((warning) => warning.kind === "narration-overrun"), []);
  shot.narration.durationSeconds = 3.6;
  assert.equal(deriveTimeline(movie).warnings.filter((warning) => warning.kind === "narration-overrun").length, 1);
  shot.narration.text = "";
  assert.throws(() => movieProjectSchema.parse(movie), "empty narration text is invalid");
  shot.narration.text = "Hello";
  const cleared = applyMovieEdit(movie, { type: "clearNarration", shotId: "a" });
  assert.equal(cleared.scenes[0]!.shots[0]!.narration, undefined);
  assert.equal(timelineHashInput(cleared, "refuse"), plain);
  assert.throws(() => applyMovieEdit(movie, { type: "clearNarration", shotId: "nope" }), MovieEditError);
});
