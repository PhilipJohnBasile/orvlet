// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/services/test/movieToolRoutes.row1570.test.ts
// specs/movie-projects.md, "Media tool routes": a video media tool route on a runner the user owns is
// a movie shot generator (kind external). A runner shot uploads the prompt and the shot's reference,
// follows the runner job, imports the clip with its SHA-256 checked and keeps other shots untouched;
// cancelling the shot stops the job on the runner. The runner is the stand-in of
// test/support/fakeRunner.ts (its ssh runs commands with this machine's sh).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { IArtifactService } from "../src/artifacts/artifact.js";
import { locateMovieTools, probeMedia } from "../src/movie-projects/movieMedia.js";
import { withMovieProjects } from "../src/movie-projects/movieProjects.js";
import { loadMovieToolRoutes, mergeLoadedRoutes } from "../src/movie-projects/movieToolRoutes.js";
import { createFakeRunner } from "./support/fakeRunner.js";

const run = promisify(execFile);
const tools = await locateMovieTools().catch(() => null);
const skip = tools ? false : "ffmpeg/ffprobe are not installed";

async function videoTool(dir: string, ffmpeg: string): Promise<string> {
  const file = join(dir, "video-tool.sh");
  await writeFile(
    file,
    `#!/bin/sh
J="$1"
R="$J/request.json"
SEED=$(sed -n 's/.*"seed": \\([0-9]*\\).*/\\1/p' "$R" | head -n 1)
DUR=$(sed -n 's/.*"durationSeconds": \\([0-9.]*\\).*/\\1/p' "$R" | head -n 1)
case "$(cat "$R")" in *SLOW*) sleep 60;; esac
[ -f "$J/inputs/01-"* ] 2>/dev/null; ls "$J/inputs" > "$J/inputs.txt"
COLOUR=$(printf '%06x' $(( (SEED * 2654435761) % 16777216 )))
"${ffmpeg}" -hide_banner -loglevel error -y -f lavfi -i "color=c=0x$COLOUR:s=320x192:r=8:d=$DUR" -c:v libx264 -pix_fmt yuv420p "$J/out/clip.mp4"
printf '{"model":"lavfi stand-in","seed":%s}' "$SEED" > "$J/report.json"
`,
  );
  await chmod(file, 0o755);
  return file;
}

