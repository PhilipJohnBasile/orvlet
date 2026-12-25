// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2643 (specs/video-storyboards-row2643.md): real ffmpeg/ffprobe integration tests covering
// story-to-shot planning (model + deterministic fallback), sequential 3-shot generation with exact
// last-frame PNG extraction & conditioning handoff, shot reordering changing the final joined clip
// order (verified by decoded frame RGB), <=120 s budget enforcement, cancellation cleanup, workspace
// confinement, and remote-identity ownership refusal.
// Run with: pnpm exec tsx --test packages/services/test/videoStoryboardHost.row2643.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  LOCAL_SYNTHETIC_STORYBOARD_ROUTE_ID,
  moveStoryboardShot,
  type VideoStoryboard,
} from "@orvlet/shared";
import { commandRoutesFileSchema, createCommandRoute } from "../src/movie-projects/movieCommandRoutes.js";
import { locateMovieTools, sha256OfFile } from "../src/movie-projects/movieMedia.js";
import { createVideoStoryboardHost, type VideoStoryboardHost } from "../src/video-storyboards/videoStoryboardHost.js";

async function makeTempWorkspace() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "storyboard-host-")));
  const workspace = join(root, "project");
  await mkdir(workspace, { recursive: true });
  return { root, workspace, ws: { workspacePath: workspace } };
}

