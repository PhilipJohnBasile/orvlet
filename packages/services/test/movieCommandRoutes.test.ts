// Run with: pnpm exec tsx --test packages/services/test/movieCommandRoutes.test.ts
// Command routes, cancellation and generated narration for movie projects (specs/movie-projects.md)
// with the real local ffmpeg/ffprobe and small shell tools standing in for a user's video model tool.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { IArtifactService } from "../src/artifacts/artifact.js";
import { buildCommandArgs, commandRoutesFileSchema, createCommandRoute, loadCommandRoutes, type CommandRouteConfig } from "../src/movie-projects/movieCommandRoutes.js";
import { locateMovieTools, probeMedia } from "../src/movie-projects/movieMedia.js";
import { withMovieProjects } from "../src/movie-projects/movieProjects.js";
import type { MovieSpeechEngine } from "../src/movie-projects/movieHost.js";

const run = promisify(execFile);
const tools = await locateMovieTools().catch(() => null);
const skip = tools ? false : "ffmpeg/ffprobe are not installed";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => Promise<boolean>, what: string, timeoutMs = 20_000): Promise<void> {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > timeoutMs) assert.fail(`timed out waiting for ${what}`);
    await sleep(50);
  }
}
const exists = (path: string) => stat(path).then(() => true, () => false);
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function lavfi(path: string, spec: { size: string; fps: number; seconds: number; audio: boolean; colour: string }) {
  const args = ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=${spec.colour}:s=${spec.size}:r=${spec.fps}:d=${spec.seconds}`];
  if (spec.audio) args.push("-f", "lavfi", "-i", `sine=frequency=330:sample_rate=44100:duration=${spec.seconds}`, "-shortest");
  args.push("-c:v", "libx264", "-pix_fmt", "yuv420p", ...(spec.audio ? ["-c:a", "aac"] : []), path);
  await run(tools!.ffmpeg, args);
}

/** A tool script in `dir`; `body` runs with the parsed `--name=value` arguments as shell variables. */
async function writeTool(dir: string, name: string, body: string): Promise<string> {
  const file = join(dir, name);
  const parse = `for a in "$@"; do case "$a" in --prompt=*) PROMPT="\${a#--prompt=}";; --seed=*) SEED="\${a#--seed=}";; --duration=*) DURATION="\${a#--duration=}";; --width=*) WIDTH="\${a#--width=}";; --height=*) HEIGHT="\${a#--height=}";; --fps=*) FPS="\${a#--fps=}";; --out=*) OUT="\${a#--out=}";; --image=*) IMAGE="\${a#--image=}";; esac; done`;
  await writeFile(file, `#!/bin/sh\n${parse}\n${body}\n`, "utf8");
  await chmod(file, 0o755);
  return file;
}

const goodToolBody = (ffmpeg: string) => `
echo "prompt=$PROMPT seed=$SEED duration=$DURATION size=\${WIDTH}x\${HEIGHT} fps=$FPS image=$IMAGE secret=\${ORVLET_TEST_SECRET:-none} pass=\${ORVLET_TEST_PASS:-none}" >> "$FAKE_LOG"
COLOUR=$(printf '%06x' $(( (SEED * 2654435761) % 16777216 )))
"${ffmpeg}" -hide_banner -loglevel error -y -f lavfi -i "color=c=0x$COLOUR:s=\${WIDTH}x\${HEIGHT}:r=$FPS:d=$DURATION" -c:v libx264 -pix_fmt yuv420p "$OUT"
`;

function routeConfig(executable: string, overrides: Partial<CommandRouteConfig> = {}): CommandRouteConfig {
  const parsed = commandRoutesFileSchema.parse({
    schema: 1,
    routes: [
      {
        id: "fake-video-model",
        label: "Fake video model",
        kind: "local",
        executable,
        args: ["--prompt={prompt}", "--seed={seed}", "--duration={duration}", "--width={width}", "--height={height}", "--fps={fps}", "--out={out}", { when: "reference", args: ["--image={reference}"] }],
        maxClipSeconds: 6,
        traits: { videoModel: true, referenceImages: true, audio: false },
        model: "fake-model-1",
      },
    ],
  }).routes[0]!;
  // Applied after validation so a test can use a timeout shorter than the file format allows.
  return { ...parsed, ...overrides };
}

