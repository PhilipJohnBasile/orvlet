// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/music-video-command.row1571.test.ts
// `orvlet music-video` (specs/music-video-assembly.md) through the built CLI in an isolated home:
// analyze, plan, render, inspect, per-shot regeneration, reopen, unreliable timing, consent and the
// lip-sync refusal. Needs `node scripts/build-desktop-agent-cli.mjs` and ffmpeg on PATH.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { CLI_BUNDLE, createIsolatedHome, runCli } from "./headless-harness.ts";
import { LRC, clickTrack, solidPng, whiteNoise } from "./music-video-fixtures.ts";

const HAVE_FFMPEG = spawnSync("ffmpeg", ["-version"]).status === 0;
const BUNDLE_NEEDED = `The CLI bundle is missing: run node scripts/build-desktop-agent-cli.mjs first (${CLI_BUNDLE}).`;

async function sandbox(body: (api: {
  dir: string;
  run: (args: string[]) => Promise<{ code: number | null; stdout: string; stderr: string }>;
  json: (args: string[]) => Promise<any>;
}) => Promise<void>): Promise<void> {
  assert.ok(existsSync(CLI_BUNDLE), BUNDLE_NEEDED);
  const isolated = await createIsolatedHome();
  try {
    const dir = join(isolated.home, "mv");
    await mkdir(dir, { recursive: true });
    const run = (args: string[]) => runCli(["music-video", ...args], { env: isolated.env, cwd: isolated.workspace, timeoutMs: 240_000 });
    const json = async (args: string[]) => {
      const result = await run([...args, "--json"]);
      assert.equal(result.code, 0, `${args[0]} failed: ${result.stderr}`);
      return JSON.parse(result.stdout.trim().split("\n").at(-1) as string);
    };
    await body({ dir, run, json });
  } finally {
    await isolated.cleanup();
  }
}

test("analyze reports tempo, beats and lyric timing for a click track", async () => {
  await sandbox(async ({ dir, json }) => {
    await writeFile(join(dir, "track.wav"), clickTrack({ bpm: 120, durationSec: 20 }));
    await writeFile(join(dir, "song.lrc"), LRC);
    const report = await json(["analyze", join(dir, "track.wav"), "--lyrics", join(dir, "song.lrc")]);
    assert.ok(Math.abs(report.analysis.tempoBpm - 120) < 2);
    assert.equal(report.analysis.reliable, true);
    assert.equal(report.lyrics.timing, "timed");
    assert.equal(report.lyrics.lines.length, 4);
    assert.ok(report.analysis.beats.length >= 38);
  });
});

