import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, stat, writeFile, chmod, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  listFinishingHistory,
  probeMedia,
  runFinishingJob,
  verifyFinishedExport,
} from "../src/media-finishing/index.js";
import { sha256File } from "../src/media-finishing/process.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const opts = { skip: !hasFfmpeg && "ffmpeg not installed" };

function ff(args: string[]) {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args]);
  assert.equal(r.status, 0, String(r.stderr));
}

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-finish-"));
  const clip = join(dir, "clip.mp4");
  // 2 s, 64x48 @ 12 fps with a tone: a tiny licensed (generated) test pattern, one scene cut at 1 s.
  ff([
    "-f", "lavfi", "-i", "testsrc=duration=1:size=64x48:rate=12",
    "-f", "lavfi", "-i", "mandelbrot=size=64x48:rate=12", "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
    "-filter_complex", "[0:v][1:v]concat=n=2:v=1[v]", "-map", "[v]", "-map", "2:a",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clip,
  ]);
  const still = join(dir, "still.png");
  ff(["-f", "lavfi", "-i", "testsrc=size=80x60:rate=1", "-frames:v", "1", still]);
  return { dir, clip, still };
}

test("video: upscale + interpolate + color + audio, validated and reversible", opts, async () => {
  const { dir, clip } = await fixture();
  try {
    const before = await sha256File(clip);
    const out = join(dir, "out");
    const r = await runFinishingJob({
      sourcePath: clip,
      outputDir: out,
      operations: [
        { kind: "denoise", strength: "light" },
        { kind: "spatial-upscale", factor: 2 },
        { kind: "color", saturation: 1.1 },
        { kind: "frame-interpolate", fps: 24, mode: "motion" },
        { kind: "audio-finish", loudnessLufs: -16 },
      ],
    });
    assert.ok(r.ok, r.ok ? "" : r.message);
    if (!r.ok) return;
    assert.equal(await sha256File(clip), before, "source untouched");
    const m = r.manifest;
    assert.equal(m.output.probe.video?.width, 128);
    assert.equal(m.output.probe.video?.height, 96);
    assert.equal(Math.round(m.output.probe.video?.fps ?? 0), 24);
    assert.equal(m.output.probe.video?.codec, "h264");
    assert.equal(m.output.probe.audio?.codec, "aac");
    assert.equal(m.generatedDetail, true);
    assert.match(m.generatedDetailStatement ?? "", /not recovered facts/);
    assert.ok(m.validation.checks.every((c) => c.ok));
    assert.ok(m.validation.checks.some((c) => c.name === "frame-count"));
    assert.ok(m.validation.checks.some((c) => c.name === "audio-video-sync"));
    assert.ok((m.validation.sourceSceneCuts ?? 0) >= 1, "scene cut detected");
    assert.ok(m.validation.warnings.some((w) => /scene cut/.test(w)));
    assert.ok(m.validation.ssimToSource !== null && m.validation.ssimToSource > 0.5);
    assert.deepEqual(
      m.operations.map((o) => o.kind),
      ["denoise", "spatial-upscale", "color", "frame-interpolate", "audio-finish"],
    );
    // Reopen: manifest on disk, export and source intact.
    const v = await verifyFinishedExport(r.manifestPath);
    assert.equal(v.status, "intact");
    // Chain: finishing the export again links to its parent.
    const r2 = await runFinishingJob({
      sourcePath: r.outputPath,
      outputDir: out,
      operations: [{ kind: "sharpen", amount: 0.3 }],
    });
    assert.ok(r2.ok, r2.ok ? "" : r2.message);
    if (!r2.ok) return;
    assert.equal(r2.manifest.parentJobId, m.jobId);
    assert.notEqual(r2.outputPath, r.outputPath);
    const history = await listFinishingHistory(out);
    assert.equal(history.length, 2);
    // Same name again never overwrites.
    const r3 = await runFinishingJob({ sourcePath: clip, outputDir: out, operations: [{ kind: "sharpen" }] });
    assert.ok(r3.ok && r3.outputPath !== r.outputPath);
    // Tampering is detected after reopen.
    await writeFile(r.outputPath, "tampered");
    assert.equal((await verifyFinishedExport(r.manifestPath)).status, "export-changed");
    assert.deepEqual((await readdir(out)).filter((n) => n.includes("partial")), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("image: upscale labelled as generated detail; unsupported ops refused before writing", opts, async () => {
  const { dir, still } = await fixture();
  try {
    const out = join(dir, "out");
    const r = await runFinishingJob({
      sourcePath: still,
      outputDir: out,
      operations: [{ kind: "spatial-upscale", width: 240, height: 180, algorithm: "bicubic" }],
    });
    assert.ok(r.ok, r.ok ? "" : r.message);
    if (!r.ok) return;
    const p = await probeMedia(r.outputPath, "ffprobe");
    assert.equal(p.kind, "image");
    assert.equal(p.video?.width, 240);
    assert.equal(r.manifest.generatedDetail, true);
    for (const ops of [
      [{ kind: "frame-interpolate" as const, fps: 30 }],
      [{ kind: "audio-finish" as const }],
      [{ kind: "spatial-upscale" as const, factor: 0.5 }],
    ]) {
      const bad = await runFinishingJob({ sourcePath: still, outputDir: join(dir, "bad"), operations: ops });
      assert.equal(bad.ok, false);
    }
    assert.deepEqual(await readdir(join(dir, "bad")).catch(() => []), []);
    // Colour-only is not described as generated detail.
    const c = await runFinishingJob({ sourcePath: still, outputDir: out, operations: [{ kind: "color", contrast: 1.2 }] });
    assert.ok(c.ok && !c.manifest.generatedDetail && c.manifest.generatedDetailStatement === null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("unsupported or corrupt input and a failing tool leave no output", opts, async () => {
  const { dir, clip } = await fixture();
  try {
    const junk = join(dir, "junk.mp4");
    await writeFile(junk, "not media at all");
    const j = await runFinishingJob({ sourcePath: junk, outputDir: join(dir, "o"), operations: [{ kind: "sharpen" }] });
    assert.ok(!j.ok && j.stage === "probe");
    const noAudio = join(dir, "silent.mp4");
    ff(["-i", clip, "-an", "-c:v", "copy", noAudio]);
    const s = await runFinishingJob({ sourcePath: noAudio, outputDir: join(dir, "o"), operations: [{ kind: "audio-finish" }] });
    assert.ok(!s.ok && s.stage === "refused" && /audio stream/.test(s.message));
    const odd = await runFinishingJob({ sourcePath: clip, outputDir: join(dir, "o"), operations: [{ kind: "spatial-upscale", width: 101, height: 75 }] });
    assert.ok(!odd.ok && /even/.test(odd.message));
    const failing = await runFinishingJob({
      sourcePath: clip,
      outputDir: join(dir, "o"),
      operations: [{ kind: "sharpen" }],
      route: { kind: "external", executable: "ffmpeg", args: ["-i", "{input}", "-vf", "nosuchfilter", "{output}"], outputExtension: "mp4" },
    });
    assert.ok(!failing.ok && failing.stage === "run");
    assert.deepEqual((await readdir(join(dir, "o")).catch(() => [])).filter((n) => !n.startsWith(".")), []);
    assert.deepEqual((await readdir(join(dir, "o")).catch(() => [])), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("external route: explicit tool, argument array, recorded and validated", opts, async () => {
  const { dir, clip } = await fixture();
  try {
    const tool = join(dir, "my-upscaler.sh");
    await writeFile(tool, `#!/bin/sh\nexec ffmpeg -hide_banner -loglevel error -y -i "$1" -vf scale=iw*3:ih*3:flags=lanczos -c:v libx264 -pix_fmt yuv420p -c:a aac "$2"\n`);
    await chmod(tool, 0o755);
    const r = await runFinishingJob({
      sourcePath: clip,
      outputDir: join(dir, "x"),
      operations: [{ kind: "spatial-upscale", factor: 3 }],
      route: { kind: "external", executable: tool, args: ["{input}", "{output}"], versionArgs: ["--help"], outputExtension: "mp4" },
    });
    assert.ok(r.ok, r.ok ? "" : r.message);
    if (!r.ok) return;
    assert.equal(r.manifest.route.kind, "external");
    assert.equal(r.manifest.route.executable, tool);
    assert.equal(r.manifest.output.probe.video?.width, 192);
    const m = JSON.parse(await readFile(r.manifestPath, "utf8"));
    assert.equal(m.schemaVersion, 1);
    const noPlaceholders = await runFinishingJob({
      sourcePath: clip,
      operations: [{ kind: "sharpen" }],
      route: { kind: "external", executable: tool, args: ["a", "b"], outputExtension: "mp4" },
    });
    assert.ok(!noPlaceholders.ok && noPlaceholders.stage === "refused");
    assert.ok((await stat(clip)).size > 0);
    await copyFile(clip, join(dir, "unused.mp4"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
