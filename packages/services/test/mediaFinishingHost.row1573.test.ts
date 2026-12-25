// Run with: pnpm exec tsx --test packages/services/test/mediaFinishingHost.row1573.test.ts
// specs/media-finishing.md, "Model routes" and "Local Host service": the model route contract with
// its weights hash, refusals before any process starts, cancellation of the whole tool process
// group, project confinement, and the job status/history/verify surface. A real child process
// stands in for the learned model (FFmpeg scaling), so this needs ffmpeg and ffprobe on PATH.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createFinishingHost } from "../src/media-finishing/finishingHost.js";
import type { FinishingJobView } from "../src/media-finishing/finishing.js";
import { locateMovieTools } from "../src/movie-projects/movieMedia.js";

const run = promisify(execFile);

async function waitDone(host: ReturnType<typeof createFinishingHost>, workspace: { workspacePath: string }, jobId: string): Promise<FinishingJobView> {
  for (let i = 0; i < 600; i += 1) {
    const view = await host.status({ workspace, jobId });
    if (view && view.state !== "running") return view;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("job did not finish");
}

async function setup() {
  const tools = await locateMovieTools();
  const root = await realpath(await mkdtemp(join(tmpdir(), "finish-host-")));
  const project = join(root, "project");
  await mkdir(join(project, "clips"), { recursive: true });
  await run(tools.ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=10:duration=1", "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
    "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", join(project, "clips", "source.mp4")]);
  await run(tools.ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=48x32", "-frames:v", "1", join(project, "clips", "still.png")]);
  const weights = join(root, "weights.bin");
  await writeFile(weights, "pretend weights");
  const weightsSha256 = createHash("sha256").update("pretend weights").digest("hex");
  // The stand-in tool: scales with FFmpeg (found on the PATH the Host gives it) like a model would.
  const tool = join(root, "fake-sr.mjs");
  await writeFile(tool, `#!${process.execPath}
import { spawnSync, spawn } from "node:child_process";
const arg = (name) => process.argv.find((a) => a.startsWith("--" + name + "="))?.split("=").slice(1).join("=");
const input = arg("input"), output = arg("output"), scale = Number(arg("scale"));
if (arg("sleep")) { spawn("sleep", ["30"], { stdio: "ignore" }); await new Promise((r) => setTimeout(r, 30000)); }
const isImage = input.endsWith(".png");
const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-i", input, "-vf", "scale=iw*" + scale + ":ih*" + scale + ":flags=lanczos",
  ...(isImage ? ["-frames:v", "1", "-f", "image2", "-c:v", "png"] : ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-f", "mp4"]), output]);
process.exit(r.status ?? 1);
`);
  await chmod(tool, 0o755);
  const route = (extra: Record<string, unknown> = {}, args: string[] = []) => ({
    kind: "model", id: "fake-sr", label: "Fake SR", executable: tool,
    args: ["--input={input}", "--output={output}", "--scale={scale}", ...args],
    model: { id: "test/fake-sr", weights, weightsSha256, license: "CC0-1.0" }, scales: [2, 4], ...extra,
  });
  const routesFile = join(root, "finishing-routes.json");
  await writeFile(routesFile, JSON.stringify({ schema: 1, routes: [route()] }));
  const host = createFinishingHost({ routesFile: () => routesFile });
  return { root, project, routesFile, route, host, workspace: { workspacePath: project } };
}

test("a model route upscales a clip and an image, records the model, and is refused outside its contract", async () => {
  const { root, project, routesFile, route, host, workspace } = await setup();
  const routes = await host.listRoutes({ workspace });
  assert.deepEqual(routes.map((entry) => [entry.id, entry.available]), [["local:ffmpeg", true], ["model:fake-sr", true]]);
  const job = await host.start({ workspace, sourcePath: "clips/source.mp4", operations: [{ kind: "learned-upscale", scale: 2 }], routeId: "model:fake-sr" });
  const done = await waitDone(host, workspace, job.jobId);
  assert.equal(done.state, "succeeded", JSON.stringify(done));
  if (done.state !== "succeeded") return;
  assert.equal(done.outputPath, "clips/source.finished.mp4");
  assert.equal(done.manifest.route.kind, "model");
  assert.equal(done.manifest.route.model?.id, "test/fake-sr");
  assert.equal(done.manifest.output.probe.video?.width, 192);
  assert.equal(done.manifest.generatedDetail, true);
  assert.ok(done.manifest.validation.checks.some((check) => check.name === "audio-video-sync" && check.ok));
  const image = await host.start({ workspace, sourcePath: "clips/still.png", operations: [{ kind: "learned-upscale", scale: 4 }], routeId: "model:fake-sr" });
  const imageDone = await waitDone(host, workspace, image.jobId);
  assert.equal(imageDone.state === "succeeded" && imageDone.manifest.output.probe.video?.width, 192);
  const history = await host.history({ workspace, folder: "clips" });
  assert.equal(history.length, 2);
  assert.deepEqual(await host.verify({ workspace, manifestPath: history[0]!.manifestPath }), { status: "intact", detail: "Export and source match the manifest." });

  // Refusals before any process runs.
  const refusals: [Parameters<typeof host.start>[0], RegExp][] = [
    [{ workspace, sourcePath: "clips/source.mp4", operations: [{ kind: "learned-upscale", scale: 3 }], routeId: "model:fake-sr" }, /supports scale 2, 4/],
    [{ workspace, sourcePath: "clips/source.mp4", operations: [{ kind: "learned-upscale", scale: 2 }, { kind: "denoise" }], routeId: "model:fake-sr" }, /exactly one learned-upscale/],
    [{ workspace, sourcePath: "clips/source.mp4", operations: [{ kind: "learned-upscale", scale: 2 }], routeId: "local:ffmpeg" }, /only through a model route/],
  ];
  for (const [request, message] of refusals) {
    const started = await host.start(request);
    const view = await waitDone(host, workspace, started.jobId);
    assert.equal(view.state, "failed");
    assert.match(view.state === "failed" ? view.message : "", message);
  }
  await writeFile(routesFile, JSON.stringify({ schema: 1, routes: [route({ model: { id: "test/fake-sr", weights: join(root, "weights.bin"), weightsSha256: "0".repeat(64), license: "CC0-1.0" } })] }));
  const mismatch = await waitDone(host, workspace, (await host.start({ workspace, sourcePath: "clips/source.mp4", operations: [{ kind: "learned-upscale", scale: 2 }], routeId: "model:fake-sr" })).jobId);
  assert.match(mismatch.state === "failed" ? mismatch.message : "", /do not match the declared SHA-256/);
  await assert.rejects(host.start({ workspace, sourcePath: "../outside.mp4", operations: [{ kind: "denoise" }], routeId: "local:ffmpeg" }), /relative to the project/);
  await assert.rejects(host.listRoutes({ workspace: { workspacePath: project, workspaceIdentity: "remote:docker:box:/p" } }), /remote host/);
  await writeFile(routesFile, "{ broken");
  assert.deepEqual((await host.listRoutes({ workspace })).map((entry) => entry.id), ["local:ffmpeg"]);
  await rm(root, { recursive: true, force: true });
});

test("cancel stops the model tool's whole process group and exports nothing", async () => {
  const { root, project, routesFile, route, host, workspace } = await setup();
  await writeFile(routesFile, JSON.stringify({ schema: 1, routes: [route({}, ["--sleep=1"])] }));
  const job = await host.start({ workspace, sourcePath: "clips/source.mp4", operations: [{ kind: "learned-upscale", scale: 2 }], routeId: "model:fake-sr" });
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const canceled = await host.cancel({ workspace, jobId: job.jobId });
  assert.equal(canceled?.state, "canceled");
  await new Promise((resolve) => setTimeout(resolve, 6_000));
  const { stdout } = await run("pgrep", ["-f", "fake-sr.mjs"]).catch(() => ({ stdout: "" }));
  assert.equal(stdout.trim(), "", "no tool process is left");
  const files = await readdir(join(project, "clips"));
  assert.ok(!files.some((name) => name.includes("finished") || name.includes("partial")), files.join(","));
  await rm(root, { recursive: true, force: true });
});
