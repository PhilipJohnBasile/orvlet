// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 1630 (specs/local-video-endpoint.md, "Engine port"): the engine's relayed `/v1/videos` request
// through Main (`OrvletEngineApiVideos`, the key's media scope and bound project, window order) to a
// window's runner (`runApiVideoRequest`) on a REAL Local Host media-creation service with a stub
// windowed video tool (FFmpeg solid-grey windows): create, poll, list, content (the project file),
// cancel, retry, and the refusals (no key access, project not open, unknown route, timeouts).
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/apiVideoHost.row1630.test.tsx
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ApiVideoWindowRequest, ApiVideosResult } from "@orvlet/shared";
import { parseApiVideoCreate, videoIdOfJob } from "../../shared/src/engine-api-videos.js";
import { createMediaCreationHost } from "../../services/src/media-creation/mediaCreationHost.js";
import { loadCommandRoutes } from "../../services/src/movie-projects/movieCommandRoutes.js";
import { OrvletEngineApiVideos } from "../../desktop/src/main/orvletEngineApiVideos.js";
import { chooseVideoRoute, runApiVideoRequest } from "../src/api-tools/ApiVideoHost.js";

const FFMPEG = spawnSync("ffmpeg", ["-version"]).status === 0;
const STUB = `
const { spawnSync } = require("child_process");
const fs = require("fs");
const a = process.argv.slice(2);
const get = (k) => { const e = a.find((x) => x.startsWith(k + "=")); return e ? e.slice(k.length + 1) : undefined; };
if (process.env.STUB_SLEEP && fs.existsSync(process.env.STUB_SLEEP)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
const level = Math.min(255, 30 + 70 * Number(get("--seed"))).toString(16).padStart(2, "0");
const made = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x" + level + level + level + ":s=" + get("--width") + "x" + get("--height") + ":r=" + get("--fps"), "-frames:v", get("--frames"), "-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv444p", get("--out")]);
process.exit(made.status === 0 ? 0 : 5);
`;
const KEY = "uk_0123456789abcdef";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "orvlet-api-videos-"));
  const workspacePath = join(root, "film");
  await mkdir(workspacePath, { recursive: true });
  const stub = join(root, "stub.cjs");
  await writeFile(stub, STUB);
  const sleepMark = join(root, "sleep");
  const routesFile = join(root, "routes.json");
  await writeFile(routesFile, JSON.stringify({
    schema: 1,
    routes: [{
      id: "stub-video", label: "Stub video", kind: "local", executable: process.execPath,
      args: [stub, "--seed={seed}", "--width={width}", "--height={height}", "--fps={fps}", "--frames={frames}", "--out={out}",
        { when: "condition-video", args: ["--condition-video={condition}", "--condition-frames={condition_frames}"] }],
      maxClipSeconds: 1, model: "Stub/Video", traits: { videoModel: true, referenceImages: false, audio: false, frameConditioning: true },
      window: { frames: 25, step: 8, maxOverlapFrames: 9 }, env: { STUB_SLEEP: sleepMark },
    }],
  }));
  const host = createMediaCreationHost({ rootDir: () => join(root, "media-jobs", "v1"), commandRoutes: () => loadCommandRoutes(routesFile) });
  const workspace = { workspacePath, name: "film" };
  const results: ApiVideosResult[] = [];
  let open = true;
  const sent: ApiVideoWindowRequest[] = [];
  const videos = new OrvletEngineApiVideos({
    keys: { mediaAccess: async (id) => (id === KEY ? { name: "Video app", workspace } : null) },
    windows: {
      order: () => [1, 2],
      send: (windowId, request) => {
        sent.push(request);
        // Window 1 does not have the project open; window 2 does (while `open`).
        void (async () => {
          const response = windowId === 1 || !open ? { requestId: request.requestId, outcome: "not-here" as const } : await runApiVideoRequest(host, request);
          videos.resolve(windowId, response);
        })();
        return true;
      },
    },
    reply: async (result) => void results.push(result),
    logger: { info() {}, warn() {} },
    timeoutMs: 20_000,
  });
  let next = 0;
  const call = async (method: string, path: string, body?: unknown, contentType = "application/json") => {
    const id = `av_${(next++).toString(16).padStart(24, "0")}`;
    await videos.handle({ id, op: "http", keyId: KEY, method, path, ...(body !== undefined ? { body: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)).toString("base64"), contentType } : {}) });
    const result = results.find((entry) => entry.id === id)!;
    return { ...result, body: result.json ? (JSON.parse(result.json) as Record<string, unknown>) : undefined };
  };
  return { root, workspacePath, host, videos, results, sent, call, sleepMark, close: (value: boolean) => (open = value) };
}

test("the request parser reads JSON and forms as OpenAI clients send them, and refuses what the engine port cannot do", () => {
  assert.deepEqual(parseApiVideoCreate(new TextEncoder().encode(JSON.stringify({ prompt: " pan ", seconds: "4", size: "640x360", blend_frames: 0 })), "application/json"),
    { prompt: "pan", width: 640, height: 360, seconds: 4, blendFrames: 0 });
  const boundary = "x-boundary";
  const form = [`--${boundary}`, 'Content-Disposition: form-data; name="prompt"', "", "a harbour", `--${boundary}`, 'Content-Disposition: form-data; name="model"', "", "stub-video", `--${boundary}`, 'Content-Disposition: form-data; name="seconds"', "", "2", `--${boundary}--`, ""].join("\r\n");
  assert.deepEqual(parseApiVideoCreate(new TextEncoder().encode(form), `multipart/form-data; boundary=${boundary}`), { prompt: "a harbour", model: "stub-video", seconds: 2, width: 512, height: 320 });
  for (const body of [{}, { prompt: "x", size: "511x320" }, { prompt: "x", unknown: 1 }, { prompt: "x", input_reference: "https://example.test/a.png" }, { prompt: "x", seconds: 500 }]) {
    assert.throws(() => parseApiVideoCreate(new TextEncoder().encode(JSON.stringify(body)), "application/json"), `${JSON.stringify(body)} is refused`);
  }
  assert.equal(chooseVideoRoute([], undefined).ok, false);
});

