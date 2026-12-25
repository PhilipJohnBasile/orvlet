// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/video-generative.row1518.test.ts
// Generative video providers of `orvlet video` (specs/video-creation.md, "Generative providers"):
// a local video-model command route (a real child process standing in for LTX-Video) renders each
// shot from its prompt and first consented reference, the draft keeps exact shot frames and cue
// onsets, clips are reused when a shot did not change, consent and missing prompts fail visibly, and
// cancellation stops the tool's process group. Needs ffmpeg.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { commandVideoProvider } from "@orvlet/shared/video-providers";
import { runVideoCommand } from "../src/video-command.ts";

function sink() {
  let value = "";
  return { stream: new Writable({ write(chunk, _e, callback) { value += chunk.toString(); callback(); } }), text: () => value };
}

async function video(cwd: string, argv: string[], options: { signal?: AbortSignal } = {}) {
  const out = sink();
  const err = sink();
  const code = await runVideoCommand({ argv, stdout: out.stream, stderr: err.stream, env: process.env, cwd, ...(options.signal ? { signal: options.signal } : {}) });
  return { code, out: out.text(), err: err.text() };
}

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-video-gen-"));
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=orange:s=64x64", "-frames:v", "1", join(dir, "face.png")]);
  // The stand-in model: a moving test pattern whose hue depends on the prompt; logs its arguments.
  const tool = join(dir, "fake-ltx.mjs");
  await writeFile(tool, `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { spawnSync, spawn } from "node:child_process";
const arg = (n) => process.argv.find((a) => a.startsWith("--" + n + "="))?.slice(n.length + 3);
appendFileSync(${JSON.stringify(join(dir, "calls.log"))}, JSON.stringify(process.argv.slice(2)) + "\\n");
if (arg("prompt").includes("slow")) { spawn("sleep", ["60"], { stdio: "ignore" }); await new Promise((r) => setTimeout(r, 60000)); }
const hue = [...arg("prompt")].reduce((s, c) => s + c.charCodeAt(0), 0) % 360;
const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=" + arg("width") + "x" + arg("height") + ":rate=" + arg("fps") + ":duration=" + arg("duration"),
  "-vf", "hue=h=" + hue, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-f", "mp4", arg("out")]);
process.exit(r.status ?? 1);
`);
  await chmod(tool, 0o755);
  const routes = join(dir, "routes.json");
  await writeFile(routes, JSON.stringify({
    schema: 1,
    routes: [{
      id: "ltx-video-local", label: "LTX-Video 0.9.1", kind: "local", executable: tool,
      args: ["--prompt={prompt}", "--seed={seed}", "--duration={duration}", "--width={width}", "--height={height}", "--fps={fps}", "--out={out}", { when: "reference", args: ["--image={reference}"] }],
      maxClipSeconds: 4, model: "Lightricks/LTX-Video-0.9.1", traits: { videoModel: true, referenceImages: true, audio: false },
    }],
  }));
  return { dir, routes };
}

test("the LTX-Video provider is described from the route, never assumed", () => {
  const provider = commandVideoProvider({ id: "ltx-video-local", label: "LTX-Video 0.9.1", kind: "local", maxClipSeconds: 4, model: "Lightricks/LTX-Video-0.9.1", traits: { videoModel: true, referenceImages: true, audio: false }, executable: true });
  assert.equal(provider?.capabilities.generative, true);
  assert.equal(provider?.capabilities.maxShotSeconds, 4);
  assert.match(provider?.label ?? "", /LTX-Video, generative/);
  assert.equal(provider?.executor?.routeId, "ltx-video-local");
  assert.equal(commandVideoProvider({ id: "x", label: "X", kind: "external", maxClipSeconds: 4, traits: { videoModel: true, referenceImages: false, audio: false }, executable: true }), undefined);
  assert.equal(commandVideoProvider({ id: "x", label: "X", kind: "local", maxClipSeconds: 4, traits: { videoModel: false, referenceImages: false, audio: false }, executable: true }), undefined);
  assert.equal(commandVideoProvider({ id: "x", label: "X", kind: "local", maxClipSeconds: 4, traits: { videoModel: true, referenceImages: false, audio: false }, executable: false })?.status, "unavailable");
});

