// Run with: pnpm exec tsx --test packages/services/test/mediaCreationHost.row1565.test.ts
// specs/media-creation-jobs.md, "Local Host service" and "Desktop routes": routes with availability,
// workspace confinement, remote-identity refusal, restart recovery, Host shutdown, the GenerateMedia
// route choice and a real child-process video command route.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMediaCreationHost } from "../src/media-creation/mediaCreationHost.js";
import { commandRoutesFileSchema, createCommandRoute } from "../src/movie-projects/movieCommandRoutes.js";
import type { OrvletEngineMediaService } from "../src/model-provider/orvletEngineMedia.js";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9]);
const WAV = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4]);

type EngineMedia = Pick<OrvletEngineMediaService, "generateImage" | "synthesize" | "listVoices">;

function fakeEngine(calls: unknown[], options: { hang?: boolean } = {}): EngineMedia {
  return {
    async generateImage(request) {
      calls.push({ kind: "image", request: { ...request, signal: undefined } });
      if (options.hang) {
        await new Promise<void>((_resolve, reject) => request.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      }
      return { model: "orvlet/test-sd", images: [{ seed: 7, png: PNG }], width: 64, height: 64, steps: 2, seconds: 0.1 } as never;
    },
    async synthesize(request) {
      calls.push({ kind: "speech", text: request.text, voice: request.voice });
      return WAV;
    },
    async listVoices() {
      return [{ id: "com.apple.voice.compact.en-US.Samantha", name: "Samantha", language: "en-US", quality: 1 }];
    },
  };
}

async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "media-host-")));
  const workspace = join(root, "project");
  await mkdir(workspace, { recursive: true });
  return { root, workspace, jobs: join(root, "jobs") };
}

test("routes report availability; engine image and speech jobs retain artifacts in the project only", async () => {
  const { root, workspace, jobs } = await setup();
  const calls: unknown[] = [];
  let model: string | null = null;
  const host = createMediaCreationHost({
    rootDir: () => jobs,
    engine: { media: fakeEngine(calls), chosenImageModel: async () => model, chosenVoice: async () => undefined },
  });
  const ws = { workspace: { workspacePath: workspace } };
  let routes = await host.listRoutes(ws);
  const image = routes.find((route) => route.routeId === "local:orvlet-engine-image");
  assert.equal(image?.available, false);
  assert.match(image?.reason ?? "", /No image model is chosen/);
  const refused = await host.submit({ ...ws, routeId: "local:orvlet-engine-image", modality: "image", prompt: "a fox" });
  assert.equal(refused.ok, false);
  model = "orvlet/test-sd";
  routes = await host.listRoutes(ws);
  assert.equal(routes.find((route) => route.routeId === "local:orvlet-engine-image")?.model, "orvlet/test-sd");
  const submitted = await host.submit({ ...ws, routeId: "local:orvlet-engine-image", modality: "image", prompt: "a fox", settings: { seed: 7, size: "64x64" } });
  assert.ok(submitted.ok);
  let job = submitted.job;
  for (let i = 0; i < 50 && job.state !== "succeeded"; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    job = (await host.get({ ...ws, jobId: job.jobId }))!;
  }
  assert.equal(job.state, "succeeded");
  assert.equal(job.model, "orvlet/test-sd");
  const artifact = job.artifacts[0]!;
  assert.match(artifact.path, /^\.orvlet\/media\/[0-9a-f-]{36}\/01-image-1-seed-7\.png$/u);
  assert.deepEqual(new Uint8Array(await readFile(join(workspace, artifact.path))), PNG);
  const provenance = JSON.parse(await readFile(join(workspace, artifact.provenancePath), "utf8"));
  assert.equal(provenance.model, "orvlet/test-sd");
  assert.equal(provenance.sha256, artifact.sha256);
  // No partial file is left behind.
  assert.deepEqual((await readdir(join(workspace, ".orvlet/media", job.jobId))).filter((name) => name.endsWith(".partial")), []);

  const speech = await host.submit({ ...ws, routeId: "local:orvlet-engine-speech", modality: "audio", prompt: "Hello there." });
  assert.ok(speech.ok);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const spoken = await host.get({ ...ws, jobId: speech.job.jobId });
  assert.equal(spoken?.state, "succeeded");
  assert.ok(calls.some((call) => (call as { kind: string; voice?: string }).kind === "speech" && (call as { voice: string }).voice === "com.apple.voice.compact.en-US.Samantha"));
  const music = await host.submit({ ...ws, routeId: "local:orvlet-engine-speech", modality: "music", prompt: "a song" });
  assert.equal(music.ok, false);
  assert.equal(!music.ok && music.code, "unsupported-modality");

  // Another workspace never sees or cancels these jobs; a remote identity is refused here.
  const other = { workspace: { workspacePath: workspace, workspaceIdentity: "local-copy-b" } };
  assert.equal((await host.list(other)).length, 0);
  assert.equal(await host.get({ ...other, jobId: job.jobId }), null);
  assert.equal(await host.cancel({ ...other, jobId: job.jobId }), null);
  await assert.rejects(host.list({ workspace: { workspacePath: workspace, workspaceIdentity: "remote:docker:box:/home/me/project" } }), /remote host/);
  await rm(root, { recursive: true, force: true });
});