async function waitForSettled(
  host: VideoStoryboardHost,
  workspace: { workspacePath: string },
  storyboardId: string,
  timeoutMs = 30_000,
): Promise<VideoStoryboard> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const current = await host.get({ workspace, storyboardId });
    assert.ok(current, `storyboard ${storyboardId} disappeared`);
    if (current.status !== "generating" && current.status !== "joining") return current;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for storyboard ${storyboardId} (${current.status})`);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

/** Samples the center pixel RGB of a specific 0-based frame from a video or image file using ffmpeg. */
function sampleFrameCenterRgb(ffmpeg: string, filePath: string, width: number, height: number, frameIndex?: number): [number, number, number] {
  const args = [
    "-hide_banner", "-nostdin", "-v", "error",
    "-i", filePath,
    ...(frameIndex !== undefined ? ["-vf", `select=eq(n\\,${frameIndex})`, "-fps_mode", "vfr"] : []),
    "-frames:v", "1",
    "-f", "rawvideo", "-pix_fmt", "rgb24",
    "-",
  ];
  const raw = execFileSync(ffmpeg, args);
  const cx = Math.floor(width / 2);
  const cy = Math.floor(height / 2);
  const offset = (cy * width + cx) * 3;
  return [raw[offset]!, raw[offset + 1]!, raw[offset + 2]!];
}

function rgbDistance(a: [number, number, number], b: [number, number, number]): number {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}

async function listPartialFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (current: string) => {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name.includes(".partial")) found.push(full);
    }
  };
  await walk(dir);
  return found;
}

test("plans a story with model JSON or deterministic fallback, chains 3 shots by last-frame PNG, reorders, and joins in new order", async () => {
  const { root, workspace, ws } = await makeTempWorkspace();
  const tools = await locateMovieTools();
  try {
    // 1. Model-assisted planning + fallback behavior
    let plannerResponse = JSON.stringify({
      title: "Harbor Departure",
      shots: [
        { title: "Lantern Pier", prompt: "Crimson lantern glowing on a wet wooden pier at dawn", durationSeconds: 1, cameraNote: "Wide static", continuityNote: "Opening beat" },
        { title: "Skiff Launch", prompt: "Emerald wooden skiff pushing away into calm morning water", durationSeconds: 1, cameraNote: "Slow push-in", continuityNote: "Continue from Shot 1 last frame" },
        { title: "Open Sea", prompt: "Cobalt horizon as sunlight hits the lighthouse beyond the harbor", durationSeconds: 1, cameraNote: "Pull-back wide", continuityNote: "Continue from Shot 2 last frame" },
      ],
    });
    const host = createVideoStoryboardHost({
      planner: {
        listModels: async () => ["local-qwen-planner"],
        complete: async () => plannerResponse,
      },
    });

    assert.deepEqual(await host.listPlannerModels({ workspace: ws }), ["local-qwen-planner"]);
    const routes = await host.listRoutes({ workspace: ws });
    assert.ok(routes.some((route) => route.routeId === LOCAL_SYNTHETIC_STORYBOARD_ROUTE_ID && route.available && !route.generative));

    const planned = await host.plan({
      workspace: ws,
      story: "A lantern lights a misty pier. A boat leaves the dock. Sunlight breaks over the sea.",
      plannerModel: "local-qwen-planner",
      width: 128,
      height: 80,
      fps: 24,
    });
    assert.equal(planned.ok, true);
    if (!planned.ok) return;
    assert.equal(planned.storyboard.plannerSource, "model");
    assert.equal(planned.storyboard.plannerModel, "local-qwen-planner");
    assert.equal(planned.storyboard.shots.length, 3);

    // Invalid model output transparently falls back to deterministic local planner.
    plannerResponse = "not json at all";
    const fallbackPlan = await host.plan({
      workspace: ws,
      story: "Rain falls on red tiles. A cat leaps onto a warm windowsill. Steam rises from a teacup inside.",
      plannerModel: "local-qwen-planner",
      width: 128,
      height: 80,
      fps: 24,
    });
    assert.equal(fallbackPlan.ok, true);
    if (!fallbackPlan.ok) return;
    assert.equal(fallbackPlan.storyboard.plannerSource, "deterministic");
    assert.match(fallbackPlan.storyboard.plannerNote ?? "", /invalid plan/i);

    // 2. Sequential 3-shot generation with last-frame extraction & conditioning chaining
    const sbId = planned.storyboard.id;
    const started = await host.startGeneration({ workspace: ws, storyboardId: sbId, routeId: LOCAL_SYNTHETIC_STORYBOARD_ROUTE_ID });
    assert.equal(started.ok, true);
    const generated = await waitForSettled(host, ws, sbId);
    assert.equal(generated.status, "ready", JSON.stringify(generated));
    const [s1, s2, s3] = generated.shots;
    assert.ok(s1 && s2 && s3);
    assert.equal(s1.status, "ready");
    assert.equal(s2.status, "ready");
    assert.equal(s3.status, "ready");

    // Verify exact continuity lineage across all 3 shots.
    assert.equal(s1.continuity.conditionedFromShotId, null);
    assert.equal(s2.continuity.conditionedFromShotId, s1.id);
    assert.equal(s2.continuity.conditionedFromFramePath, s1.lastFramePath);
    assert.equal(s2.continuity.conditionedFromFrameSha256, s1.lastFrameSha256);
    assert.equal(s3.continuity.conditionedFromShotId, s2.id);
    assert.equal(s3.continuity.conditionedFromFramePath, s2.lastFramePath);
    assert.equal(s3.continuity.conditionedFromFrameSha256, s2.lastFrameSha256);

    // Verify actual decoded RGB continuity: frame 0 of shot 2 matches extracted last-frame.png of shot 1,
    // and frame 0 of shot 3 matches extracted last-frame.png of shot 2!
    const s1LastRgb = sampleFrameCenterRgb(tools.ffmpeg, join(workspace, s1.lastFramePath!), 128, 80);
    const s2FirstRgb = sampleFrameCenterRgb(tools.ffmpeg, join(workspace, s2.clipPath!), 128, 80, 0);
    const s2LastRgb = sampleFrameCenterRgb(tools.ffmpeg, join(workspace, s2.lastFramePath!), 128, 80);
    const s3FirstRgb = sampleFrameCenterRgb(tools.ffmpeg, join(workspace, s3.clipPath!), 128, 80, 0);
    const s3LastRgb = sampleFrameCenterRgb(tools.ffmpeg, join(workspace, s3.lastFramePath!), 128, 80);

    assert.ok(rgbDistance(s1LastRgb, s2FirstRgb) <= 12, `shot 2 frame 0 ${s2FirstRgb} should match shot 1 last frame ${s1LastRgb}`);
    assert.ok(rgbDistance(s2LastRgb, s3FirstRgb) <= 12, `shot 3 frame 0 ${s3FirstRgb} should match shot 2 last frame ${s2LastRgb}`);

    // 3. Reorder shots BEFORE final clip join: [shot-1, shot-2, shot-3] -> [shot-3, shot-1, shot-2]
    const reorderedShots = moveStoryboardShot(generated.shots, s3.id, 0);
    const updated = await host.updateShots({
      workspace: ws,
      storyboardId: sbId,
      shots: reorderedShots.map((shot) => ({
        id: shot.id,
        title: shot.title,
        prompt: shot.prompt,
        durationSeconds: shot.durationSeconds,
        cameraNote: shot.cameraNote,
        continuityNote: shot.continuityNote,
      })),
    });
    assert.equal(updated.ok, true);
    if (!updated.ok) return;
    assert.deepEqual(
      updated.storyboard.shots.map((shot) => shot.id),
      [s3.id, s1.id, s2.id],
    );
    assert.ok(updated.storyboard.shots.every((shot) => shot.status === "ready"), "reordering preserves generated clips");

    // 4. Join final clip and verify the joined MP4 plays in the NEW order [s3, s1, s2]!
    const joinStart = await host.joinClip({ workspace: ws, storyboardId: sbId });
    assert.equal(joinStart.ok, true);
    const joined = await waitForSettled(host, ws, sbId);
    assert.equal(joined.status, "ready", JSON.stringify(joined));
    assert.ok(joined.finalClip);
    assert.deepEqual(joined.finalClip.shotOrder, [s3.id, s1.id, s2.id]);
    assert.equal(joined.finalClip.frames, 72); // 3 shots * 1s * 24fps
    assert.equal(joined.finalClip.durationSeconds, 3);
    assert.equal(joined.finalClip.width, 128);
    assert.equal(joined.finalClip.height, 80);

    const joinedAbs = join(workspace, joined.finalClip.path);
    assert.ok((await stat(joinedAbs)).size > 0);
    const provenance = JSON.parse(await readFile(join(workspace, joined.finalClip.provenancePath), "utf8"));
    assert.deepEqual(provenance.shotOrder, [s3.id, s1.id, s2.id]);
    assert.equal(provenance.sha256, joined.finalClip.sha256);

    // Check the end-of-segment frames inside the joined MP4:
    // Segment 1 (frames 0..23) is shot-3 -> frame 20 matches s3LastRgb
    // Segment 2 (frames 24..47) is shot-1 -> frame 44 matches s1LastRgb
    // Segment 3 (frames 48..71) is shot-2 -> frame 68 matches s2LastRgb
    const seg1Rgb = sampleFrameCenterRgb(tools.ffmpeg, joinedAbs, 128, 80, 20);
    const seg2Rgb = sampleFrameCenterRgb(tools.ffmpeg, joinedAbs, 128, 80, 44);
    const seg3Rgb = sampleFrameCenterRgb(tools.ffmpeg, joinedAbs, 128, 80, 68);
    assert.ok(rgbDistance(seg1Rgb, s3LastRgb) <= 12, `segment 1 ${seg1Rgb} should match shot-3 ${s3LastRgb}`);
    assert.ok(rgbDistance(seg2Rgb, s1LastRgb) <= 12, `segment 2 ${seg2Rgb} should match shot-1 ${s1LastRgb}`);
    assert.ok(rgbDistance(seg3Rgb, s2LastRgb) <= 12, `segment 3 ${seg3Rgb} should match shot-2 ${s2LastRgb}`);
    assert.deepEqual(await listPartialFiles(join(workspace, ".orvlet", "storyboards")), []);

    // 5. Per-shot regeneration with cascade re-conditions downstream shot on updated last frame.
    const regenStart = await host.startGeneration({
      workspace: ws,
      storyboardId: sbId,
      shotId: s1.id,
      cascade: true,
      seedBase: 42,
    });
    assert.equal(regenStart.ok, true);
    const cascaded = await waitForSettled(host, ws, sbId);
    assert.equal(cascaded.status, "ready");
    // In the reordered storyboard [s3, s1, s2], s1 is at index 1 (conditioned from s3) and s2 is at index 2 (conditioned from s1).
    assert.equal(cascaded.shots[1]!.continuity.conditionedFromShotId, s3.id);
    assert.equal(cascaded.shots[1]!.continuity.conditionedFromFrameSha256, cascaded.shots[0]!.lastFrameSha256);
    assert.equal(cascaded.shots[2]!.continuity.conditionedFromShotId, s1.id);
    assert.equal(cascaded.shots[2]!.continuity.conditionedFromFrameSha256, cascaded.shots[1]!.lastFrameSha256);

    host.disposeAll();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("command video route receives exact extracted last-frame PNG bytes across 3 shots, and routes without referenceImages are refused", async () => {
  const { root, workspace, ws } = await makeTempWorkspace();
  const tools = await locateMovieTools();
  const logFile = join(root, "route-calls.jsonl");
  const scriptPath = join(root, "fake-video-gen.mjs");
  // Real child script that logs received --image SHA-256 and produces a real colored MP4 via ffmpeg.
  await writeFile(
    scriptPath,
    `#!${process.execPath}
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
const arg = (prefix) => process.argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
const out = arg("--out=");
const prompt = arg("--prompt=") ?? "";
const image = arg("--image=");
const imageSha = image ? createHash("sha256").update(readFileSync(image)).digest("hex") : null;
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ prompt, imageSha }) + "\\n");
const color = prompt.includes("alpha") ? "0xe02020" : prompt.includes("beta") ? "0x20c040" : "0x2040e0";
execFileSync(${JSON.stringify(tools.ffmpeg)}, [
  "-hide_banner", "-nostdin", "-y", "-v", "error",
  "-f", "lavfi", "-i", \`color=c=\${color}:s=96x64:r=24:d=1\`,
  "-c:v", "libx264", "-pix_fmt", "yuv420p", out
]);
`,
  );
  await chmod(scriptPath, 0o755);

  const routesConfig = commandRoutesFileSchema.parse({
    schema: 1,
    routes: [
      {
        id: "mock-ltx",
        label: "Mock LTX-Video",
        kind: "local",
        executable: scriptPath,
        args: ["--prompt={prompt}", "--out={out}", { when: "reference", args: ["--image={reference}"] }],
        maxClipSeconds: 5,
        model: "Mock/LTX-Video",
        traits: { videoModel: true, referenceImages: true, audio: false },
      },
      {
        id: "no-ref-video",
        label: "No-Reference Video",
        kind: "local",
        executable: scriptPath,
        args: ["--prompt={prompt}", "--out={out}"],
        maxClipSeconds: 5,
        model: "Mock/NoRef",
        traits: { videoModel: true, referenceImages: false, audio: false },
      },
    ],
  });

  try {
    const host = createVideoStoryboardHost({
      commandRoutes: async () => ({ routes: routesConfig.routes.map((route) => createCommandRoute(route)) }),
    });
    const routes = await host.listRoutes({ workspace: ws });
    const ltx = routes.find((route) => route.routeId === "local:command:mock-ltx");
    const noRef = routes.find((route) => route.routeId === "local:command:no-ref-video");
    assert.equal(ltx?.available, true);
    assert.equal(ltx?.generative, true);
    assert.equal(ltx?.supportsLastFrameConditioning, true);
    assert.equal(noRef?.available, false);
    assert.equal(noRef?.supportsLastFrameConditioning, false);
    assert.match(noRef?.reason ?? "", /first-frame reference image/i);

    const planned = await host.plan({
      workspace: ws,
      story: "Scene alpha begins. Scene beta follows. Scene gamma closes.",
      routeId: "local:command:mock-ltx",
      targetDurationSeconds: 3,
      width: 96,
      height: 64,
      fps: 24,
    });
    assert.equal(planned.ok, true);
    if (!planned.ok) return;

    // Refuses attempting generation on the route without referenceImages.
    const refused = await host.startGeneration({
      workspace: ws,
      storyboardId: planned.storyboard.id,
      routeId: "local:command:no-ref-video",
    });
    assert.equal(refused.ok, false);
    assert.equal(!refused.ok && refused.code, "route-unavailable");

    const started = await host.startGeneration({ workspace: ws, storyboardId: planned.storyboard.id });
    assert.equal(started.ok, true);
    const done = await waitForSettled(host, ws, planned.storyboard.id);
    assert.equal(done.status, "ready", JSON.stringify(done));

    const calls = (await readFile(logFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { prompt: string; imageSha: string | null });
    assert.equal(calls.length, 3);
    assert.equal(calls[0]!.imageSha, null, "shot 1 starts with no conditioning image");
    assert.equal(calls[1]!.imageSha, done.shots[0]!.lastFrameSha256, "shot 2 receives shot 1 exact last-frame PNG");
    assert.equal(calls[2]!.imageSha, done.shots[1]!.lastFrameSha256, "shot 3 receives shot 2 exact last-frame PNG");
    assert.equal(await sha256OfFile(join(workspace, done.shots[0]!.lastFramePath!)), calls[1]!.imageSha);
    assert.notEqual(calls[1]!.imageSha, calls[2]!.imageSha, "each shot produces a distinct extracted last frame");

    host.disposeAll();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("enforces 120 s cap, cleans up partial files on cancel, and enforces confinement + remote workspace ownership", async () => {
  const { root, workspace, ws } = await makeTempWorkspace();
  const tools = await locateMovieTools();
  const slowScript = join(root, "slow-video-gen.mjs");
  // Shot 1 finishes immediately; Shot 2 sleeps so we can cancel cleanly mid-generation.
  await writeFile(
    slowScript,
    `#!${process.execPath}
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
const arg = (prefix) => process.argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
const out = arg("--out=");
const hasRef = process.argv.some((a) => a.startsWith("--image="));
if (hasRef) {
  writeFileSync(out, "partial-bytes-should-be-deleted");
  setTimeout(() => process.exit(0), 30000);
} else {
  execFileSync(${JSON.stringify(tools.ffmpeg)}, [
    "-hide_banner", "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", "color=c=0xcc3322:s=96x64:r=24:d=1",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", out
  ]);
}
`,
  );
  await chmod(slowScript, 0o755);

  const routesConfig = commandRoutesFileSchema.parse({
    schema: 1,
    routes: [
      {
        id: "slow-route",
        label: "Slow Test Route",
        kind: "local",
        executable: slowScript,
        args: ["--prompt={prompt}", "--out={out}", { when: "reference", args: ["--image={reference}"] }],
        maxClipSeconds: 30,
        traits: { videoModel: true, referenceImages: true, audio: false },
      },
    ],
  });

  try {
    const host = createVideoStoryboardHost({
      commandRoutes: async () => ({ routes: routesConfig.routes.map((route) => createCommandRoute(route)) }),
    });
    const planned = await host.plan({
      workspace: ws,
      story: "First shot starts. Second shot takes long. Third shot never runs.",
      routeId: "local:command:slow-route",
      targetDurationSeconds: 3,
      width: 96,
      height: 64,
      fps: 24,
    });
    assert.equal(planned.ok, true);
    if (!planned.ok) return;
    const sbId = planned.storyboard.id;

    // 1. Duration cap >120 s refused on updateShots.
    const overCap = await host.updateShots({
      workspace: ws,
      storyboardId: sbId,
      shots: [
        { id: "shot-1", title: "S1", prompt: "A", durationSeconds: 30, cameraNote: "", continuityNote: "" },
        { id: "shot-2", title: "S2", prompt: "B", durationSeconds: 30, cameraNote: "", continuityNote: "" },
        { id: "shot-3", title: "S3", prompt: "C", durationSeconds: 30, cameraNote: "", continuityNote: "" },
        { id: "shot-4", title: "S4", prompt: "D", durationSeconds: 30, cameraNote: "", continuityNote: "" },
        { id: "shot-5", title: "S5", prompt: "E", durationSeconds: 5, cameraNote: "", continuityNote: "" },
      ],
    });
    assert.equal(overCap.ok, false);
    assert.equal(!overCap.ok && overCap.code, "duration-cap-exceeded");

    // 2. Start generation, wait until shot 2 is generating, then cancel -> kills child & removes partials!
    const started = await host.startGeneration({ workspace: ws, storyboardId: sbId });
    assert.equal(started.ok, true);
    for (let i = 0; i < 100; i += 1) {
      const current = await host.get({ workspace: ws, storyboardId: sbId });
      if (current?.activeShotId === "shot-2") break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    const canceled = await host.cancel({ workspace: ws, storyboardId: sbId });
    assert.equal(canceled.ok, true);
    if (!canceled.ok) return;
    assert.equal(canceled.storyboard.status, "canceled");
    assert.equal(canceled.storyboard.shots[0]!.status, "ready", "already completed shot 1 stays ready");
    assert.equal(canceled.storyboard.shots[1]!.status, "canceled", "interrupted shot 2 rolled back cleanly");
    assert.equal(canceled.storyboard.shots[1]!.clipPath, undefined, "no corrupt partial clip recorded");
    assert.deepEqual(await listPartialFiles(join(workspace, ".orvlet", "storyboards")), [], "all .partial files cleaned up");

    // 3. Confinement: symlink outside workspace refused for initialFramePath.
    await writeFile(join(root, "outside.png"), Uint8Array.from([137, 80, 78, 71]));
    await symlink(join(root, "outside.png"), join(workspace, "escape.png"));
    await assert.rejects(
      host.startGeneration({ workspace: ws, storyboardId: sbId, initialFramePath: "escape.png" }),
      /outside the project/,
    );
    await assert.rejects(
      host.startGeneration({ workspace: ws, storyboardId: sbId, initialFramePath: "../outside.png" }),
      /inside the project/,
    );

    // 4. Remote workspace identity refused by local Host, admitted by remote Host.
    const remoteWs = { workspacePath: workspace, workspaceIdentity: `remote:ssh:box:22:me:${workspace}` };
    await assert.rejects(host.list({ workspace: remoteWs }), /remote host/);
    const remoteHost = createVideoStoryboardHost({ ownsRemoteWorkspaces: true });
    assert.deepEqual(await remoteHost.list({ workspace: remoteWs }), []);

    await host.disposeAllAndWait();
    await remoteHost.disposeAllAndWait();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