test("plan, render, inspect, regenerate one shot and reopen", { skip: !HAVE_FFMPEG && "ffmpeg is not installed" }, async () => {
  await sandbox(async ({ dir, run, json }) => {
    const audio = join(dir, "track.wav");
    await writeFile(audio, clickTrack({ bpm: 120, durationSec: 20 }));
    await writeFile(join(dir, "song.lrc"), LRC);
    await writeFile(join(dir, "a.png"), solidPng(320, 180, [240, 60, 60]));
    await writeFile(join(dir, "b.png"), solidPng(320, 180, [60, 240, 60]));
    await writeFile(join(dir, "ref.png"), solidPng(64, 64, [10, 10, 10]));
    const project = join(dir, "clip.mvproj.json");
    const video = join(dir, "clip.mkv");

    // Consent is mandatory for references.
    const refused = await run(["plan", audio, "--out", project, "--lyrics", join(dir, "song.lrc"), "--reference", `s01=${join(dir, "ref.png")}`]);
    assert.equal(refused.code, 2);
    assert.match(refused.stderr, /consent/i);
    assert.equal(existsSync(project), false);

    // Blank or whitespace-only consent fields are refused at the command boundary (verifier v8 defect).
    const blank = await run(["plan", audio, "--out", project, "--lyrics", join(dir, "song.lrc"), "--reference", `s01=${join(dir, "ref.png")}`, "--consent-subject", "", "--consent-by", "  "]);
    assert.equal(blank.code, 2);
    assert.match(blank.stderr, /consent/i);
    assert.equal(existsSync(project), false);

    const planned = await json([
      "plan", audio, "--out", project, "--lyrics", join(dir, "song.lrc"),
      "--visual", `s02=${join(dir, "a.png")}`, "--prompt", "s01=sunrise over a city",
      "--reference", `s01=${join(dir, "ref.png")}`, "--consent-subject", "Test Subject", "--consent-by", "Test Owner",
    ]);
    assert.ok(planned.shots >= 3);
    const written = JSON.parse(await readFile(project, "utf8"));
    assert.equal(written.lipSync, "unsupported");
    assert.equal(written.audioConditioning, "none");
    assert.equal(written.shots[0].reference.consent.granted, true);
    assert.equal(written.shots[0].reference.use, "local-only");
    assert.equal(written.shots[1].visual.kind, "image");
    assert.equal(written.shots[0].visual.kind, "placeholder");
    for (const shot of written.shots.slice(1)) assert.match(shot.boundary, /lyric|beat/);

    const rendered = await json(["render", project, "--out", video]);
    assert.equal(rendered.audioUnchanged, true);
    assert.equal(rendered.sourceAudioSha256, rendered.exportAudioSha256);
    assert.equal(rendered.frames, 500);

    const inspected = await json(["inspect", project]);
    assert.equal(inspected.ok, true);
    assert.equal(inspected.video.audioUnchanged, true);
    assert.equal(inspected.video.beatFlashes.matched, inspected.video.beatFlashes.expected);
    assert.ok(inspected.video.beatFlashes.expected >= 38);
    assert.equal(inspected.video.beatFlashes.unexpectedObserved.length, 0);
    assert.ok(inspected.video.beatFlashes.maxOffsetFrames <= 1);
    assert.equal(inspected.video.lyricMarkers.matched, inspected.video.lyricMarkers.expected);
    assert.equal(inspected.video.cuts.unexpectedObserved.length, 0);
    assert.ok(inspected.filesOk);

    // Regenerate one shot: others, cut times and audio unchanged; export becomes stale.
    const before = JSON.parse(await readFile(project, "utf8"));
    const regenerated = await json(["regenerate", project, "--shot", "s02", "--visual", join(dir, "b.png"), "--reason", "try green"]);
    assert.equal(regenerated.revision, 2);
    assert.equal(regenerated.otherShotsUnchanged, true);
    const after = JSON.parse(await readFile(project, "utf8"));
    assert.equal(after.shots[1].history.length, 1);
    assert.equal(after.shots[1].history[0].visual.sha256, before.shots[1].visual.sha256);
    assert.notEqual(after.shots[1].visual.sha256, before.shots[1].visual.sha256);
    assert.deepEqual(after.shots[0], before.shots[0]);
    assert.deepEqual(after.shots.map((s: any) => [s.startSec, s.endSec]), before.shots.map((s: any) => [s.startSec, s.endSec]));
    assert.equal(after.audio.sha256, before.audio.sha256);
    assert.equal(after.export.stale, true);
    const stale = await run(["inspect", project]);
    assert.equal(stale.code, 1);
    assert.match(stale.stdout, /stale/);

    // Re-render and reopen in a fresh process: everything verifies again.
    await json(["render", project, "--out", video]);
    const reopened = await json(["inspect", project]);
    assert.equal(reopened.ok, true);
    assert.equal(reopened.video.audioUnchanged, true);

    // Tampering with a referenced file is reported.
    await writeFile(join(dir, "b.png"), solidPng(320, 180, [1, 2, 3]));
    const tampered = await run(["inspect", project]);
    assert.equal(tampered.code, 1);
    assert.match(tampered.stdout, /changed/);
  });
});