test("input assets stay inside the project and malformed requests are refused", async () => {
  const { root, workspace, jobs } = await setup();
  const host = createMediaCreationHost({
    rootDir: () => jobs,
    engine: { media: fakeEngine([]), chosenImageModel: async () => "orvlet/test-sd", chosenVoice: async () => undefined },
  });
  await writeFile(join(root, "secret.png"), PNG);
  await symlink(join(root, "secret.png"), join(workspace, "link.png"));
  const ws = { workspace: { workspacePath: workspace } };
  await assert.rejects(host.submit({ ...ws, routeId: "local:orvlet-engine-image", modality: "image", prompt: "x", inputAssetPaths: ["link.png"], settings: { controlType: "canny" } }), /outside the project/);
  await assert.rejects(host.submit({ ...ws, routeId: "local:orvlet-engine-image", modality: "image", prompt: "x", inputAssetPaths: ["../secret.png"] }), /inside the project/);
  await assert.rejects(host.submit({ ...ws, routeId: "local:orvlet-engine-image", modality: "image", prompt: "x", extra: 1 } as never));
  await assert.rejects(host.get({ ...ws, jobId: "not-a-uuid" }));
  await rm(root, { recursive: true, force: true });
});

test("a job running when the Host stops is interrupted after restart, and shutdown records it the same way", async () => {
  const { root, workspace, jobs } = await setup();
  const ws = { workspace: { workspacePath: workspace } };
  const engine = { media: fakeEngine([], { hang: true }), chosenImageModel: async () => "orvlet/test-sd", chosenVoice: async () => undefined };
  // A Host that dies with a running job (no shutdown at all: the process was killed).
  const first = createMediaCreationHost({ rootDir: () => jobs, engine });
  const killed = await first.submit({ ...ws, routeId: "local:orvlet-engine-image", modality: "image", prompt: "slow" });
  assert.ok(killed.ok);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = createMediaCreationHost({ rootDir: () => jobs, engine: { ...engine, media: fakeEngine([]) } });
  const recovered = await second.get({ ...ws, jobId: killed.job.jobId });
  assert.equal(recovered?.state, "interrupted");
  assert.equal(recovered?.artifacts.length, 0);
  assert.deepEqual(recovered?.history.map((entry) => entry.state), ["queued", "running", "interrupted"]);
  // An orderly shutdown of a Host with a running job.
  const third = createMediaCreationHost({ rootDir: () => jobs, engine });
  const running = await third.submit({ ...ws, routeId: "local:orvlet-engine-image", modality: "image", prompt: "slow again" });
  assert.ok(running.ok);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await third.disposeAllAndWait();
  const stored = JSON.parse(await readFile(join(jobs, `${running.job.jobId}.json`), "utf8"));
  assert.equal(stored.state, "interrupted");
  assert.match(stored.message, /app closed/);
  // The first Host's run is still pending in this process; stop it so the test ends.
  await first.disposeAllAndWait();
  await rm(root, { recursive: true, force: true });
});