async function sandbox(t: test.TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-movie-cmd-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const project = join(base, "project");
  await mkdir(project, { recursive: true });
  return { base, project, scope: { taskId: "task-1", workspacePath: project } };
}

function serviceWith(options: Parameters<typeof withMovieProjects>[2]) {
  const stub = { listArtifacts: async () => [] } as unknown as IArtifactService;
  return withMovieProjects(stub, async () => true, options);
}

test("route file: missing is fine, invalid is reported and never rewritten, reserved ids and relative paths are refused", async (t) => {
  const { base } = await sandbox(t);
  const file = join(base, "routes.json");
  assert.deepEqual(await loadCommandRoutes(file), { routes: [] });
  await writeFile(file, "{ not json", "utf8");
  const broken = await loadCommandRoutes(file);
  assert.equal(broken.routes.length, 0);
  assert.match(broken.problem ?? "", /not valid JSON/);
  assert.equal(await readFile(file, "utf8"), "{ not json");
  await writeFile(file, JSON.stringify({ schema: 1, routes: [{ id: "procedural-slate", label: "x", kind: "local", executable: "/bin/echo", maxClipSeconds: 4 }] }));
  assert.match((await loadCommandRoutes(file)).problem ?? "", /reserved or repeated/);
  await writeFile(file, JSON.stringify({ schema: 1, routes: [{ id: "tool", label: "x", kind: "local", executable: "relative/tool", maxClipSeconds: 4 }] }));
  assert.match((await loadCommandRoutes(file)).problem ?? "", /absolute path/);
  await writeFile(file, JSON.stringify({ schema: 1, routes: [{ id: "tool", label: "x", kind: "cloud", executable: "/bin/echo", maxClipSeconds: 4 }] }));
  assert.match((await loadCommandRoutes(file)).problem ?? "", /invalid/);
  await writeFile(file, JSON.stringify({ schema: 1, routes: [{ id: "tool", label: "Tool", kind: "external", executable: "/bin/echo", maxClipSeconds: 4, shell: true }] }));
  assert.match((await loadCommandRoutes(file)).problem ?? "", /invalid/, "unknown keys are refused");
  await writeFile(file, JSON.stringify({ schema: 1, routes: [{ id: "tool", label: "Tool", kind: "external", executable: "/bin/echo", maxClipSeconds: 4 }] }));
  const ok = await loadCommandRoutes(file);
  assert.equal(ok.problem, undefined);
  assert.equal(ok.routes[0]!.info.kind, "external");
  assert.equal(ok.routes[0]!.info.configured, true);
});