test("unreliable beat timing is reported and cuts stay on a time grid", async () => {
  await sandbox(async ({ dir, json }) => {
    await writeFile(join(dir, "noise.wav"), whiteNoise(30));
    const project = join(dir, "noise.mvproj.json");
    const planned = await json(["plan", join(dir, "noise.wav"), "--out", project]);
    assert.equal(planned.analysis.reliable, false);
    assert.ok(planned.analysis.warnings.some((w: string) => /unreliable|no usable pulse|Fewer/.test(w)));
    assert.ok(planned.plan.every((s: any) => s.alignment === "unaligned"));
    assert.ok(planned.plan.slice(1).every((s: any) => s.boundary === "time"));
  });
});

test("untimed lyrics are flagged as estimated", async () => {
  await sandbox(async ({ dir, json }) => {
    await writeFile(join(dir, "track.wav"), clickTrack({ bpm: 100, durationSec: 12 }));
    await writeFile(join(dir, "plain.txt"), "first line\nsecond line\nthird line\n");
    const planned = await json(["plan", join(dir, "track.wav"), "--out", join(dir, "p.mvproj.json"), "--lyrics", join(dir, "plain.txt")]);
    assert.equal(planned.lyricsTiming, "estimated");
    assert.ok(planned.analysis.warnings.some((w: string) => /no timing/.test(w)));
  });
});

test("lip sync and audio conditioning requests are refused", async () => {
  await sandbox(async ({ dir, run }) => {
    await writeFile(join(dir, "track.wav"), clickTrack({ bpm: 100, durationSec: 10 }));
    for (const flag of ["--lip-sync", "--audio-conditioning"]) {
      const result = await run(["plan", join(dir, "track.wav"), "--out", join(dir, "x.mvproj.json"), flag]);
      assert.equal(result.code, 2);
      assert.match(result.stderr, /not supported/);
    }
    assert.equal(existsSync(join(dir, "x.mvproj.json")), false);
  });
});

test("PCM audio cannot be stream-copied into mp4", { skip: !HAVE_FFMPEG && "ffmpeg is not installed" }, async () => {
  await sandbox(async ({ dir, run, json }) => {
    await writeFile(join(dir, "track.wav"), clickTrack({ bpm: 120, durationSec: 8 }));
    const project = join(dir, "p.mvproj.json");
    await json(["plan", join(dir, "track.wav"), "--out", project]);
    const result = await run(["render", project, "--out", join(dir, "out.mp4")]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /PCM audio/);
  });
});

test("an MP3 source exports to .mkv, .mp4 and .mov with the audio verified (verifier defect D1)", { skip: !HAVE_FFMPEG && "ffmpeg is not installed" }, async () => {
  await sandbox(async ({ dir, run, json }) => {
    const wav = join(dir, "track.wav");
    await writeFile(wav, clickTrack({ bpm: 120, durationSec: 8 }));
    const mp3 = join(dir, "track.mp3");
    const encoded = spawnSync("ffmpeg", ["-v", "error", "-y", "-i", wav, "-c:a", "libmp3lame", "-b:a", "128k", mp3]);
    assert.equal(encoded.status, 0, String(encoded.stderr));
    const project = join(dir, "mp3.mvproj.json");
    await json(["plan", mp3, "--out", project]);
    for (const extension of ["mkv", "mp4", "mov"]) {
      const out = join(dir, `mp3.${extension}`);
      const rendered = await json(["render", project, "--out", out, "--size", "320x180"]);
      assert.equal(rendered.audioUnchanged, true, extension);
      assert.equal(rendered.audioCompare, "compressed-packets", extension);
      const inspected = await json(["inspect", project, "--video", out]);
      assert.equal(inspected.video.audioUnchanged, true, extension);
    }
    // A tampered source is still caught for a compressed source.
    const bytes = await readFile(mp3);
    bytes[bytes.length - 40] ^= 0xff;
    await writeFile(mp3, bytes);
    const tampered = await run(["inspect", project, "--video", join(dir, "mp3.mkv")]);
    assert.notEqual(tampered.code, 0);
  });
});
