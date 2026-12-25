import path from "node:path";
import { MediaError, FFMPEG, exec, ffmpeg } from "./run.mjs";
import { probe } from "./verify.mjs";

const VIDEO_EXT = new Set([".mp4", ".mov", ".m4v", ".mkv", ".webm"]);
const AUDIO = {
  ".mp3": { codec: "mp3", args: (k) => ["-c:a", "libmp3lame", "-b:a", `${k}k`] },
  ".wav": { codec: "pcm_s16le", args: () => ["-c:a", "pcm_s16le"] },
  ".flac": { codec: "flac", args: () => ["-c:a", "flac"] },
  ".m4a": { codec: "aac", args: (k) => ["-c:a", "aac", "-b:a", `${k}k`] },
  ".aac": { codec: "aac", args: (k) => ["-c:a", "aac", "-b:a", `${k}k`] },
  ".opus": { codec: "opus", args: (k) => ["-c:a", "libopus", "-b:a", `${k}k`] },
  ".ogg": { codec: "opus", args: (k) => ["-c:a", "libopus", "-b:a", `${k}k`] },
};

export function extOf(file) {
  return path.extname(file).toLowerCase();
}

function isKnownExt(ext) {
  return VIDEO_EXT.has(ext) || ext in AUDIO;
}

function encoders(ext, { video, audio, crf = 23, kbps = 128, copyVideo = false }) {
  if (!isKnownExt(ext)) throw new MediaError("unsupported_output", `Unsupported output extension "${ext}".`);
  const args = [];
  const out = { videoCodec: null, audioCodec: null };
  if (VIDEO_EXT.has(ext)) {
    const web = ext === ".webm";
    if (video) {
      if (copyVideo) args.push("-c:v", "copy");
      else if (web) args.push("-c:v", "libvpx-vp9", "-crf", String(Math.max(crf, 10)), "-b:v", "0", "-deadline", "realtime", "-cpu-used", "8");
      else args.push("-c:v", "libx264", "-crf", String(crf), "-preset", "veryfast", "-pix_fmt", "yuv420p");
      out.videoCodec = copyVideo ? null : web ? "vp9" : "h264";
    } else args.push("-vn");
    if (audio) {
      args.push("-c:a", web ? "libopus" : "aac", "-b:a", `${kbps}k`);
      out.audioCodec = web ? "opus" : "aac";
    } else args.push("-an");
  } else {
    if (video) throw new MediaError("unsupported_output", `An audio-only extension "${ext}" cannot hold video; use media_extract_audio.`);
    if (!audio) throw new MediaError("no_audio", "Input has no audio stream.");
    args.push("-vn", ...AUDIO[ext].args(kbps));
    out.audioCodec = AUDIO[ext].codec;
  }
  return { args, ...out };
}

const base = (p, extra = {}) => ({ durationTolerance: 0.25, hasVideo: p.hasVideo, hasAudio: p.hasAudio, ...extra });