test("route file: a bare {prompt} argument is refused unless it follows a literal --, so a prompt starting with -- is never an option", async (t) => {
  const { base } = await sandbox(t);
  const file = join(base, "routes.json");
  const route = (args: unknown[]) => ({ schema: 1, routes: [{ id: "tool", label: "Tool", kind: "local", executable: "/bin/echo", maxClipSeconds: 4, args }] });
  for (const args of [["{prompt}"], ["{prompt}{seed}"], ["{prompt}.txt"], ["--seed={seed}", " {prompt}x"], ["--seed={seed}", " {prompt} "], [{ when: "reference", args: ["--image={reference}", "{prompt}"] }], ["--prompt", "{prompt}"]]) {
    await writeFile(file, JSON.stringify(route(args)));
    const refused = await loadCommandRoutes(file);
    assert.equal(refused.routes.length, 0, JSON.stringify(args));
    assert.match(refused.problem ?? "", /argument starting with \{prompt\} could be read as an option/, JSON.stringify(args));
  }
  // Bound inside one element, or after the literal separator, is safe.
  for (const args of [["--prompt={prompt}"], ["-p={prompt}"], ["--out={out}", "--", "{prompt}"], ["prompt:{prompt}"], ["x{prompt}"], ["--out={out}", "--", "{prompt}{seed}"]]) {
    await writeFile(file, JSON.stringify(route(args)));
    const accepted = await loadCommandRoutes(file);
    assert.equal(accepted.problem, undefined, JSON.stringify(args));
    assert.equal(accepted.routes.length, 1);
  }
  // A hostile prompt stays one argv element, bound to its option name.
  const config = routeConfig("/bin/echo");
  const hostile = "--out=/etc/passwd --seed=1";
  const args = buildCommandArgs(config, { prompt: hostile, durationSeconds: 2, width: 64, height: 36, fps: 24, seed: 3, outPath: "/tmp/o.mp4", referenceImages: [] });
  assert.equal(args[0], `--prompt=${hostile}`);
  assert.deepEqual(args.filter((arg) => arg.startsWith("--out=")), ["--out=/tmp/o.mp4"], "the prompt text is data inside its own element, not a second option");
});

test("arguments: placeholders fill one argv element each (no shell), reference groups only with a reference", () => {
  const config = routeConfig("/bin/echo");
  const base = { prompt: "a girl; rm -rf / $(touch x) `id`", durationSeconds: 2, width: 640, height: 360, fps: 24, seed: 9, outPath: "/tmp/o.mp4" };
  assert.deepEqual(buildCommandArgs(config, { ...base, referenceImages: [] }), [
    "--prompt=a girl; rm -rf / $(touch x) `id`", "--seed=9", "--duration=2.000", "--width=640", "--height=360", "--fps=24", "--out=/tmp/o.mp4",
  ]);
  assert.deepEqual(buildCommandArgs(config, { ...base, referenceImages: ["/p/face.png", "/p/other.png"] }).slice(-1), ["--image=/p/face.png"]);
});

test("arguments: a second-reference group carries the second image (a last frame) and is dropped without one", () => {
  const config = routeConfig("/bin/echo", {
    args: ["--prompt={prompt}", "--out={out}", { when: "reference", args: ["--image={reference}"] }, { when: "second-reference", args: ["--last-image={reference}"] }],
  });
  const base = { prompt: "p", durationSeconds: 2, width: 64, height: 64, fps: 24, seed: 1, outPath: "/tmp/o.mp4" };
  assert.deepEqual(buildCommandArgs(config, { ...base, referenceImages: ["/p/first.png", "/p/last.png"] }).slice(-2), ["--image=/p/first.png", "--last-image=/p/last.png"]);
  assert.deepEqual(buildCommandArgs(config, { ...base, referenceImages: ["/p/first.png"] }).slice(-1), ["--image=/p/first.png"]);
  assert.equal(commandRoutesFileSchema.safeParse({ schema: 1, routes: [{ ...config, args: [{ when: "third", args: ["x"] }] }] }).success, false);
});