test("a runner video route makes, regenerates and cancels shots of a movie through the runner", { skip }, async (t) => {
  const runner = await createFakeRunner();
  const tool = await videoTool(runner.root, tools!.ffmpeg);
  const routesFile = join(runner.root, "media-routes.json");
  await writeFile(routesFile, JSON.stringify({
    schema: 1,
    routes: [{
      id: "cogvideo-box", label: "CogVideoX-2b", on: "runner", environment: "media-box", expectedIdentity: runner.identity,
      command: ["/bin/sh", tool], model: "zai-org/CogVideoX-2b", license: "Apache-2.0", timeoutMinutes: 5,
      modalities: { video: { maxCount: 1, maxDurationSeconds: 6, acceptsInputAssets: true } },
    }],
  }));
  const host = { env: runner.env, sshProgram: runner.sshProgram };
  const project = join(runner.root, "project");
  await mkdir(project, { recursive: true });
  const scope = { taskId: "task-1", workspacePath: project };
  const stub = { listArtifacts: async () => [] } as unknown as IArtifactService;
  const service = withMovieProjects(stub, async () => true, {
    routes: [],
    commandRoutes: async () => mergeLoadedRoutes({ routes: [] }, await loadMovieToolRoutes(routesFile, host)),
  });
  const created = await service.createMovieProject!({ ...scope, title: "Runner movie", output: { width: 320, height: 192, fps: 8 } });
  const movieId = created.movie.id;
  const edit = async (change: Parameters<NonNullable<typeof service.editMovieProject>>[0]["edit"]) =>
    service.editMovieProject!({ ...scope, movieId, expectedRev: (await service.readMovieProject!({ ...scope, movieId })).movie.rev, edit: change });
  await edit({ type: "addScene", id: "scene-1", title: "Coast" });
  await edit({ type: "addShot", id: "shot-1", sceneId: "scene-1", title: "Wide", prompt: "a lighthouse at dusk", durationSeconds: 2 });
  await edit({ type: "addShot", id: "shot-2", sceneId: "scene-1", title: "Close", prompt: "waves on rocks", durationSeconds: 2 });
  const face = join(runner.root, "keeper.png");
  await run(tools!.ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=orange:s=64x64", "-frames:v", "1", face]);
  await service.runMovieOperation!({ ...scope, movieId, operation: { type: "addReference", sourcePath: face, name: "Keeper", kind: "character" } });
  const refId = (await service.readMovieProject!({ ...scope, movieId })).movie.references[0]!.id;
  await edit({ type: "updateShot", shotId: "shot-1", referenceIds: [refId] });

  const detail = await service.readMovieProject!({ ...scope, movieId });
  const info = detail.routes.find((route) => route.id === "runner-cogvideo-box")!;
  assert.equal(info.available, true);
  assert.equal(info.kind, "external");
  assert.match(info.note, new RegExp(`on ${runner.identity.replace(/[/.]/gu, "\\$&")}`));
  assert.deepEqual(info.traits, { videoModel: true, referenceImages: true, audio: false });

  const first = await service.runMovieOperation!({ ...scope, movieId, operation: { type: "generate", shotId: "shot-1", routeId: "runner-cogvideo-box", seed: 4 } });
  assert.equal(first.outcome?.ok, true, first.outcome?.reason);
  const second = await service.runMovieOperation!({ ...scope, movieId, operation: { type: "generate", shotId: "shot-2", routeId: "runner-cogvideo-box", seed: 9 } });
  assert.equal(second.outcome?.ok, true, second.outcome?.reason);
  const jobs = (await readdir(join(runner.runnerDir, ".orvlet", "media-jobs"))).sort();
  assert.equal(jobs.length, 2);
  const uploaded = await Promise.all(jobs.map((id) => readFile(join(runner.runnerDir, ".orvlet", "media-jobs", id, "inputs.txt"), "utf8")));
  assert.ok(uploaded.some((names) => /01-ref-.*\.png/u.test(names)), "shot 1's reference went to the runner");
  assert.ok(uploaded.some((names) => names.trim() === ""), "shot 2 has no reference, so nothing else was sent");
  const movie = second.detail.movie;
  const shot1 = movie.scenes[0]!.shots[0]!;
  const shot2 = movie.scenes[0]!.shots[1]!;
  const clip = await probeMedia(tools!, join(project, "movies", movieId, shot1.revisions[0]!.path));
  assert.equal(clip.width, 320);
  assert.equal(shot1.revisions[0]!.route?.id, "runner-cogvideo-box");
  const shot2Before = await readFile(join(project, "movies", movieId, shot2.revisions[0]!.path));

  // Regenerate shot 1 alone: shot 2's clip stays byte-identical.
  const again = await service.runMovieOperation!({ ...scope, movieId, operation: { type: "generate", shotId: "shot-1", routeId: "runner-cogvideo-box", seed: 5 } });
  assert.equal(again.outcome?.ok, true, again.outcome?.reason);
  assert.equal(again.detail.movie.scenes[0]!.shots[0]!.revisions.length, 2);
  assert.deepEqual(await readFile(join(project, "movies", movieId, shot2.revisions[0]!.path)), shot2Before);

  // Cancelling a runner shot stops the job on the runner and records no failure.
  await edit({ type: "updateShot", shotId: "shot-2", prompt: "SLOW waves" });
  const before = await readdir(join(runner.runnerDir, ".orvlet", "media-jobs"));
  const pending = service.runMovieOperation!({ ...scope, movieId, operation: { type: "generate", shotId: "shot-2", routeId: "runner-cogvideo-box", seed: 10, jobId: "slow-shot" } });
  const base = join(runner.runnerDir, ".orvlet", "media-jobs");
  let slow: string | undefined;
  for (let i = 0; i < 200 && !slow; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    for (const id of await readdir(base)) if (!before.includes(id) && (await readdir(join(base, id))).includes("pid")) slow = id;
  }
  assert.ok(slow, "the slow shot started on the runner");
  const pid = Number(await readFile(join(base, slow!, "pid"), "utf8"));
  await service.cancelMovieOperation!({ ...scope, movieId, jobId: "slow-shot" });
  const cancelled = await pending;
  assert.equal(cancelled.outcome?.cancelled, true, JSON.stringify(cancelled.outcome));
  assert.equal(cancelled.detail.movie.scenes[0]!.shots[1]!.lastFailure, undefined);
  assert.ok((await readdir(join(base, slow!))).includes("cancelled"));
  assert.throws(() => process.kill(pid, 0), "the runner's tool process is gone");

  // Shot 2 keeps its earlier runner clip (the cancelled attempt changed nothing), so the movie exports.
  const exported = await service.exportMovieProject!({ ...scope, movieId });
  assert.equal(exported.verification.ok, true);
  t.after(async () => {
    const { rm } = await import("node:fs/promises");
    await rm(runner.root, { recursive: true, force: true });
  });
});

test("a runner shot tolerates failed status reads instead of failing on the first one", { skip }, async (t) => {
  const runner = await createFakeRunner();
  t.after(async () => {
    const { rm } = await import("node:fs/promises");
    await rm(runner.root, { recursive: true, force: true });
  });
  const tool = await videoTool(runner.root, tools!.ffmpeg);
  const routesFile = join(runner.root, "media-routes.json");
  await writeFile(routesFile, JSON.stringify({
    schema: 1,
    routes: [{
      id: "cogvideo-box", label: "CogVideoX-2b", on: "runner", environment: "media-box", expectedIdentity: runner.identity,
      command: ["/bin/sh", tool], model: "zai-org/CogVideoX-2b", license: "Apache-2.0", timeoutMinutes: 5,
      modalities: { video: { maxCount: 1, maxDurationSeconds: 6, acceptsInputAssets: false } },
    }],
  }));
  // An ssh that refuses the first two status reads (exit 255, like a dropped connection) and
  // delegates everything else to the fake runner's ssh.
  const counter = join(runner.root, "status-reads");
  const flakySsh = join(runner.root, "flaky-ssh");
  await writeFile(flakySsh, `#!/bin/sh
while [ $# -gt 0 ]; do if [ "$1" = "--" ]; then shift; shift; break; fi; shift; done
# Scripts arrive on stdin ("sh -s"); the job-status script is the one naming the state markers.
if [ "$1" = "sh -s" ]; then
  TMP="${counter}.input"
  cat > "$TMP"
  if grep -q "state missing" "$TMP"; then
    N=$(cat "${counter}" 2>/dev/null || echo 0); N=$((N + 1)); printf %s "$N" > "${counter}"
    if [ "$N" -le 2 ]; then echo "ssh: connect to host 127.0.0.1: Connection refused" >&2; exit 255; fi
  fi
  exec sh -s < "$TMP"
fi
exec sh -c "$1"
`);
  await chmod(flakySsh, 0o755);
  const host = { env: runner.env, sshProgram: flakySsh };
  const project = join(runner.root, "project");
  await mkdir(project, { recursive: true });
  const scope = { taskId: "task-1", workspacePath: project };
  const stub = { listArtifacts: async () => [] } as unknown as IArtifactService;
  const service = withMovieProjects(stub, async () => true, {
    routes: [],
    commandRoutes: async () => mergeLoadedRoutes({ routes: [] }, await loadMovieToolRoutes(routesFile, host)),
  });
  const created = await service.createMovieProject!({ ...scope, title: "Flaky runner", output: { width: 320, height: 192, fps: 8 } });
  const movieId = created.movie.id;
  const edit = async (change: Parameters<NonNullable<typeof service.editMovieProject>>[0]["edit"]) =>
    service.editMovieProject!({ ...scope, movieId, expectedRev: (await service.readMovieProject!({ ...scope, movieId })).movie.rev, edit: change });
  await edit({ type: "addScene", id: "scene-1", title: "Coast" });
  await edit({ type: "addShot", id: "shot-1", sceneId: "scene-1", title: "Wide", prompt: "a lighthouse at dusk", durationSeconds: 1 });
  const made = await service.runMovieOperation!({ ...scope, movieId, operation: { type: "generate", shotId: "shot-1", routeId: "runner-cogvideo-box", seed: 4 } });
  assert.equal(made.outcome?.ok, true, made.outcome?.reason);
  assert.ok(Number(await readFile(counter, "utf8")) >= 3, "the shot kept following after two refused reads");
});
