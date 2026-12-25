// Streamed HDR export of a rendered draft to EXR frames or an HLG MP4 (row 2642, specs/hdr-video-export-row2642.md).
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { dirname } from "node:path";
import { encodeExrFrame, encodeHlgFrame, frameBytesRgb24 } from "@orvlet/shared/hdr-video-export";

const run = promisify(execFile);

export type HdrExportFormat = "exr" | "hlg";
export interface HdrExportSummary {
  format: HdrExportFormat;
  output: string;
  frames: number;
  width: number;
  height: number;
  fps: number;
  peakNits: number;
  frameBytes: number;
  /** What holding the whole decoded clip would have needed. */
  wholeClipBytes: number;
  peakRssBytes: number;
  peakChildRssBytes: number;
  seconds: number;
}

async function childRss(pids: number[]): Promise<number> {
  const live = pids.filter((p) => p > 0);
  if (live.length === 0) return 0;
  try {
    const { stdout } = await run("ps", ["-o", "rss=", "-p", live.join(",")]);
    return stdout.split("\n").reduce((sum, line) => sum + (Number.parseInt(line, 10) || 0) * 1024, 0);
  } catch {
    return 0;
  }
}

function exited(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
  });
}

export async function exportHdr(options: {
  ffmpeg: string;
  ffprobe: string;
  input: string;
  destination: string;
  format: HdrExportFormat;
  peakNits?: number;
  signal?: AbortSignal;
}): Promise<HdrExportSummary> {
  const started = Date.now();
  const peakNits = options.peakNits ?? 1000;
  const probe = await run(options.ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,r_frame_rate", "-of", "json", options.input]);
  const stream = (JSON.parse(probe.stdout) as { streams: { width: number; height: number; r_frame_rate: string }[] }).streams[0];
  if (!stream) throw new Error("The draft has no video stream.");
  const { width, height } = stream;
  const [num, den] = stream.r_frame_rate.split("/").map(Number) as [number, number];
  const fps = num / (den || 1);
  const frameBytes = frameBytesRgb24(width, height);
  const temporary = `${options.destination}.${process.pid}.tmp`;
  await rm(temporary, { recursive: true, force: true });
  if (options.format === "exr") await mkdir(temporary, { recursive: true });
  else await mkdir(dirname(options.destination), { recursive: true });

  const decoder = spawn(options.ffmpeg, ["-v", "error", "-i", options.input, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { stdio: ["ignore", "pipe", "pipe"] });
  let encoder: ChildProcess | undefined;
  if (options.format === "hlg") {
    encoder = spawn(
      options.ffmpeg,
      ["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb48le", "-s", `${width}x${height}`, "-r", String(fps), "-i", "-",
        "-vf", "scale=out_color_matrix=bt2020nc:out_range=tv,format=yuv420p10le",
        "-c:v", "libx265", "-tag:v", "hvc1", "-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc", "-color_range", "tv",
        "-x265-params", "log-level=error:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc:range=limited", "-f", "mp4", temporary],
      { stdio: ["pipe", "ignore", "pipe"] },
    );
  }
  const stop = () => {
    decoder.kill("SIGKILL");
    encoder?.kill("SIGKILL");
  };
  options.signal?.addEventListener("abort", stop, { once: true });
  let decoderError = "";
  decoder.stderr?.on("data", (d: Buffer) => (decoderError += d.toString().slice(0, 400)));
  let encoderError = "";
  encoder?.stderr?.on("data", (d: Buffer) => (encoderError += d.toString().slice(0, 400)));
  const decoderDone = exited(decoder);
  const encoderDone = encoder ? exited(encoder) : Promise.resolve(0);

  let peakRss = process.memoryUsage().rss;
  let peakChild = 0;
  const sample = setInterval(() => {
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
    void childRss([decoder.pid ?? 0, encoder?.pid ?? 0]).then((v) => (peakChild = Math.max(peakChild, v)));
  }, 50);

  let frames = 0;
  try {
    const current = Buffer.alloc(frameBytes);
    let filled = 0;
    const hlgOut = options.format === "hlg" ? Buffer.alloc(width * height * 6) : undefined;
    const emit = async () => {
      frames += 1;
      if (options.format === "exr") {
        await writeFile(`${temporary}/frame_${String(frames).padStart(5, "0")}.exr`, encodeExrFrame(current, width, height, peakNits));
      } else if (encoder?.stdin && hlgOut) {
        encodeHlgFrame(current, width, height, peakNits, hlgOut);
        if (!encoder.stdin.write(hlgOut)) await new Promise<void>((resolve) => encoder?.stdin?.once("drain", resolve));
      }
    };
    for await (const piece of decoder.stdout as AsyncIterable<Buffer>) {
      let offset = 0;
      while (offset < piece.length) {
        const take = Math.min(frameBytes - filled, piece.length - offset);
        piece.copy(current, filled, offset, offset + take);
        filled += take;
        offset += take;
        if (filled === frameBytes) {
          await emit();
          filled = 0;
        }
      }
    }
    encoder?.stdin?.end();
    const [dc, ec] = await Promise.all([decoderDone, encoderDone]);
    if (dc !== 0) throw new Error(`ffmpeg decode failed: ${decoderError.trim()}`);
    if (ec !== 0) throw new Error(`ffmpeg HLG encode failed: ${encoderError.trim()}`);
    if (frames === 0) throw new Error("The draft decoded to no frames.");
    await rm(options.destination, { recursive: true, force: true });
    await rename(temporary, options.destination);
  } catch (error) {
    stop();
    await rm(temporary, { recursive: true, force: true });
    throw error;
  } finally {
    clearInterval(sample);
    options.signal?.removeEventListener("abort", stop);
  }
  peakRss = Math.max(peakRss, process.memoryUsage().rss);
  return {
    format: options.format, output: options.destination, frames, width, height, fps, peakNits, frameBytes,
    wholeClipBytes: frameBytes * frames, peakRssBytes: peakRss, peakChildRssBytes: peakChild, seconds: (Date.now() - started) / 1000,
  };
}