test("command route: a real tool makes a clip from prompt, seed and reference; only declared environment reaches it", { skip }, async (t) => {
  const { base, project, scope } = await sandbox(t);
  const log = join(base, "tool.log");
  const tool = await writeTool(base, "model-tool", goodToolBody(tools!.ffmpeg));
  process.env.ORVLET_TEST_SECRET = "must-not-reach-the-tool";
  process.env.ORVLET_TEST_PASS = "declared-pass-through";
  t.after(() => {
    delete process.env.ORVLET_TEST_SECRET;
    delete process.env.ORVLET_TEST_PASS;
  });
  const config = routeConfig(tool, { env: { FAKE_LOG: log }, passEnv: ["ORVLET_TEST_PASS"] });
  const service = serviceWith({ routes: [], commandRoutes: async () => ({ routes: [createCommandRoute(config)] }) });
  const created = await service.createMovieProject!({ ...scope, title: "Tool movie", output: { width: 640, height: 360, fps: 24 } });
  const movieId = created.movie.id;
  const edit = async (change: Parameters<NonNullable<typeof service.editMovieProject>>[0]["edit"]) =>
    service.editMovieProject!({ ...scope, movieId, expectedRev: (await service.readMovieProject!({ ...scope, movieId })).movie.rev, edit: change });
  await edit({ type: "addScene", id: "scene-1", title: "One" });
  await edit({ type: "addShot", id: "shot-1", sceneId: "scene-1", title: "Walk", prompt: "a fox walks through snow", durationSeconds: 3 });
  const face = join(base, "fox.png");
  await run(tools!.ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=orange:s=128x128", "-frames:v", "1", face]);
  await service.runMovieOperation!({ ...scope, movieId, operation: { type: "addReference", sourcePath: face, name: "Fox", kind: "character" } });
  const withRef = await service.readMovieProject!({ ...scope, movieId });
  await edit({ type: "updateShot", shotId: "shot-1", referenceIds: [withRef.movie.references[0]!.id] });

  const detail = await service.readMovieProject!({ ...scope, movieId });
  const info = detail.routes.find((route) => route.id === "fake-video-model")!;
  assert.equal(info.available, true);
  assert.equal(info.configured, true);
  assert.equal(info.model, "fake-model-1");
  assert.deepEqual(info.traits, { videoModel: true, referenceImages: true, audio: false });

  const result = await service.runMovieOperation!({ ...scope, movieId, operation: { type: "generate", shotId: "shot-1", routeId: "fake-video-model", seed: 5 } });
  assert.equal(result.outcome?.ok, true, result.outcome?.reason);
  const shot = result.detail.movie.scenes[0]!.shots[0]!;
  const revision = shot.revisions[0]!;
  assert.equal(revision.kind, "generated");
  assert.equal(revision.route?.id, "fake-video-model");
  assert.equal(revision.seed, 5);
  assert.equal(Object.keys(revision.referenceHashes).length, 1, "the reference hash is recorded");
  const clip = await probeMedia(tools!, join(project, "movies", movieId, revision.path));
  assert.equal(clip.width, 640);
  assert.ok(Math.abs(clip.durationSeconds - 3) < 0.2);
  const logged = await readFile(log, "utf8");
  assert.match(logged, /prompt=a fox walks through snow seed=5 duration=3\.000 size=640x360 fps=24 image=.*\/references\/ref-/);
  assert.match(logged, /secret=none pass=declared-pass-through/, "the tool got only the declared environment");
  assert.deepEqual((await readdir(join(project, "movies", movieId, "shots", "shot-1"))).filter((name) => name.endsWith(".tmp.mp4")), []);
});

test("command route failures: a failing tool, a tool that writes nothing, garbage, and a timeout never become revisions", { skip }, async (t) => {
  const { base, project, scope } = await sandbox(t);
  const failing = await writeTool(base, "fail-tool", `echo "model weights missing" >&2\nexit 3`);
  const silent = await writeTool(base, "silent-tool", `exit 0`);
  const garbage = await writeTool(base, "garbage-tool", `echo "not a video" > "$OUT"`);
  const hang = await writeTool(base, "hang-tool", `exec sleep 120`);
  // Asked for 2 s on a route limited to 6 s, the tool ignores the request and writes 8 s.
  const long = await writeTool(base, "long-tool", `"${tools!.ffmpeg}" -hide_banner -loglevel error -y -f lavfi -i "color=c=0x336699:s=\${WIDTH}x\${HEIGHT}:r=$FPS:d=8" -c:v libx264 -pix_fmt yuv420p "$OUT"`);
  const routes = [
    createCommandRoute(routeConfig(long, { id: "long", label: "Overlong tool", env: { FAKE_LOG: join(base, "long.log") } })),
    createCommandRoute(routeConfig(failing, { id: "fail" , label: "Failing tool" })),
    createCommandRoute(routeConfig(silent, { id: "silent", label: "Silent tool" })),
    createCommandRoute(routeConfig(garbage, { id: "garbage", label: "Garbage tool" })),
    createCommandRoute(routeConfig(hang, { id: "hang", label: "Hanging tool", timeoutSeconds: 1 })),
    createCommandRoute(routeConfig(join(base, "missing-tool"), { id: "missing", label: "Missing tool" })),
  ];
  const service = serviceWith({ routes: [], commandRoutes: async () => ({ routes }) });
  const created = await service.createMovieProject!({ ...scope, title: "Failures" });
  const movieId = created.movie.id;
  const edit = async (change: Parameters<NonNullable<typeof service.editMovieProject>>[0]["edit"]) =>
    service.editMovieProject!({ ...scope, movieId, expectedRev: (await service.readMovieProject!({ ...scope, movieId })).movie.rev, edit: change });
  await edit({ type: "addScene", id: "scene-1", title: "One" });
  await edit({ type: "addShot", id: "shot-1", sceneId: "scene-1", title: "Shot", prompt: "x", durationSeconds: 2 });
  const expectations: Array<[string, RegExp]> = [
    ["fail", /Failing tool failed \(exit 3\): model weights missing/],
    ["silent", /wrote no video/],
    ["garbage", /not a playable video/],
    ["long", /Overlong tool wrote a 8\.0 s clip, over its 6 s limit, so it was not kept/],
    ["hang", /did not finish within 1 s and was stopped/],
    ["missing", /unavailable: .*missing-tool/],
  ];
  for (const [routeId, pattern] of expectations) {
    const result = await service.runMovieOperation!({ ...scope, movieId, operation: { type: "generate", shotId: "shot-1", routeId } });
    assert.equal(result.outcome?.ok, false, routeId);
    assert.match(result.outcome?.reason ?? "", pattern, routeId);
    const shot = result.detail.movie.scenes[0]!.shots[0]!;
    assert.equal(shot.revisions.length, 0, `${routeId} left no revision`);
    assert.equal(shot.lastFailure?.routeId, routeId);
  }
  const names = await readdir(join(project, "movies", movieId, "shots", "shot-1"));
  assert.deepEqual(names, [], "no partial or temporary files remain");
});

test("cancelling a generation stops the tool and its children, keeps the earlier clip and records no failure", { skip }, async (t) => {
  const { base, project, scope } = await sandbox(t);
  const marker = join(base, "started");
  const pidFile = join(base, "child.pid");
  // The tool starts a child (as a Python wrapper would) and waits for it.
  const slow = await writeTool(base, "slow-tool", `echo $$ > "${marker}"\nsleep 120 &\necho $! > "${pidFile}"\nwait`);
  const quick = await writeTool(base, "quick-tool", goodToolBody(tools!.ffmpeg));
  const service = serviceWith({
    routes: [],
    commandRoutes: async () => ({
      routes: [
        createCommandRoute(routeConfig(slow, { id: "slow", label: "Slow tool", timeoutSeconds: 600 })),
        createCommandRoute(routeConfig(quick, { id: "quick", label: "Quick tool", env: { FAKE_LOG: join(base, "q.log") } })),
      ],
    }),
  });
  const created = await service.createMovieProject!({ ...scope, title: "Cancel" });
  const movieId = created.movie.id;
  const edit = async (change: Parameters<NonNullable<typeof service.editMovieProject>>[0]["edit"]) =>
    service.editMovieProject!({ ...scope, movieId, expectedRev: (await service.readMovieProject!({ ...scope, movieId })).movie.rev, edit: change });
  await edit({ type: "addScene", id: "scene-1", title: "One" });
  await edit({ type: "addShot", id: "shot-1", sceneId: "scene-1", title: "Shot", prompt: "x", durationSeconds: 2 });
  const first = await service.runMovieOperation!({ ...scope, movieId, operation: { type: "generate", shotId: "shot-1", routeId: "quick", seed: 1 } });
  assert.equal(first.outcome?.ok, true, first.outcome?.reason);
  const earlier = first.detail.movie.scenes[0]!.shots[0]!.activeRevisionId;

  const running = service.runMovieOperation!({ ...scope, movieId, operation: { type: "generate", shotId: "shot-1", routeId: "slow", jobId: "job-slow" } });
  await until(() => exists(pidFile), "the tool's child to start");
  const childPid = Number((await readFile(pidFile, "utf8")).trim());
  assert.ok(alive(childPid), "the child is running");
  assert.deepEqual(await service.cancelMovieOperation!({ ...scope, movieId, jobId: "other" }), { cancelled: false, jobs: 0 });
  assert.deepEqual(await service.cancelMovieOperation!({ ...scope, movieId, jobId: "job-slow" }), { cancelled: true, jobs: 1 });
  const result = await running;
  assert.equal(result.outcome?.ok, false);
  assert.equal(result.outcome?.cancelled, true);
  const shot = result.detail.movie.scenes[0]!.shots[0]!;
  assert.equal(shot.activeRevisionId, earlier, "the earlier clip stays active");
  assert.equal(shot.revisions.length, 1);
  assert.equal(shot.lastFailure, undefined, "a user cancel is not a failure");
  await until(async () => !alive(childPid), "the tool's child to stop");
  assert.deepEqual((await readdir(join(project, "movies", movieId, "shots", "shot-1"))).filter((name) => name.startsWith(".")), []);
  // Nothing is left running: a second cancel finds no job.
  assert.deepEqual(await service.cancelMovieOperation!({ ...scope, movieId }), { cancelled: false, jobs: 0 });
  // The job id is free again.
  const again = await service.runMovieOperation!({ ...scope, movieId, operation: { type: "generate", shotId: "shot-1", routeId: "quick", seed: 2, jobId: "job-slow" } });
  assert.equal(again.outcome?.ok, true, again.outcome?.reason);
});

test("cancelling an export stops ffmpeg and leaves no partial file or report", { skip }, async (t) => {
  const { base, project, scope } = await sandbox(t);
  const marker = join(base, "export-started");
  const slowFfmpeg = join(base, "slow-ffmpeg");
  // ffmpeg that behaves like a long encode; ffprobe stays real (the host uses it for import).
  await writeFile(slowFfmpeg, `#!/bin/sh\ncase "$*" in *-version*) echo "ffmpeg slow-test";; *) echo $$ > "${marker}"; exec sleep 120;; esac\n`, "utf8");
  await chmod(slowFfmpeg, 0o755);
  const service = serviceWith({ routes: [], tools: async () => ({ ffmpeg: slowFfmpeg, ffprobe: tools!.ffprobe }) });
  const created = await service.createMovieProject!({ ...scope, title: "Slow export" });
  const movieId = created.movie.id;
  const edit = async (change: Parameters<NonNullable<typeof service.editMovieProject>>[0]["edit"]) =>
    service.editMovieProject!({ ...scope, movieId, expectedRev: (await service.readMovieProject!({ ...scope, movieId })).movie.rev, edit: change });
  await edit({ type: "addScene", id: "scene-1", title: "One" });
  await edit({ type: "addShot", id: "shot-1", sceneId: "scene-1", title: "Shot", durationSeconds: 2 });
  const clip = join(base, "clip.mp4");
  await lavfi(clip, { size: "640x360", fps: 24, seconds: 2, audio: false, colour: "teal" });
  await service.runMovieOperation!({ ...scope, movieId, operation: { type: "import", shotId: "shot-1", sourcePath: clip } });

  const exporting = service.exportMovieProject!({ ...scope, movieId, jobId: "export-1" });
  const settled = exporting.then(() => null, (error: Error) => error);
  await until(() => exists(marker), "ffmpeg to start");
  const pid = Number((await readFile(marker, "utf8")).trim());
  assert.ok(alive(pid));
  assert.deepEqual(await service.cancelMovieOperation!({ ...scope, movieId, jobId: "export-1" }), { cancelled: true, jobs: 1 });
  const error = await settled;
  assert.ok(error, "the export was rejected");
  assert.match(error.message, /Cancelled/);
  await until(async () => !alive(pid), "ffmpeg to stop");
  const exportsDir = join(project, "movies", movieId, "exports");
  const left = (await readdir(exportsDir).catch(() => [])).filter((name) => name.endsWith(".mp4") || name.endsWith(".report.json"));
  assert.deepEqual(left, [], "no partial video or report");
  assert.equal((await service.readMovieProject!({ ...scope, movieId })).exports.length, 0);
});

/** A 24 kHz mono WAV of `seconds` of tone, as the engine's speech endpoint returns. */
async function speechWav(dir: string, name: string, seconds: number): Promise<Uint8Array> {
  const file = join(dir, name);
  await run(tools!.ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=24000:duration=${seconds}`, "-ac", "1", "-c:a", "pcm_s16le", file]);
  return new Uint8Array(await readFile(file));
}

async function meanVolume(file: string): Promise<number> {
  const result = await run(tools!.ffmpeg, ["-hide_banner", "-nostats", "-i", file, "-vn", "-af", "volumedetect", "-f", "null", "-"]).catch((error) => error as { stderr: string });
  const match = /mean_volume: (-?[\d.]+) dB/.exec((result as { stderr: string }).stderr);
  return match ? Number(match[1]) : Number.NEGATIVE_INFINITY;
}

test("narration: generated speech is stored, mixed into the export, warned when it overruns, and cancellable", { skip }, async (t) => {
  const { base, project, scope } = await sandbox(t);
  const requests: Array<{ text: string; voice: string; model?: string }> = [];
  let hold = false;
  const speech: MovieSpeechEngine = {
    listVoices: async () => [
      { id: "voice-de", name: "Hans", language: "de-DE", quality: 3 },
      { id: "voice-en-low", name: "Basic", language: "en-US", quality: 1 },
      { id: "voice-en-best", name: "Best", language: "en-GB", quality: 3 },
    ],
    synthesize: async (request) => {
      requests.push({ text: request.text, voice: request.voice, ...(request.model ? { model: request.model } : {}) });
      if (hold)
        await new Promise<void>((_resolve, reject) => request.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
      return speechWav(base, "speech.wav", request.text.length > 50 ? 5 : 1.5);
    },
  };
  const service = serviceWith({ routes: [], speech });
  const created = await service.createMovieProject!({ ...scope, title: "Narrated", output: { width: 640, height: 360, fps: 24 } });
  const movieId = created.movie.id;
  assert.equal(created.narrationAvailable, true);
  const edit = async (change: Parameters<NonNullable<typeof service.editMovieProject>>[0]["edit"]) =>
    service.editMovieProject!({ ...scope, movieId, expectedRev: (await service.readMovieProject!({ ...scope, movieId })).movie.rev, edit: change });
  await edit({ type: "addScene", id: "scene-1", title: "One" });
  await edit({ type: "addShot", id: "shot-1", sceneId: "scene-1", title: "Shot", durationSeconds: 3 });
  const clip = join(base, "silent.mp4");
  await lavfi(clip, { size: "640x360", fps: 24, seconds: 3, audio: false, colour: "navy" });
  await service.runMovieOperation!({ ...scope, movieId, operation: { type: "import", shotId: "shot-1", sourcePath: clip } });

  const silentExport = await service.exportMovieProject!({ ...scope, movieId });
  const silentVolume = await meanVolume(join(project, "movies", movieId, silentExport.outputPath));
  assert.ok(silentVolume < -80 || silentVolume === Number.NEGATIVE_INFINITY, `silent before narration (${silentVolume})`);

  const narrated = await service.runMovieOperation!({ ...scope, movieId, operation: { type: "narrate", shotId: "shot-1", text: "The fox crosses the snow." } });
  assert.equal(narrated.outcome?.ok, true, narrated.outcome?.reason);
  assert.deepEqual(requests[0], { text: "The fox crosses the snow.", voice: "voice-en-best", model: "apple-speech" }, "the best English voice is the default");
  const narration = narrated.detail.movie.scenes[0]!.shots[0]!.narration!;
  assert.equal(narration.voice, "voice-en-best");
  assert.ok(Math.abs(narration.durationSeconds - 1.5) < 0.1);
  assert.equal(narrated.detail.timeline.shots[0]!.narrationSeconds, 1.5);
  assert.deepEqual(narrated.detail.timeline.warnings, []);

  const exported = await service.exportMovieProject!({ ...scope, movieId });
  assert.notEqual(exported.timelineHash, silentExport.timelineHash, "narration changes the timeline hash");
  assert.equal(exported.verification.ok, true);
  assert.equal(exported.verification.hasAudio, true);
  const narratedPath = join(project, "movies", movieId, exported.outputPath);
  assert.ok((await meanVolume(narratedPath)) > -40, "the exported movie carries the narration");
  const again = await service.exportMovieProject!({ ...scope, movieId });
  assert.equal(again.reused, true);
  assert.equal(again.sha256, exported.sha256);

  // A longer line overruns the 3 s slot: warned, and the export cuts it at the slot end.
  const long = await service.runMovieOperation!({ ...scope, movieId, operation: { type: "narrate", shotId: "shot-1", text: "x".repeat(60) } });
  assert.equal(long.outcome?.ok, true);
  assert.deepEqual(long.detail.timeline.warnings.map((warning) => warning.kind), ["narration-overrun"]);
  const cut = await service.exportMovieProject!({ ...scope, movieId });
  assert.equal(cut.verification.ok, true);
  assert.ok(Math.abs(cut.verification.durationSeconds - 3) < 0.1);

  // Cancel mid-synthesis: the earlier narration stays.
  hold = true;
  const pending = service.runMovieOperation!({ ...scope, movieId, operation: { type: "narrate", shotId: "shot-1", text: "never spoken", jobId: "nar-1" } });
  await until(async () => requests.length === 3, "synthesis to start");
  assert.deepEqual(await service.cancelMovieOperation!({ ...scope, movieId, jobId: "nar-1" }), { cancelled: true, jobs: 1 });
  const cancelled = await pending;
  assert.equal(cancelled.outcome?.cancelled, true);
  assert.equal(cancelled.detail.movie.scenes[0]!.shots[0]!.narration?.text, "x".repeat(60));
  hold = false;

  // Clearing narration is an ordinary edit and restores silence; failures keep what was stored.
  const cleared = await edit({ type: "clearNarration", shotId: "shot-1" });
  assert.equal(cleared.movie.scenes[0]!.shots[0]!.narration, undefined);
  const refused = await service.runMovieOperation!({ ...scope, movieId, operation: { type: "narrate", shotId: "shot-1", text: "" } }).catch((error: Error) => error);
  assert.match((refused as Error).message, /1 to 1000 characters/);
});

test("narration is unavailable without an engine", { skip }, async (t) => {
  const { scope } = await sandbox(t);
  const service = serviceWith({ routes: [] });
  const created = await service.createMovieProject!({ ...scope, title: "No engine" });
  assert.equal(created.narrationAvailable, false);
  const movieId = created.movie.id;
  await service.editMovieProject!({ ...scope, movieId, expectedRev: created.movie.rev, edit: { type: "addScene", id: "scene-1", title: "One" } });
  const detail = await service.readMovieProject!({ ...scope, movieId });
  await service.editMovieProject!({ ...scope, movieId, expectedRev: detail.movie.rev, edit: { type: "addShot", id: "shot-1", sceneId: "scene-1", title: "S", durationSeconds: 2 } });
  await assert.rejects(
    service.runMovieOperation!({ ...scope, movieId, operation: { type: "narrate", shotId: "shot-1", text: "Hello" } }),
    /needs the Orvlet Engine/,
  );
});
