import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, chmodSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const FFMPEG = "/opt/homebrew/bin/ffmpeg";
const FFPROBE = "/opt/homebrew/bin/ffprobe";
const server = fileURLToPath(new URL("../scripts/media-mcp/server.mjs", import.meta.url));
let ws;
let outside;
let client;

const ff = (...a) => execFileSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", ...a]);
const probe = (f) => JSON.parse(execFileSync(FFPROBE, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", path.join(ws, f)]).toString());
const dur = (f) => Number(probe(f).format.duration);
const stream = (f, kind) => probe(f).streams.find((s) => s.codec_type === kind);
const call = async (name, args) => client.callTool({ name, arguments: args });

before(async () => {
  ws = realpathSync(mkdtempSync(path.join(tmpdir(), "media-mcp-ws-")));
  outside = realpathSync(mkdtempSync(path.join(tmpdir(), "media-mcp-out-")));
  ff("-f", "lavfi", "-i", "testsrc=size=160x120:rate=15:duration=3", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", path.join(ws, "a.mp4"));
  ff("-f", "lavfi", "-i", "testsrc2=size=160x120:rate=15:duration=2", "-f", "lavfi", "-i", "sine=frequency=880:duration=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", path.join(ws, "b.mp4"));
  ff("-f", "lavfi", "-i", "sine=frequency=300:duration=6", "-af", "volume=0.05", path.join(ws, "quiet.wav"));
  ff("-f", "lavfi", "-i", "sine=frequency=500:duration=1", path.join(outside, "x.wav"));
  symlinkSync(outside, path.join(ws, "escape"));
  client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [server], env: { ...process.env, ORVLET_MEDIA_WORKSPACE: ws, ORVLET_MEDIA_TIMEOUT_MS: "60000" } }));
});

