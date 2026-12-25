// Thin ffmpeg/ffprobe runner for `orvlet music-video`. ffmpeg is an optional system tool
// (specs/music-video-assembly.md "Ownership"); nothing is downloaded or bundled.
import { spawn } from "node:child_process";

export class MissingToolError extends Error {}

export interface RunResult {
  readonly stdout: Buffer;
  readonly stderr: string;
}

export function toolPath(tool: "ffmpeg" | "ffprobe", env: NodeJS.ProcessEnv = process.env): string {
  const override = tool === "ffmpeg" ? env.ORVLET_FFMPEG : env.ORVLET_FFPROBE;
  return override !== undefined && override !== "" ? override : tool;
}

export async function runTool(
  tool: "ffmpeg" | "ffprobe",
  args: readonly string[],
  options: { readonly timeoutMs?: number; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<RunResult> {
  const executable = toolPath(tool, options.env ?? process.env);
  return await new Promise<RunResult>((resolveRun, reject) => {
    const child = spawn(executable, [...args], { stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${tool} timed out after ${(options.timeoutMs ?? 300_000) / 1000} s.`));
    }, options.timeoutMs ?? 300_000);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-8000);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(
        error.code === "ENOENT"
          ? new MissingToolError(
              `${tool} was not found (looked for "${executable}"). Install ffmpeg or set ${tool === "ffmpeg" ? "ORVLET_FFMPEG" : "ORVLET_FFPROBE"}.`,
            )
          : error,
      );
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolveRun({ stdout: Buffer.concat(out), stderr });
      else reject(new Error(`${tool} exited with code ${code}: ${stderr.trim().split("\n").slice(-6).join(" | ")}`));
    });
  });
}

/** SHA-256 over the decoded first audio stream (the sample data, not the container). */
export async function decodedAudioSha256(file: string): Promise<string> {
  const { stdout } = await runTool("ffmpeg", ["-v", "error", "-i", file, "-map", "0:a:0", "-f", "hash", "-hash", "sha256", "-"]);
  const match = /SHA256=([0-9a-f]{64})/.exec(stdout.toString("utf8"));
  if (match === null) throw new Error("ffmpeg did not report an audio digest.");
  return match[1] as string;
}

/** SHA-256 over the first audio stream's compressed packets (what a stream copy preserves). */
export async function audioPacketSha256(file: string): Promise<string> {
  const { stdout } = await runTool("ffmpeg", ["-v", "error", "-i", file, "-map", "0:a:0", "-c", "copy", "-f", "hash", "-hash", "sha256", "-"]);
  const match = /SHA256=([0-9a-f]{64})/.exec(stdout.toString("utf8"));
  if (match === null) throw new Error("ffmpeg did not report an audio packet digest.");
  return match[1] as string;
}

export interface AudioIdentity {
  readonly identical: boolean;
  /** `decoded-samples` for PCM; `compressed-packets` for compressed audio (see specs/music-video-assembly.md). */
  readonly method: "decoded-samples" | "compressed-packets";
  readonly sourceDecodedSha256: string;
  readonly exportDecodedSha256: string;
  readonly sourcePacketSha256: string;
  readonly exportPacketSha256: string;
}

/**
 * Whether the export's audio is the source audio. PCM is compared by decoded samples. Compressed
 * audio is compared by its packets: a container may drop or keep the encoder-delay (priming) skip
 * that the source container declared (an MP3 stream copied into Matroska decodes with extra leading
 * samples while its packets are byte-identical), so the decoded digest alone would reject a lossless copy.
 */
export async function compareAudioIdentity(sourceFile: string, exportFile: string): Promise<AudioIdentity> {
  const [sourceInfo, sourceDecodedSha256, exportDecodedSha256, sourcePacketSha256, exportPacketSha256] = await Promise.all([
    probe(sourceFile),
    decodedAudioSha256(sourceFile),
    decodedAudioSha256(exportFile),
    audioPacketSha256(sourceFile),
    audioPacketSha256(exportFile),
  ]);
  const pcm = (sourceInfo.audioCodec ?? "").startsWith("pcm");
  const method = pcm ? "decoded-samples" : "compressed-packets";
  const identical = pcm ? sourceDecodedSha256 === exportDecodedSha256 : sourcePacketSha256 === exportPacketSha256;
  return { identical, method, sourceDecodedSha256, exportDecodedSha256, sourcePacketSha256, exportPacketSha256 };
}

export interface ProbeInfo {
  readonly durationSec: number;
  readonly audioCodec?: string;
  readonly videoCodec?: string;
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly sampleRate?: number;
  readonly channels?: number;
}

export async function probe(file: string): Promise<ProbeInfo> {
  const { stdout } = await runTool("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file]);
  const data = JSON.parse(stdout.toString("utf8")) as {
    format?: { duration?: string };
    streams?: { codec_type: string; codec_name?: string; width?: number; height?: number; r_frame_rate?: string; sample_rate?: string; channels?: number; duration?: string }[];
  };
  const audio = data.streams?.find((s) => s.codec_type === "audio");
  const video = data.streams?.find((s) => s.codec_type === "video");
  const [num, den] = (video?.r_frame_rate ?? "0/1").split("/").map(Number);
  return {
    durationSec: Number(data.format?.duration ?? audio?.duration ?? video?.duration ?? 0),
    ...(audio?.codec_name !== undefined ? { audioCodec: audio.codec_name } : {}),
    ...(video?.codec_name !== undefined ? { videoCodec: video.codec_name } : {}),
    ...(video?.width !== undefined ? { width: video.width, height: video.height } : {}),
    ...(video !== undefined && den ? { fps: (num as number) / den } : {}),
    ...(audio?.sample_rate !== undefined ? { sampleRate: Number(audio.sample_rate) } : {}),
    ...(audio?.channels !== undefined ? { channels: audio.channels } : {}),
  };
}
