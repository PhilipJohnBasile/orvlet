// Vocal stem for lyric alignment (specs/music-video-assembly.md "Lyric alignment", "Vocal stem").
// Forced alignment listens for the supplied words; over a full mix the drums, bass and brass mask
// them, so the track is first separated with the local Mel-Band RoFormer route of `orvlet audio`
// (the same embedded helper, the same offline Python process) and the windows are cut from the
// vocal estimate. The source audio is never changed; the stem is written next to the project and
// recorded with its hash, the helper hash and the weights hash.
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AUDIO_HELPER_SOURCE } from "../audio/helper-source.js";
import { AUDIO_ROUTES, runHelper } from "../audio/routes.js";
import { runTool } from "./ffmpeg.js";

export const VOCAL_STEM_ROUTE = "mlx-mel-roformer";

export interface VocalStemRecord {
  readonly route: typeof VOCAL_STEM_ROUTE;
  readonly model: string;
  readonly weightsSha256: string;
  readonly helperSha256: string;
  readonly file: string;
  readonly sha256: string;
  readonly chunks: number;
  readonly seconds: number;
  readonly limits: string;
}

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

async function present(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Separates the vocal estimate of `audioFile` into `outFile` (16-bit 44.1 kHz stereo WAV).
 * Throws with the helper's message when the model directory, Python or helper fail; nothing is
 * written to `outFile` unless the helper finished and returned the expected length.
 */
export async function separateVocalStem(input: {
  readonly audioFile: string;
  readonly outFile: string;
  readonly python: string;
  readonly modelDir: string;
  readonly signal?: AbortSignal;
}): Promise<VocalStemRecord> {
  const route = AUDIO_ROUTES.find((candidate) => candidate.id === VOCAL_STEM_ROUTE);
  if (route === undefined) throw new Error("The vocal separation route is missing from this build.");
  const weights = join(input.modelDir, "model.safetensors");
  if (!(await present(weights)) || !(await present(join(input.modelDir, "config.json")))) {
    throw new Error(`The vocal separation model directory needs config.json and model.safetensors: ${input.modelDir}`);
  }
  const work = await mkdtemp(join(tmpdir(), "orvlet-mv-vocals-"));
  const started = Date.now();
  try {
    const helper = join(work, "helper.py");
    await writeFile(helper, AUDIO_HELPER_SOURCE);
    const raw = join(work, "input.f32");
    const out = join(work, "output.f32");
    await runTool("ffmpeg", ["-v", "error", "-y", "-i", input.audioFile, "-vn", "-ac", String(route.modelChannels), "-ar", String(route.modelRate), "-f", "f32le", "-acodec", "pcm_f32le", raw]);
    const inputBytes = (await stat(raw)).size;
    let weightsSha256 = "";
    let chunks = 0;
    const run = await runHelper({
      python: input.python,
      args: [helper, "--task", "separate", "--model-dir", input.modelDir, "--weights", weights, "--input", raw, "--output", out, "--channels", String(route.modelChannels)],
      signal: input.signal ?? new AbortController().signal,
      onEvent: (event) => {
        if (event.event === "start") weightsSha256 = String(event.weightsSha256 ?? "");
        if (event.event === "chunk") chunks += 1;
      },
    });
    if (run.cancelled) throw new Error("Vocal separation was cancelled; nothing was written.");
    const outputBytes = (await stat(out).catch(() => ({ size: -1 }))).size;
    if (outputBytes !== inputBytes) throw new Error(`The separation helper returned ${outputBytes} bytes; expected ${inputBytes}. Nothing was written.`);
    await mkdir(dirname(input.outFile), { recursive: true });
    await runTool("ffmpeg", ["-v", "error", "-y", "-f", "f32le", "-ar", String(route.modelRate), "-ac", String(route.modelChannels), "-i", out, "-c:a", "pcm_s16le", input.outFile]);
    return {
      route: VOCAL_STEM_ROUTE,
      model: route.modelLabel,
      weightsSha256,
      helperSha256: sha256(Buffer.from(AUDIO_HELPER_SOURCE)),
      file: input.outFile,
      sha256: sha256(await readFile(input.outFile)),
      chunks,
      seconds: Number(((Date.now() - started) / 1000).toFixed(2)),
      limits: route.limits,
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