after(async () => {
  await client?.close();
  rmSync(ws, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

test("tools/list publishes six tools with machine-readable contracts", async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["media_concat", "media_extract_audio", "media_loudness_normalize", "media_resize", "media_transcode", "media_trim"]);
  for (const t of tools) {
    assert.equal(t.inputSchema.type, "object");
    assert.equal(t.inputSchema.additionalProperties, false);
    assert.ok(t.inputSchema.required.includes("output"));
    assert.equal(t.outputSchema.type, "object");
    const c = t._meta["orvlet/contract"];
    assert.equal(c.version, 1);
    for (const k of ["inputs", "outputs"]) assert.equal(typeof c[k], "string");
    assert.ok(c.constraints.length > 0 && c.verifies.length > 0);
  }
});

test("trim", async () => {
  const r = await call("media_trim", { input: "a.mp4", output: "out/trim.mp4", start_seconds: 1, end_seconds: 2.5 });
  assert.ok(!r.isError, JSON.stringify(r.structuredContent));
  assert.equal(r.structuredContent.ok, true);
  assert.ok(Math.abs(dur("out/trim.mp4") - 1.5) < 0.25);
  assert.equal(stream("out/trim.mp4", "video").codec_name, "h264");
  assert.ok(stream("out/trim.mp4", "audio"));
});

test("concat", async () => {
  const r = await call("media_concat", { inputs: ["a.mp4", "b.mp4"], output: "concat.mp4" });
  assert.ok(!r.isError, JSON.stringify(r.structuredContent));
  assert.ok(Math.abs(dur("concat.mp4") - 5) < 0.4);
  const v = stream("concat.mp4", "video");
  assert.equal(`${v.width}x${v.height}`, "160x120");
  const bad = await call("media_concat", { inputs: ["a.mp4", "quiet.wav"], output: "mixed.mp4" });
  assert.equal(bad.isError, true);
  assert.equal(bad.structuredContent.error.code, "mixed_streams");
});

test("resize", async () => {
  const r = await call("media_resize", { input: "a.mp4", output: "small.mp4", width: 80 });
  assert.ok(!r.isError, JSON.stringify(r.structuredContent));
  const v = stream("small.mp4", "video");
  assert.deepEqual([v.width, v.height], [80, 60]);
  const odd = await call("media_resize", { input: "a.mp4", output: "odd.mp4", width: 81, height: 61 });
  assert.equal(odd.isError, true);
  assert.equal(existsSync(path.join(ws, "odd.mp4")), false);
});

test("transcode to webm and mp3", async () => {
  const w = await call("media_transcode", { input: "b.mp4", output: "b.webm" });
  assert.ok(!w.isError, JSON.stringify(w.structuredContent));
  assert.equal(stream("b.webm", "video").codec_name, "vp9");
  assert.equal(stream("b.webm", "audio").codec_name, "opus");
  const m = await call("media_transcode", { input: "quiet.wav", output: "q.mp3" });
  assert.ok(!m.isError, JSON.stringify(m.structuredContent));
  assert.equal(stream("q.mp3", "audio").codec_name, "mp3");
  const drop = await call("media_transcode", { input: "a.mp4", output: "drop.mp3" });
  assert.equal(drop.structuredContent.error.code, "unsupported_output");
});

test("loudness normalize is verified with ebur128 and independently re-measured", async () => {
  const r = await call("media_loudness_normalize", { input: "quiet.wav", output: "norm.wav", target_lufs: -20, true_peak_dbtp: -2 });
  assert.ok(!r.isError, JSON.stringify(r.structuredContent));
  const lufs = r.structuredContent.measured.integratedLufs;
  assert.ok(Math.abs(lufs - -20) <= 1, `measured ${lufs}`);
  assert.ok(r.structuredContent.checks.some((c) => c.name === "integrated_lufs" && c.pass));
  const re = spawnSync(FFMPEG, ["-nostats", "-i", path.join(ws, "norm.wav"), "-af", "ebur128", "-f", "null", "-"], { encoding: "utf8" });
  const i = Number(/I:\s+(-?[\d.]+) LUFS/.exec(re.stderr.slice(re.stderr.lastIndexOf("Summary:")))[1]);
  assert.ok(Math.abs(i - -20) <= 1, `independent ${i}`);
  const src = spawnSync(FFMPEG, ["-nostats", "-i", path.join(ws, "quiet.wav"), "-af", "ebur128", "-f", "null", "-"], { encoding: "utf8" });
  assert.ok(Number(/I:\s+(-?[\d.]+) LUFS/.exec(src.stderr.slice(src.stderr.lastIndexOf("Summary:")))[1]) < -30);
  assert.ok(Math.abs(dur("norm.wav") - 6) < 0.25);
});

test("extract audio", async () => {
  const r = await call("media_extract_audio", { input: "a.mp4", output: "a.flac" });
  assert.ok(!r.isError, JSON.stringify(r.structuredContent));
  assert.equal(stream("a.flac", "video"), undefined);
  assert.equal(stream("a.flac", "audio").codec_name, "flac");
  assert.ok(Math.abs(dur("a.flac") - 3) < 0.25);
  const none = await call("media_extract_audio", { input: "a.mp4", output: "a.mp4x" });
  assert.equal(none.isError, true);
});

test("forced verify failure reports measured values and leaves no file", async () => {
  const r = await call("media_transcode", { input: "b.mp4", output: "forced.mp4", verify: { expect_video_codec: "hevc" } });
  assert.equal(r.isError, true);
  const s = r.structuredContent;
  assert.equal(s.ok, false);
  assert.equal(s.verified, false);
  assert.equal(s.error.code, "verify_failed");
  const c = s.checks.find((x) => x.name === "video_codec");
  assert.deepEqual([c.expected, c.actual, c.pass], ["hevc", "h264", false]);
  assert.match(r.content[0].text, /h264/);
  assert.equal(existsSync(path.join(ws, "forced.mp4")), false);
  assert.deepEqual(readdirSync(ws).filter((f) => f.includes("partial")), []);
  const d = await call("media_trim", { input: "a.mp4", output: "forced2.mp4", start_seconds: 0, duration_seconds: 1, verify: { expect_duration_seconds: 2.5 } });
  assert.equal(d.isError, true);
  assert.equal(d.structuredContent.checks.find((x) => x.name === "duration_seconds").pass, false);
});

test("path guard, overwrite and argument validation", async () => {
  const cases = [
    [{ input: "../../etc/hosts", output: "x.wav" }, "outside_workspace"],
    [{ input: "escape/x.wav", output: "x.wav" }, "outside_workspace"],
    [{ input: "quiet.wav", output: "escape/y.wav" }, "outside_workspace"],
    [{ input: "quiet.wav", output: path.join(outside, "z.wav") }, "outside_workspace"],
    [{ input: "quiet.wav", output: "-bad.wav" }, "bad_path"],
    [{ input: "missing.wav", output: "m.wav" }, "not_found"],
    [{ input: "quiet.wav", output: "norm.wav" }, "exists"],
    [{ input: "quiet.wav", output: "n.wav", extra: 1 }, "bad_arguments"],
    [{ input: "quiet.wav", output: "n.wav", audio_bitrate_kbps: 5 }, "bad_arguments"],
  ];
  for (const [args, code] of cases) {
    const r = await call("media_transcode", args);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.equal(r.structuredContent.error.code, code, JSON.stringify(args));
  }
  assert.equal(existsSync(path.join(outside, "y.wav")), false);
  const ok = await call("media_transcode", { input: "quiet.wav", output: "norm.wav", overwrite: true });
  assert.ok(!ok.isError, JSON.stringify(ok.structuredContent));
});

test("timeout kills a slow process", async () => {
  const fake = path.join(outside, "slow-ffmpeg.sh");
  writeFileSync(fake, "#!/bin/sh\nexec /bin/sleep 30\n");
  chmodSync(fake, 0o755);
  const c = new Client({ name: "t", version: "1" });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [server], env: { ...process.env, ORVLET_MEDIA_WORKSPACE: ws, ORVLET_MEDIA_TIMEOUT_MS: "1000", ORVLET_FFMPEG: fake } }));
  const r = await c.callTool({ name: "media_transcode", arguments: { input: "quiet.wav", output: "slow.mp3" } });
  await c.close();
  assert.equal(r.isError, true);
  assert.equal(r.structuredContent.error.code, "timeout");
});