test("GenerateMedia picks the single local route, refuses ambiguity, and runs a real video command route", async () => {
  const { root, workspace, jobs } = await setup();
  const tool = join(root, "fake-video-tool.mjs");
  // A real child process standing in for a video model: writes bytes that name its arguments.
  await writeFile(tool, `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nconst out = process.argv.find((a) => a.startsWith("--out=")).slice(6);\nconst image = process.argv.find((a) => a.startsWith("--image="));\nwriteFileSync(out, JSON.stringify({ args: process.argv.slice(2).filter((a) => !a.startsWith("--out=")), image: Boolean(image) }));\n`);
  await chmod(tool, 0o755);
  const file = commandRoutesFileSchema.parse({
    schema: 1,
    routes: [{
      id: "fake-video", label: "Fake video model", kind: "local", executable: tool,
      args: ["--prompt={prompt}", "--seed={seed}", "--duration={duration}", "--width={width}", "--height={height}", "--fps={fps}", "--out={out}", { when: "reference", args: ["--image={reference}"] }],
      maxClipSeconds: 4, model: "Fake/Video-1", traits: { videoModel: true, referenceImages: true, audio: false },
    }, {
      id: "external-tool", label: "External", kind: "external", executable: tool, maxClipSeconds: 4, traits: { videoModel: true, referenceImages: false, audio: false },
    }],
  });
  const host = createMediaCreationHost({
    rootDir: () => jobs,
    engine: { media: fakeEngine([]), chosenImageModel: async () => "orvlet/test-sd", chosenVoice: async () => undefined },
    commandRoutes: async () => ({ routes: file.routes.map((route) => createCommandRoute(route)) }),
  });
  const routes = await host.listRoutes({ workspace: { workspacePath: workspace } });
  assert.ok(routes.some((route) => route.routeId === "local:command:fake-video" && route.available && route.modalities.video?.maxDurationSeconds === 4));
  assert.ok(!routes.some((route) => route.routeId.includes("external-tool")), "an external command route is not offered as a media route");
  const base = { requestId: "r1", sessionId: "s1", workspace: { workspacePath: workspace, workspaceKey: workspace } };
  const signal = new AbortController().signal;
  const music = await host.generateForAgent({ ...base, prompt: "x", modality: "image", routeId: "nope" }, signal);
  assert.equal(music.ok, false);
  const result = await host.generateForAgent(
    { ...base, requestId: "r2", prompt: "a paper boat drifting", modality: "video", durationSeconds: 2, settings: { width: 256, height: 160, seed: 3 }, inputAssets: [{ name: "first.png", base64: Buffer.from(PNG).toString("base64") }] },
    signal,
  );
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(result.ok && result.routeId, "local:command:fake-video");
  assert.equal(result.ok && result.model, "Fake/Video-1");
  const written = JSON.parse(await readFile(join(workspace, result.ok ? result.artifacts[0]!.path : ""), "utf8"));
  assert.equal(written.image, true, "the first input asset reaches the tool as the first frame");
  assert.ok(written.args.includes("--width=256") && written.args.includes("--seed=3") && written.args.includes("--duration=2.000"));
  assert.equal(result.ok && result.artifacts[0]!.mime, "video/mp4");
  await rm(root, { recursive: true, force: true });
});

test("a local run whose engine goes away (connection refused or closed) is interrupted, not failed", async () => {
  const { root, workspace, jobs } = await setup();
  const host = createMediaCreationHost({
    rootDir: () => jobs,
    engine: {
      media: { ...fakeEngine([]), generateImage: async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); } },
      chosenImageModel: async () => "orvlet/test-sd",
      chosenVoice: async () => undefined,
    },
  });
  const ws = { workspace: { workspacePath: workspace } };
  const submitted = await host.submit({ ...ws, routeId: "local:orvlet-engine-image", modality: "image", prompt: "x" });
  assert.ok(submitted.ok);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const job = await host.get({ ...ws, jobId: submitted.job.jobId });
  assert.equal(job?.state, "interrupted");
  assert.match(job?.message ?? "", /Orvlet Engine stopped during the run/);
  await rm(root, { recursive: true, force: true });
});
