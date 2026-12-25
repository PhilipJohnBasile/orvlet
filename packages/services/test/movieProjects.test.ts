// Run with: pnpm exec tsx --test packages/services/test/movieProjects.test.ts
// Movie projects (specs/movie-projects.md) with the real local ffmpeg/ffprobe: multi-scene film
// beyond one clip limit, per-shot regeneration, conform handling, failures, reproducible export.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createArtifactStore } from "../src/artifacts/artifactStore.js";
import { withMovieProjects } from "../src/movie-projects/movieProjects.js";
import { locateMovieTools, probeMedia } from "../src/movie-projects/movieMedia.js";
import type { IArtifactService } from "../src/artifacts/artifact.js";

const run = promisify(execFile);
const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const tools = await locateMovieTools().catch(() => null);
const skip = tools ? false : "ffmpeg/ffprobe are not installed";

async function lavfi(path: string, spec: { size: string; fps: number; seconds: number; audio: boolean; colour: string }) {
  const args = ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=${spec.colour}:s=${spec.size}:r=${spec.fps}:d=${spec.seconds}`];
  if (spec.audio) args.push("-f", "lavfi", "-i", `sine=frequency=330:sample_rate=44100:duration=${spec.seconds}`, "-shortest");
  args.push("-c:v", "libx264", "-pix_fmt", "yuv420p", ...(spec.audio ? ["-c:a", "aac"] : []), path);
  await run(tools!.ffmpeg, args);
}

async function fixture(t: test.TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-movie-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const project = join(base, "project");
  await mkdir(project, { recursive: true });
  const stub = { listArtifacts: async () => [] } as unknown as IArtifactService;
  void createArtifactStore;
  const service = withMovieProjects(stub, async ({ taskId }) => taskId !== "stranger");
  const scope = { taskId: "task-1", workspacePath: project };
  return { base, project, service, scope };
}

type Service = Awaited<ReturnType<typeof fixture>>["service"];
type Scope = Awaited<ReturnType<typeof fixture>>["scope"];

async function addShot(service: Service, scope: Scope, movieId: string, sceneId: string, id: string, title: string, seconds: number, prompt = "") {
  const detail = await service.readMovieProject!({ ...scope, movieId });
  return service.editMovieProject!({
    ...scope, movieId, expectedRev: detail.movie.rev,
    edit: { type: "addShot", id, sceneId, title, prompt, durationSeconds: seconds },
  });
}
async function edit(service: Service, scope: Scope, movieId: string, change: Parameters<NonNullable<Service["editMovieProject"]>>[0]["edit"]) {
  const detail = await service.readMovieProject!({ ...scope, movieId });
  return service.editMovieProject!({ ...scope, movieId, expectedRev: detail.movie.rev, edit: change });
}

test("long movie: import + generate, conform, regenerate one shot, reproducible export", { skip }, async (t) => {
  const { base, project, service, scope } = await fixture(t);
  const created = await service.createMovieProject!({ ...scope, title: "Harbour at dusk", output: { width: 640, height: 360, fps: 24 } });
  const movieId = created.movie.id;
  const folder = join(project, "movies", movieId);
  await edit(service, scope, movieId, { type: "addScene", id: "scene-a", title: "Arrival" });
  await edit(service, scope, movieId, { type: "addScene", id: "scene-b", title: "Departure" });
  await addShot(service, scope, movieId, "scene-a", "shot-1", "Wide harbour", 4, "wide harbour at dusk");
  await addShot(service, scope, movieId, "scene-a", "shot-2", "Imported dock", 4);
  await addShot(service, scope, movieId, "scene-b", "shot-3", "Boat leaves", 4, "boat leaves the quay");
  await addShot(service, scope, movieId, "scene-b", "shot-4", "Imported short", 4);
  await addShot(service, scope, movieId, "scene-b", "shot-5", "Final slate", 3, "end slate");

  // Imported clips with a different frame rate, size, audio and duration than the output.
  const dock = join(base, "dock.mp4");
  const short = join(base, "short.mp4");
  await lavfi(dock, { size: "320x240", fps: 30, seconds: 5, audio: true, colour: "orange" });
  await lavfi(short, { size: "640x360", fps: 24, seconds: 2, audio: false, colour: "teal" });
  const dockBefore = sha(await readFile(dock));
  await service.runMovieOperation!({ ...scope, movieId, operation: { type: "import", shotId: "shot-2", sourcePath: dock } });
  await service.runMovieOperation!({ ...scope, movieId, operation: { type: "import", shotId: "shot-4", sourcePath: short } });
  assert.equal(sha(await readFile(dock)), dockBefore, "the imported source is unchanged");

  // A reference image and the three generated shots.
  const face = join(base, "captain.png");
  await run(tools!.ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=64x64:d=1", "-frames:v", "1", face]);
  const withRef = await service.runMovieOperation!({ ...scope, movieId, operation: { type: "addReference", sourcePath: face, name: "Captain", kind: "character" } });
  const referenceId = withRef.detail.movie.references[0]!.id;
  await edit(service, scope, movieId, { type: "updateShot", shotId: "shot-1", referenceIds: [referenceId], caption: "The harbour wakes." });
  await edit(service, scope, movieId, { type: "updateShot", shotId: "shot-3", caption: "She sails at dawn." });
  for (const shotId of ["shot-1", "shot-3", "shot-5"]) {
    const result = await service.runMovieOperation!({ ...scope, movieId, operation: { type: "generate", shotId, routeId: "procedural-slate", seed: 7 } });
    assert.equal(result.outcome?.ok, true, `${shotId} generated`);
  }
  let detail = await service.readMovieProject!({ ...scope, movieId });
  assert.equal(detail.timeline.totalSeconds, 19);
  assert.equal(detail.timeline.exceedsSingleClip, true, "19 s exceeds the 6 s clip limit of the only route");
  assert.equal(detail.timeline.ready, 5);
  const conformKinds = (shotId: string) => detail.timeline.shots.find((shot) => shot.shotId === shotId)!.conform.map((action) => action.kind);
  assert.deepEqual(conformKinds("shot-2"), ["trim", "fps", "scale"]);
  assert.deepEqual(conformKinds("shot-4"), ["pad", "silence"]);
  // Continuity: the generated shot records the reference hash it was conditioned on.
  const first = detail.movie.scenes[0]!.shots[0]!;
  assert.equal(first.revisions[0]!.referenceHashes[referenceId], sha(await readFile(join(folder, withRef.detail.movie.references[0]!.path))));

  const exported = await service.exportMovieProject!({ ...scope, movieId });
  assert.equal(exported.reused, false);
  assert.equal(exported.verification.ok, true);
  assert.equal(exported.verification.hasSubtitles, true);
  assert.equal(exported.verification.hasAudio, true);
  const probe = await probeMedia(tools!, join(folder, exported.outputPath));
  assert.equal(probe.width, 640);
  assert.equal(probe.height, 360);
  assert.ok(Math.abs(probe.durationSeconds - 19) < 0.1, `duration ${probe.durationSeconds}`);
  const srt = await readFile(join(folder, exported.srtPath), "utf8");
  assert.match(srt, /00:00:00,000 --> 00:00:04,000\nThe harbour wakes\./);
  assert.match(srt, /00:00:08,000 --> 00:00:12,000\nShe sails at dawn\./);

  // Same timeline again: reused without encoding.
  const again = await service.exportMovieProject!({ ...scope, movieId });
  assert.equal(again.reused, true);
  assert.equal(again.sha256, exported.sha256);
  // Reproducible: delete the export and encode again; the bytes are identical.
  await rm(join(folder, exported.outputPath));
  await rm(join(folder, exported.reportPath));
  const rebuilt = await service.exportMovieProject!({ ...scope, movieId });
  assert.equal(rebuilt.reused, false);
  assert.equal(rebuilt.sha256, exported.sha256, "re-encoding the same timeline gives the same bytes");

  // Regenerate one shot: everything else, the timeline edits and captions stay.
  const before = detail.movie;
  const otherFiles = Object.fromEntries(
    await Promise.all(
      before.scenes.flatMap((scene) => scene.shots).filter((shot) => shot.id !== "shot-3").flatMap((shot) =>
        shot.revisions.map(async (revision) => [revision.id, sha(await readFile(join(folder, revision.path)))] as const)),
    ),
  );
  await edit(service, scope, movieId, { type: "updateShot", shotId: "shot-3", prompt: "boat leaves in rain" });
  const regenerated = await service.runMovieOperation!({ ...scope, movieId, operation: { type: "generate", shotId: "shot-3", routeId: "procedural-slate", seed: 99 } });
  assert.equal(regenerated.outcome?.ok, true);
  detail = regenerated.detail;
  const shot3 = detail.movie.scenes[1]!.shots[0]!;
  assert.equal(shot3.revisions.length, 2);
  assert.equal(shot3.caption, "She sails at dawn.");
  for (const scene of detail.movie.scenes)
    for (const shot of scene.shots)
      if (shot.id !== "shot-3") {
        const old = before.scenes.flatMap((s) => s.shots).find((candidate) => candidate.id === shot.id)!;
        assert.deepEqual(shot, old, `${shot.id} is untouched`);
        for (const revision of shot.revisions)
          assert.equal(sha(await readFile(join(folder, revision.path))), otherFiles[revision.id]);
      }
  assert.equal(detail.movie.soundtrack, undefined);
  const second = await service.exportMovieProject!({ ...scope, movieId });
  assert.notEqual(second.timelineHash, exported.timelineHash);
  assert.notEqual(second.sha256, exported.sha256);
  assert.equal(second.verification.ok, true);
  // Selecting the earlier revision restores the first export byte for byte.
  await edit(service, scope, movieId, { type: "selectRevision", shotId: "shot-3", revisionId: shot3.revisions[0]!.id });
  const restored = await service.exportMovieProject!({ ...scope, movieId });
  assert.equal(restored.sha256, exported.sha256);
  assert.equal(restored.reused, true);
});

test("failures: missing reference, over-limit shot, gaps, stale reference, corrupt import", { skip }, async (t) => {
  const { base, project, service, scope } = await fixture(t);
  const { movie } = await service.createMovieProject!({ ...scope, title: "Failures", output: { width: 320, height: 180, fps: 25 } });
  const movieId = movie.id;
  const folder = join(project, "movies", movieId);
  await edit(service, scope, movieId, { type: "addScene", id: "s", title: "S" });
  await addShot(service, scope, movieId, "s", "a", "A", 2, "a");
  await addShot(service, scope, movieId, "s", "b", "B", 2, "b");
  await addShot(service, scope, movieId, "s", "long", "Too long", 8, "long");
  const note = join(base, "captain.txt");
  await writeFile(note, "Captain: grey beard, yellow coat.\n");
  const added = await service.runMovieOperation!({ ...scope, movieId, operation: { type: "addReference", sourcePath: note, name: "Captain", kind: "character" } });
  const referenceId = added.detail.movie.references[0]!.id;
  await edit(service, scope, movieId, { type: "updateShot", shotId: "a", referenceIds: [referenceId] });
  await edit(service, scope, movieId, { type: "updateShot", shotId: "b", referenceIds: [] });

  const generated = await service.runMovieOperation!({ ...scope, movieId, operation: { type: "generate", shotId: "a", routeId: "procedural-slate", seed: 1 } });
  assert.equal(generated.outcome?.ok, true);
  const activeBefore = generated.detail.movie.scenes[0]!.shots[0]!.activeRevisionId;

  // Over the route limit: recorded as a failure, no clip, other shots untouched.
  const over = await service.runMovieOperation!({ ...scope, movieId, operation: { type: "generate", shotId: "long", routeId: "procedural-slate" } });
  assert.equal(over.outcome?.ok, false);
  assert.match(over.outcome?.reason ?? "", /over the 6 s limit/);
  assert.equal(over.detail.timeline.failed, 1);

  // Export refuses while shots are gaps/failed, naming each one.
  await assert.rejects(() => service.exportMovieProject!({ ...scope, movieId }), /Export refused: 2 shots have no clip.*B is a gap.*Too long failed/);
  const black = await service.exportMovieProject!({ ...scope, movieId, gapPolicy: "black" });
  assert.equal(black.verification.ok, true);
  assert.deepEqual(black.shots.filter((shot) => shot.gapFilled).map((shot) => shot.shotId), ["b", "long"]);
  assert.equal(black.verification.fps, 25);

  // A reference file that changed makes the clip stale; a missing one fails the regeneration.
  await writeFile(join(folder, added.detail.movie.references[0]!.path), "Captain: now clean-shaven.\n");
  let detail = await service.readMovieProject!({ ...scope, movieId });
  assert.ok(detail.timeline.warnings.some((warning) => warning.kind === "stale-reference" && warning.shotId === "a"));
  await rm(join(folder, added.detail.movie.references[0]!.path));
  const missing = await service.runMovieOperation!({ ...scope, movieId, operation: { type: "generate", shotId: "a", routeId: "procedural-slate" } });
  assert.equal(missing.outcome?.ok, false);
  assert.match(missing.outcome?.reason ?? "", /Captain is missing/);
  detail = missing.detail;
  const shotA = detail.movie.scenes[0]!.shots[0]!;
  assert.equal(shotA.activeRevisionId, activeBefore, "the earlier clip stays active after a failed attempt");
  assert.ok(shotA.lastFailure);
  assert.equal(shotA.revisions.length, 1);

  // Corrupt import: refused, nothing stored.
  const corrupt = join(base, "broken.mp4");
  await writeFile(corrupt, Buffer.from("not a video at all"));
  await assert.rejects(
    () => service.runMovieOperation!({ ...scope, movieId, operation: { type: "import", shotId: "b", sourcePath: corrupt } }),
    /not a video file/,
  );
  const afterCorrupt = await service.readMovieProject!({ ...scope, movieId });
  assert.equal(afterCorrupt.movie.scenes[0]!.shots[1]!.revisions.length, 0);
  // A shot of a longer scene is still importable as a clip beyond the route limit (imports have no limit).
  const longClip = join(base, "long.mp4");
  await lavfi(longClip, { size: "320x180", fps: 25, seconds: 9, audio: true, colour: "navy" });
  const imported = await service.runMovieOperation!({ ...scope, movieId, operation: { type: "import", shotId: "long", sourcePath: longClip } });
  assert.equal(imported.outcome?.ok, true);
  assert.equal(imported.detail.movie.scenes[0]!.shots[2]!.lastFailure, undefined);
});

test("drift warning, stale edit refusal, invalid project untouched, foreign task refused", { skip }, async (t) => {
  const { project, service, scope } = await fixture(t);
  const { movie } = await service.createMovieProject!({ ...scope, title: "Drift" });
  const movieId = movie.id;
  await edit(service, scope, movieId, { type: "addScene", id: "s", title: "S" });
  await addShot(service, scope, movieId, "s", "one", "One", 2);
  await addShot(service, scope, movieId, "s", "two", "Two", 2);
  const png = join(project, "face.png");
  await run(tools!.ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=blue:s=32x32:d=1", "-frames:v", "1", png]);
  const added = await service.runMovieOperation!({ ...scope, movieId, operation: { type: "addReference", sourcePath: png, name: "Mira", kind: "character" } });
  const referenceId = added.detail.movie.references[0]!.id;
  await edit(service, scope, movieId, { type: "updateShot", shotId: "one", referenceIds: [referenceId] });
  for (const shotId of ["one", "two"]) await service.runMovieOperation!({ ...scope, movieId, operation: { type: "generate", shotId, routeId: "procedural-slate", seed: 3 } });
  const detail = await service.readMovieProject!({ ...scope, movieId });
  const drift = detail.timeline.warnings.find((warning) => warning.kind === "possible-drift");
  assert.equal(drift?.shotId, "two");
  assert.match(drift?.message ?? "", /Mira appears in One/);

  await assert.rejects(
    () => service.editMovieProject!({ ...scope, movieId, expectedRev: detail.movie.rev - 1, edit: { type: "setTitle", title: "Other" } }),
    /changed in another window/,
  );
  await assert.rejects(() => service.listMovieProjects!({ ...scope, taskId: "stranger" }), /does not belong/);

  const file = join(project, "movies", movieId, "movie.json");
  await writeFile(file, '{"schema":1,"id":"x"}');
  const listed = await service.listMovieProjects!(scope);
  assert.match(listed[0]!.invalid ?? "", /not a valid movie project/);
  await assert.rejects(() => service.editMovieProject!({ ...scope, movieId, expectedRev: 1, edit: { type: "setTitle", title: "T" } }), /did not change it/);
  assert.equal(await readFile(file, "utf8"), '{"schema":1,"id":"x"}');
  assert.ok((await stat(join(project, "movies", movieId, "shots"))).isDirectory());
});

test("a failed export keeps no SRT, video or report (row 1570)", { skip }, async (t) => {
  const { base, project, service, scope } = await fixture(t);
  const { movie } = await service.createMovieProject!({ ...scope, title: "Short", output: { width: 320, height: 240, fps: 24 } });
  const movieId = movie.id;
  await edit(service, scope, movieId, { type: "addScene", id: "s", title: "S" });
  await addShot(service, scope, movieId, "s", "one", "One", 2, "slate");
  await edit(service, scope, movieId, { type: "updateShot", shotId: "one", caption: "Hello." });
  const generated = await service.runMovieOperation!({ ...scope, movieId, operation: { type: "generate", shotId: "one", routeId: "procedural-slate", seed: 1 } });
  assert.equal(generated.outcome?.ok, true);
  // The export's own ffmpeg call (the one that writes the temporary output) fails; every other call is real.
  const wrapper = join(base, "ffmpeg-failing-export");
  await writeFile(wrapper, `#!/bin/sh\ncase "$*" in *.tmp.mp4*) echo "export failed on purpose" >&2; exit 1;; esac\nexec "${tools!.ffmpeg}" "$@"\n`, { mode: 0o755 });
  const previous = process.env.ORVLET_FFMPEG;
  process.env.ORVLET_FFMPEG = wrapper;
  t.after(() => {
    if (previous === undefined) delete process.env.ORVLET_FFMPEG;
    else process.env.ORVLET_FFMPEG = previous;
  });
  await assert.rejects(() => service.exportMovieProject!({ ...scope, movieId }));
  const exportsDir = join(project, "movies", movieId, "exports");
  const left = await import("node:fs/promises").then(({ readdir }) => readdir(exportsDir).catch(() => [] as string[]));
  assert.deepEqual(left, [], `a failed export leaves nothing in exports/ (found ${left.join(", ")})`);
});
