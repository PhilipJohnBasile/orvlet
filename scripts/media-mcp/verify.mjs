import { FFMPEG, FFPROBE, MediaError, exec } from "./run.mjs";

export async function probe(file) {
  const r = await exec(FFPROBE, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file]);
  if (r.code !== 0) throw new MediaError("probe_failed", `ffprobe could not read the file: ${r.stderr.trim().split("\n").pop()}`);
  const j = JSON.parse(r.stdout);
  const streams = j.streams ?? [];
  const v = streams.find((s) => s.codec_type === "video" && s.disposition?.attached_pic !== 1);
  const a = streams.find((s) => s.codec_type === "audio");
  const dur = Number(j.format?.duration);
  return {
    duration: Number.isFinite(dur) ? dur : null,
    format: j.format?.format_name ?? null,
    hasVideo: Boolean(v),
    hasAudio: Boolean(a),
    videoCodec: v?.codec_name ?? null,
    width: v?.width ?? null,
    height: v?.height ?? null,
    audioCodec: a?.codec_name ?? null,
    channels: a?.channels ?? null,
    sampleRate: a?.sample_rate ? Number(a.sample_rate) : null,
  };
}

export function parseEbur128(stderr) {
  const i = stderr.lastIndexOf("Summary:");
  const tail = i >= 0 ? stderr.slice(i) : "";
  const m = /I:\s+(-?\d+(?:\.\d+)?|-inf)\s+LUFS/.exec(tail);
  if (!m) return null;
  const tp = /Peak:\s+(-?\d+(?:\.\d+)?|-inf)\s+dBFS/.exec(tail);
  const num = (s) => (s === "-inf" ? -Infinity : Number(s));
  return { integrated: num(m[1]), truePeak: tp ? num(tp[1]) : null };
}

export async function measureLoudness(file) {
  const r = await exec(FFMPEG, ["-hide_banner", "-nostdin", "-nostats", "-i", file, "-vn", "-af", "ebur128=peak=true", "-f", "null", "-"]);
  if (r.code !== 0) throw new MediaError("measure_failed", `ebur128 measurement failed: ${r.stderr.trim().split("\n").pop()}`);
  const m = parseEbur128(r.stderr);
  if (!m) throw new MediaError("measure_failed", "ebur128 summary not found in ffmpeg output.");
  return m;
}

const round = (n) => (typeof n === "number" && Number.isFinite(n) ? Math.round(n * 1000) / 1000 : n);

export async function verifyOutput(file, expect) {
  const p = await probe(file);
  const checks = [];
  const add = (name, expected, actual, pass) => checks.push({ name, expected, actual: round(actual), pass });
  if (typeof expect.duration === "number") {
    const tol = expect.durationTolerance;
    const ok = p.duration !== null && Math.abs(p.duration - expect.duration) <= tol;
    add("duration_seconds", `${round(expect.duration)} ± ${tol}`, p.duration, ok);
  }
  if (typeof expect.hasVideo === "boolean") add("has_video", expect.hasVideo, p.hasVideo, p.hasVideo === expect.hasVideo);
  if (typeof expect.hasAudio === "boolean") add("has_audio", expect.hasAudio, p.hasAudio, p.hasAudio === expect.hasAudio);
  if (expect.videoCodec) add("video_codec", expect.videoCodec, p.videoCodec, p.videoCodec === expect.videoCodec);
  if (expect.audioCodec) add("audio_codec", expect.audioCodec, p.audioCodec, p.audioCodec === expect.audioCodec);
  if (expect.width) add("width", expect.width, p.width, p.width === expect.width);
  if (expect.height) add("height", expect.height, p.height, p.height === expect.height);
  const measured = { ...p };
  if (expect.loudness && p.hasAudio) {
    const l = await measureLoudness(file);
    measured.integratedLufs = round(l.integrated);
    measured.truePeakDbfs = round(l.truePeak);
    const { target, tolerance } = expect.loudness;
    add("integrated_lufs", `${target} ± ${tolerance}`, l.integrated, Math.abs(l.integrated - target) <= tolerance);
  }
  return { pass: checks.every((c) => c.pass), checks, measured };
}