export const PLANS = {
  async media_trim(a, [input], dest) {
    const p = await probe(input);
    const start = a.start_seconds ?? 0;
    if ((a.end_seconds === undefined) === (a.duration_seconds === undefined)) throw new MediaError("bad_arguments", "Give exactly one of end_seconds or duration_seconds.");
    const end = Math.min(a.end_seconds ?? start + a.duration_seconds, p.duration ?? Infinity);
    if (end <= start) throw new MediaError("bad_range", `Range does not overlap the input (duration ${p.duration}).`);
    const enc = encoders(extOf(dest), { video: p.hasVideo, audio: p.hasAudio });
    await ffmpeg(["-ss", String(start), "-i", input, "-t", String(end - start), ...enc.args, dest]);
    return base(p, { duration: end - start, videoCodec: enc.videoCodec, audioCodec: enc.audioCodec });
  },

  async media_concat(a, inputs, dest) {
    const ps = await Promise.all(inputs.map(probe));
    const f = ps[0];
    if (ps.some((p) => p.hasVideo !== f.hasVideo || p.hasAudio !== f.hasAudio)) throw new MediaError("mixed_streams", "All inputs must have the same stream kinds.");
    if (!f.hasVideo && !f.hasAudio) throw new MediaError("no_streams", "Inputs have no audio or video.");
    const enc = encoders(extOf(dest), { video: f.hasVideo, audio: f.hasAudio });
    const parts = [];
    const joined = [];
    ps.forEach((_, i) => {
      if (f.hasVideo) {
        const { width: w, height: h } = f;
        parts.push(`[${i}:v]scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[v${i}]`);
        joined.push(`[v${i}]`);
      }
      if (f.hasAudio) {
        parts.push(`[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`);
        joined.push(`[a${i}]`);
      }
    });
    const maps = [];
    let outs = "";
    if (f.hasVideo) {
      outs += "[v]";
      maps.push("-map", "[v]");
    }
    if (f.hasAudio) {
      outs += "[a]";
      maps.push("-map", "[a]");
    }
    parts.push(`${joined.join("")}concat=n=${ps.length}:v=${f.hasVideo ? 1 : 0}:a=${f.hasAudio ? 1 : 0}${outs}`);
    await ffmpeg([...inputs.flatMap((i) => ["-i", i]), "-filter_complex", parts.join(";"), ...maps, ...enc.args, dest]);
    const total = ps.reduce((s, p) => s + (p.duration ?? 0), 0);
    return base(f, { duration: total, durationTolerance: 0.25 + 0.05 * ps.length, videoCodec: enc.videoCodec, audioCodec: enc.audioCodec });
  },

  async media_resize(a, [input], dest) {
    const p = await probe(input);
    if (!p.hasVideo) throw new MediaError("no_video", "Input has no video stream.");
    if (a.width === undefined && a.height === undefined) throw new MediaError("bad_arguments", "Give width and/or height.");
    if ((a.width !== undefined && a.width % 2) || (a.height !== undefined && a.height % 2)) throw new MediaError("bad_arguments", "Explicit sizes must be even.");
    const even = (x) => 2 * Math.round(x / 2);
    const width = a.width ?? even((a.height * p.width) / p.height);
    const height = a.height ?? even((a.width * p.height) / p.width);
    const enc = encoders(extOf(dest), { video: true, audio: p.hasAudio });
    const vf = `scale=${a.width ?? -2}:${a.height ?? -2}`;
    await ffmpeg(["-i", input, "-vf", vf, ...enc.args, dest]);
    return base(p, { duration: p.duration, width, height, videoCodec: enc.videoCodec, audioCodec: enc.audioCodec });
  },

  async media_transcode(a, [input], dest) {
    const p = await probe(input);
    if (!p.hasVideo && !p.hasAudio) throw new MediaError("no_streams", "Input has no audio or video.");
    const ext = extOf(dest);
    if (VIDEO_EXT.has(ext) && !p.hasVideo && !p.hasAudio) throw new MediaError("no_streams", "Nothing to encode.");
    const enc = encoders(ext, { video: p.hasVideo, audio: p.hasAudio, crf: a.video_crf, kbps: a.audio_bitrate_kbps });
    await ffmpeg(["-i", input, ...enc.args, dest]);
    return base(p, { duration: p.duration, videoCodec: enc.videoCodec, audioCodec: enc.audioCodec });
  },

  async media_extract_audio(a, [input], dest) {
    const p = await probe(input);
    if (!p.hasAudio) throw new MediaError("no_audio", "Input has no audio stream.");
    const ext = extOf(dest);
    if (!(ext in AUDIO)) throw new MediaError("unsupported_output", `Output must be an audio extension (${Object.keys(AUDIO).join(", ")}).`);
    const enc = encoders(ext, { video: false, audio: true, kbps: a.audio_bitrate_kbps });
    await ffmpeg(["-i", input, ...enc.args, dest]);
    return { durationTolerance: 0.25, duration: p.duration, hasVideo: false, hasAudio: true, audioCodec: enc.audioCodec };
  },

  async media_loudness_normalize(a, [input], dest) {
    const p = await probe(input);
    if (!p.hasAudio) throw new MediaError("no_audio", "Input has no audio stream.");
    const target = a.target_lufs ?? -16;
    const tp = a.true_peak_dbtp ?? -1.5;
    const lra = a.loudness_range_lu ?? 11;
    const goal = `I=${target}:TP=${tp}:LRA=${lra}`;
    const first = await exec(FFMPEG, ["-hide_banner", "-nostdin", "-nostats", "-i", input, "-vn", "-af", `loudnorm=${goal}:print_format=json`, "-f", "null", "-"]);
    if (first.code !== 0) throw new MediaError("ffmpeg_failed", `loudnorm measurement failed: ${first.stderr.trim().split("\n").pop()}`);
    const m = /\{[^{}]*"input_i"[^{}]*\}/.exec(first.stderr);
    if (!m) throw new MediaError("measure_failed", "loudnorm did not print its measurement.");
    const j = JSON.parse(m[0]);
    if (![j.input_i, j.input_tp, j.input_lra, j.input_thresh, j.target_offset].every((v) => Number.isFinite(Number(v)))) {
      throw new MediaError("measure_failed", "Input is silent or too short to measure loudness.");
    }
    const af = `loudnorm=${goal}:measured_I=${j.input_i}:measured_TP=${j.input_tp}:measured_LRA=${j.input_lra}:measured_thresh=${j.input_thresh}:offset=${j.target_offset}:linear=true,aresample=${p.sampleRate ?? 48000}`;
    const ext = extOf(dest);
    const enc = encoders(ext, { video: p.hasVideo, audio: true, copyVideo: p.hasVideo });
    await ffmpeg(["-i", input, "-af", af, ...enc.args, dest]);
    return base(p, { duration: p.duration, audioCodec: enc.audioCodec, loudness: { target, tolerance: a.loudness_tolerance_lu ?? 1 } });
  },
};