test("Engine port → Main → window → the project's media job: create, poll, list, content, retry, cancel and refusals", { skip: FFMPEG ? false : "ffmpeg is not on PATH", timeout: 180_000 }, async () => {
  const f = await fixture();
  try {
    // 57 frames at 24 fps on the windowed stub: 3 windows.
    const created = await f.call("POST", "/v1/videos", { prompt: "a slow pan", seconds: 57 / 24, size: "64x64", fps: 24, model: "stub-video" });
    assert.equal(created.status, 200, created.json);
    const id = created.body!.id as string;
    assert.match(id, /^video_[0-9a-f]{32}$/u);
    assert.equal(created.body!.object, "video");
    assert.ok(["queued", "in_progress"].includes(created.body!.status as string));
    assert.equal(f.sent[0]!.op, "create");
    assert.deepEqual(f.sent.slice(0, 2).map((request) => request.keyName), ["Video app", "Video app"], "window 1 said not-here, window 2 ran it");
    let polled = created.body!;
    for (let i = 0; i < 400 && polled.status !== "completed" && polled.status !== "failed"; i += 1) {
      await new Promise((done) => setTimeout(done, 50));
      polled = (await f.call("GET", `/v1/videos/${id}`)).body!;
    }
    assert.equal(polled.status, "completed", JSON.stringify(polled));
    assert.equal(polled.progress, 100);
    assert.equal(polled.size, "64x64");
    const orvlet = polled.orvlet as { jobId: string; windows: { items: unknown[] }; artifacts: Array<{ path: string; sha256: string }> };
    assert.equal(orvlet.windows.items.length, 3, "the plan travels in the orvlet object");
    assert.equal(videoIdOfJob(orvlet.jobId), id);
    const listed = await f.call("GET", "/v1/videos");
    assert.deepEqual((listed.body!.data as Array<{ id: string }>).map((entry) => entry.id), [id]);
    const content = await f.call("GET", `/v1/videos/${id}/content`);
    assert.equal(content.status, 200);
    assert.equal(content.file, await realpath(join(f.workspacePath, orvlet.artifacts[0]!.path)), "the engine streams the project's own file (resolved path)");
    assert.equal(content.filename, `${id}.mp4`);
    assert.ok((await readFile(content.file!)).length > 0);
    const notRetryable = await f.call("POST", `/v1/videos/${id}/retry`);
    assert.equal(notRetryable.status, 409);

    // Cancel a running job.
    await writeFile(f.sleepMark, "1");
    const slow = await f.call("POST", "/v1/videos", { prompt: "slow", seconds: 1, size: "64x64" });
    const slowId = slow.body!.id as string;
    await new Promise((done) => setTimeout(done, 500));
    const cancelled = await f.call("POST", `/v1/videos/${slowId}/cancel`);
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body!.status, "failed");
    assert.equal((cancelled.body!.error as { code: string }).code, "cancelled");
    const early = await f.call("GET", `/v1/videos/${slowId}/content`);
    assert.equal(early.status, 409, "no content for a job that did not complete");
    await rm(f.sleepMark, { force: true });

    // Refusals.
    const missing = await f.call("GET", `/v1/videos/video_${"0".repeat(32)}`);
    assert.equal(missing.status, 404);
    const unknownRoute = await f.call("GET", "/v1/videos/abc");
    assert.equal(unknownRoute.status, 404);
    const deleted = await f.call("DELETE", `/v1/videos/${id}`);
    assert.equal(deleted.status, 400);
    const badModel = await f.call("POST", "/v1/videos", { prompt: "x", model: "nope" });
    assert.equal(badModel.status, 400);
    assert.equal((badModel.body!.error as { code: string }).code, "model_not_found");
    const noKey = await (async () => {
      await f.videos.handle({ id: "av_ffffffffffffffffffffffff", op: "http", keyId: "uk_ffffffffffffffff", method: "GET", path: "/v1/videos" });
      return f.results.find((entry) => entry.id === "av_ffffffffffffffffffffffff")!;
    })();
    assert.equal(noKey.status, 403);
    f.close(false);
    const notOpen = await f.call("GET", "/v1/videos");
    assert.equal(notOpen.status, 503);
    assert.match(notOpen.json!, /Open film in Orvlet/u);
  } finally {
    await f.host.disposeAllAndWait();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a cancelled relay and an engine restart drop the answer", async () => {
  const results: ApiVideosResult[] = [];
  const videos = new OrvletEngineApiVideos({
    keys: { mediaAccess: async () => ({ name: "k", workspace: { workspacePath: "/w", name: "w" } }) },
    windows: { order: () => [1], send: () => true },
    reply: async (result) => void results.push(result),
    logger: { info() {}, warn() {} },
    timeoutMs: 200,
  });
  const pending = videos.handle({ id: "av_000000000000000000000001", op: "http", keyId: KEY, method: "GET", path: "/v1/videos" });
  await videos.handle({ id: "av_000000000000000000000001", op: "cancel" });
  await pending;
  assert.deepEqual(results, [], "nothing is answered for a cancelled relay");
  await videos.handle({ id: "av_000000000000000000000002", op: "http", keyId: KEY, method: "GET", path: "/v1/videos" });
  assert.equal(results[0]?.status, 504, "a window that never answers times out");
});