test("a generative render keeps exact shots and cues, reuses unchanged clips and verifies against them", async () => {
  const { dir, routes } = await setup();
  const p = join(dir, "film");
  const ok = async (...argv: string[]) => {
    const r = await video(dir, argv);
    assert.equal(r.code, 0, `${argv.join(" ")}: ${r.err}${r.out}`);
    return r;
  };
  await ok("init", p, "--title", "Boats", "--fps", "24", "--size", "320x192", "--provider", "ltx-video-local");
  const providers = JSON.parse((await ok("providers", "--routes", routes, "--json")).out) as { id: string; status: string }[];
  assert.ok(providers.some((entry) => entry.id === "ltx-video-local" && entry.status === "available"));
  await ok("ref", "add", p, "--file", join(dir, "face.png"), "--label", "Lead", "--license", "Generated here, CC0", "--providers", "ltx-video-local", "--kind", "likeness");
  const shown = JSON.parse((await ok("show", p, "--routes", routes, "--json")).out) as { references: { id: string }[] };
  const ref = shown.references[0]!.id;
  await ok("shot", "add", p, "--color", "#203040", "--seconds", "1", "--prompt", "a paper boat on a pond", "--ref", ref);
  await ok("shot", "add", p, "--color", "#405060", "--seconds", "0.5", "--prompt", "the boat drifts under a bridge");
  const afterShots = JSON.parse((await ok("show", p, "--routes", routes, "--json")).out) as { shots: { id: string }[] };
  await ok("cue", "add", p, "--shot", afterShots.shots[1]!.id, "--at", "0.125", "--seconds", "0.25", "--hz", "660", "--label", "bell");
  const noPrompt = await video(dir, ["shot", "add", p, "--color", "#000000", "--seconds", "0.5"]);
  assert.equal(noPrompt.code, 0);
  const missing = await video(dir, ["render", p, "--routes", routes, "--json"]);
  assert.equal(missing.code, 2);
  assert.match(missing.out, /shot-prompt-missing/);
  const last = JSON.parse((await ok("show", p, "--routes", routes, "--json")).out) as { shots: { id: string }[] };
  await ok("shot", "remove", p, last.shots[2]!.id);

  const first = JSON.parse((await ok("render", p, "--routes", routes, "--json")).out) as { clips: { cached: boolean }[]; frames: number };
  assert.equal(first.frames, 36);
  assert.deepEqual(first.clips.map((clip) => clip.cached), [false, false]);
  const calls = (await readFile(join(dir, "calls.log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string[]);
  assert.ok(calls[0]!.some((a) => a.startsWith("--image=")), "the consented reference is the first shot's first frame");
  assert.ok(!calls[1]!.some((a) => a.startsWith("--image=")), "a shot without a reference sends none");
  const verified = JSON.parse((await video(dir, ["verify", p, "--json"])).out) as { ok: boolean; checks: { name: string; ok: boolean; detail: string }[] };
  assert.equal(verified.ok, true, JSON.stringify(verified.checks.filter((c) => !c.ok)));
  assert.ok(verified.checks.some((c) => c.name.endsWith("-cut") && c.ok));
  assert.ok(verified.checks.some((c) => c.name.startsWith("cue-") && c.ok));

  // Editing one shot regenerates only that shot.
  await ok("shot", "set", p, afterShots.shots[1]!.id, "--prompt", "the boat drifts under a stone bridge");
  const second = JSON.parse((await ok("render", p, "--routes", routes, "--json")).out) as { clips: { cached: boolean }[] };
  assert.deepEqual(second.clips.map((clip) => clip.cached), [true, false]);
  await ok("export", p, "--out", join(dir, "boats.mp4"));

  // Revoked consent: refused before the tool runs, nothing new is made.
  const before = (await readFile(join(dir, "calls.log"), "utf8")).trim().split("\n").length;
  await ok("ref", "revoke", p, ref);
  const revoked = await video(dir, ["render", p, "--routes", routes, "--json"]);
  assert.equal(revoked.code, 2);
  assert.match(revoked.out, /consent-revoked/);
  assert.equal((await readFile(join(dir, "calls.log"), "utf8")).trim().split("\n").length, before);
  // Without the route file the provider is unknown: the project stays editable, nothing substitutes.
  const unknown = await video(dir, ["render", p, "--routes", join(dir, "absent.json"), "--json"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.out, /unknown-provider/);
});

test("cancel stops the video tool's process group and keeps no draft", async () => {
  const { dir, routes } = await setup();
  const p = join(dir, "slow");
  await video(dir, ["init", p, "--title", "Slow", "--fps", "24", "--size", "160x96", "--provider", "ltx-video-local"]);
  await video(dir, ["shot", "add", p, "--color", "#101010", "--seconds", "1", "--prompt", "a slow sunrise"]);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 1_500);
  const r = await video(dir, ["render", p, "--routes", routes, "--json"], { signal: controller.signal });
  assert.equal(r.code, 2);
  assert.match(r.out, /cancelled/);
  await new Promise((resolve) => setTimeout(resolve, 6_000));
  const leftovers = (() => {
    try {
      return execFileSync("pgrep", ["-f", "fake-ltx.mjs"], { encoding: "utf8" }).trim();
    } catch {
      return "";
    }
  })();
  assert.equal(leftovers, "");
  const renders = await readdir(join(p, "renders")).catch(() => [] as string[]);
  assert.ok(!renders.some((name) => name.endsWith(".mp4")), renders.join(","));
  const clips = await readdir(join(p, "renders", "clips")).catch(() => [] as string[]);
  assert.deepEqual(clips, []);
});
