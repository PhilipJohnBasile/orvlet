import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { MediaProbe } from "./types.js";

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

const CAP = 512 * 1024;

export function runProcess(
  executable: string,
  args: readonly string[],
  options: {
    timeoutMs: number;
    signal?: AbortSignal;
    cwd?: string;
    /** Run in its own process group and stop the whole group (a wrapper and the tools it starts). */
    processGroup?: boolean;
    env?: NodeJS.ProcessEnv;
  } = { timeoutMs: 600_000 },
): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(executable, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      cwd: options.cwd,
      shell: false,
      windowsHide: true,
      ...(options.processGroup ? { detached: true } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
    let settled = false;
    const stop = () => {
      if (options.processGroup && child.pid) {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {
          // already gone
        }
        setTimeout(() => {
          try {
            if (child.pid) process.kill(-child.pid, "SIGKILL");
          } catch {
            // already gone
          }
        }, 5_000).unref();
      } else child.kill("SIGKILL");
    };
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const append = (current: string, chunk: Buffer) =>
      current.length >= CAP ? current : current + chunk.toString("utf8").slice(0, CAP - current.length);
    child.stdout.on("data", (c: Buffer) => (stdout = append(stdout, c)));
    child.stderr.on("data", (c: Buffer) => (stderr = append(stderr, c)));
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutMs);
    const onAbort = () => stop();
    if (options.signal?.aborted) stop();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (code: number | null, extra = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({ code, stdout, stderr: stderr + extra, timedOut });
    };
    child.on("error", (e) => finish(null, `spawn error: ${e.message}`));
    child.on("close", (code) => finish(code));
  });
}

export function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (c) => hash.update(c))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

export function ffprobePathFor(ffmpegPath: string): string {
  const name = basename(ffmpegPath);
  if (name === "ffmpeg" || name === "ffmpeg.exe") {
    return join(dirname(ffmpegPath), name.replace("ffmpeg", "ffprobe"));
  }
  return "ffprobe";
}

const IMAGE_FORMATS = /(_pipe|image2|png_pipe|webp_pipe|tiff_pipe|bmp_pipe|jpeg_pipe)/;

function ratio(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const [n, d] = value.split("/").map(Number);
  if (!n || !d) return null;
  return n / d;
}

function numberOrNull(value: unknown): number | null {
  const n = typeof value === "string" || typeof value === "number" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

export async function probeMedia(
  path: string,
  ffprobePath: string,
  timeoutMs = 60_000,
): Promise<MediaProbe> {
  const result = await runProcess(
    ffprobePath,
    [
      "-v", "error", "-count_packets", "-show_format", "-show_streams",
      "-of", "json", path,
    ],
    { timeoutMs },
  );
  if (result.code !== 0) {
    throw new Error(`Cannot read media (${basename(path)}): ${result.stderr.trim().split("\n").pop() ?? "ffprobe failed"}`);
  }
  let json: { streams?: Record<string, unknown>[]; format?: Record<string, unknown> };
  try {
    json = JSON.parse(result.stdout) as typeof json;
  } catch {
    throw new Error(`Cannot read media (${basename(path)}): unreadable probe output.`);
  }
  const streams = json.streams ?? [];
  const v = streams.find((s) => s.codec_type === "video");
  const a = streams.find((s) => s.codec_type === "audio");
  if (!v && !a) throw new Error(`Unsupported media (${basename(path)}): no video or audio stream.`);
  const container = String(json.format?.format_name ?? "unknown");
  const kind: MediaProbe["kind"] = !v ? "audio" : IMAGE_FORMATS.test(container) && !a ? "image" : "video";
  const videoDuration = numberOrNull(v?.duration);
  return {
    kind,
    container,
    durationSeconds: numberOrNull(json.format?.duration),
    video: v
      ? {
          codec: String(v.codec_name ?? "unknown"),
          width: Number(v.width),
          height: Number(v.height),
          fps: kind === "image" ? null : ratio(v.avg_frame_rate) ?? ratio(v.r_frame_rate),
          frames: numberOrNull(v.nb_read_packets) ?? numberOrNull(v.nb_frames),
          durationSeconds: kind === "image" ? null : videoDuration,
        }
      : null,
    audio: a
      ? {
          codec: String(a.codec_name ?? "unknown"),
          sampleRate: numberOrNull(a.sample_rate),
          channels: numberOrNull(a.channels),
          durationSeconds: numberOrNull(a.duration),
        }
      : null,
  };
}
