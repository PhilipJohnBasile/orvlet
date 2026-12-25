// `orvlet music` (specs/local-music-yue2.md): local song generation with YuE2 through audio.cpp, an
// optional small local language model that writes the lyrics first, and a transcribe step that
// produces a reference transcript. Everything runs from local files; nothing is downloaded or uploaded.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { RunContext } from "@orvlet/shared-types";
import type { RunDependencies } from "../cli-types.js";
import { runSpeechCommand } from "../speech/speech-command.js";

export class MusicCommandError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

const YUE2_LICENCE = "CC-BY-NC-4.0 (non-commercial; m-a-p/YuE2-3B). Songs made with it may not be used commercially.";
const SECTION_TAG = /^\[(Intro|Verse|Pre-Chorus|Chorus|Bridge|Outro|Instrumental)[^\]]*\]$/imu;

const USAGE = `Usage:
  orvlet music lyrics --prompt <theme> --llm-gguf <file.gguf> [--llama-completion <exe>] [--out <lyrics.txt>] [--json]
  orvlet music generate --model-dir <YuE2 GGUF folder> --style <tags> (--lyrics-file <file> | --lyrics-prompt <theme> --llm-gguf <file.gguf>)
                        --out <song.wav> [--audiocpp <audiocpp_cli> | --yue-synth <yue-synth>] [--cot off|full] [--seed <n>] [--steps <n>]
                        [--duration <seconds>] [--main-gguf <name>] [--vae-gguf <name>] [--backend metal|cpu] [--json]
  orvlet music transcribe --audio <song.wav> --model-dir <ASR folder> [--route granite-speech5|phonon2|ming3-asr] [--python <exe>] [--json]
Licence: ${YUE2_LICENCE}
Needs a built audio.cpp (--audiocpp or ORVLET_AUDIOCPP) or yue2.cpp (--yue-synth or ORVLET_YUE2_SYNTH) and the
YuE2 GGUF files in --model-dir. Nothing is downloaded.`;

const OPTIONS = {
  prompt: { type: "string" },
  "llm-gguf": { type: "string" },
  "llama-completion": { type: "string" },
  "lyrics-file": { type: "string" },
  "lyrics-prompt": { type: "string" },
  style: { type: "string" },
  "model-dir": { type: "string" },
  audiocpp: { type: "string" },
  "yue-synth": { type: "string" },
  duration: { type: "string" },
  cot: { type: "string" },
  seed: { type: "string" },
  steps: { type: "string" },
  "main-gguf": { type: "string" },
  "vae-gguf": { type: "string" },
  backend: { type: "string" },
  out: { type: "string" },
  audio: { type: "string" },
  route: { type: "string" },
  python: { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>["values"];

function print(ctx: RunContext, text: string): void {
  ctx.stdout.write(`${text}\n`);
}

function need(values: Values, key: keyof typeof OPTIONS): string {
  const value = values[key];
  if (typeof value !== "string" || value.length === 0) throw new MusicCommandError(`--${key} is required.`, 2);
  return value;
}

async function sha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

function exec(command: string, args: readonly string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, [...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-8000)));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new MusicCommandError(`Could not start ${command}: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code: code ?? 1, stdout, stderr });
    });
  });
}

/** Keeps only the lines of a model answer that are section tags or lyric lines, and requires a section tag. */
export function cleanLyrics(raw: string): string {
  const text = raw
    .replace(/<think>[\s\S]*?<\/think>/gu, "")
    .replace(/\[end of text\]/giu, "")
    .trim();
  const lines: string[] = [];
  for (const original of text.split("\n")) {
    const line = original.replace(/\*+/gu, "").trim();
    if (line.length === 0 || line.startsWith("```") || line === "---") continue;
    // "Verse 1", "Verse 2:" and "[Chorus]" all become the bracketed tag YuE2 expects.
    const tag = /^\[?(Intro|Verse|Pre-Chorus|Chorus|Bridge|Outro)\b[^\]\n]{0,24}\]?:?$/iu.exec(line);
    if (tag) lines.push(`[${(tag[1] as string).replace(/^./u, (c) => c.toUpperCase())}]`);
    else if (lines.length > 0) lines.push(line);
  }
  if (!lines.some((line) => SECTION_TAG.test(line))) throw new MusicCommandError("The lyric model did not return section-tagged lyrics ([Verse] / [Chorus]); nothing was used.");
  return lines.join("\n");
}

async function writeLyrics(values: Values, signal: { deps: RunDependencies }): Promise<{ text: string; modelSha256: string }> {
  const gguf = resolve(need(values, "llm-gguf"));
  if (!(await stat(gguf).catch(() => null))?.isFile()) throw new MusicCommandError(`model-missing: ${gguf}`);
  const llama = values["llama-completion"] ?? signal.deps.env?.ORVLET_LLAMA_COMPLETION ?? "llama-completion";
  const theme = values.prompt ?? values["lyrics-prompt"];
  if (!theme) throw new MusicCommandError("--prompt (or --lyrics-prompt) is required.", 2);
  const instruction =
    `Write song lyrics about: ${theme}\n` +
    "Format: two [Verse] blocks and two [Chorus] blocks, each tag on its own line, four short lines per block, no other text.";
  const prompt = `<|im_start|>user\n${instruction} /no_think<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n`;
  const run = await exec(llama, ["-m", gguf, "-p", prompt, "-n", "320", "--temp", "0.8", "--seed", "7", "-no-cnv", "--no-display-prompt", "--simple-io", "-ngl", "99"], 600_000);
  if (run.code !== 0) throw new MusicCommandError(`The lyric model failed (exit ${run.code}): ${run.stderr.slice(-400)}`);
  return { text: cleanLyrics(run.stdout), modelSha256: await sha256(gguf) };
}

async function cmdLyrics(ctx: RunContext, values: Values, deps: RunDependencies): Promise<number> {
  const lyrics = await writeLyrics(values, { deps });
  if (values.out) await writeFile(resolve(values.out), `${lyrics.text}\n`, { flag: "wx" });
  if (values.json) print(ctx, JSON.stringify({ lyrics: lyrics.text, lyricModelSha256: lyrics.modelSha256 }));
  else print(ctx, lyrics.text);
  return 0;
}

/** Lyrics from --lyrics-file or the local lyric model, checked for a section tag. */
async function songLyrics(values: Values, cwd: string, deps: RunDependencies): Promise<{ lyrics: string; lyricModelSha256: string | undefined }> {
  let lyrics: string;
  let lyricModelSha256: string | undefined;
  if (values["lyrics-file"]) lyrics = await readFile(resolve(cwd, values["lyrics-file"]), "utf8");
  else {
    const written = await writeLyrics(values, { deps });
    lyrics = written.text;
    lyricModelSha256 = written.modelSha256;
  }
  if (!SECTION_TAG.test(lyrics.split("\n").find((line) => SECTION_TAG.test(line.trim())) ?? "")) {
    throw new MusicCommandError("The lyrics need at least one section tag such as [Verse] or [Chorus].", 2);
  }
  return { lyrics, lyricModelSha256 };
}

function wavSeconds(wav: Buffer): number {
  const byteRate = wav.readUInt32LE(28);
  let offset = 12;
  while (offset + 8 <= wav.length) {
    const id = wav.toString("ascii", offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    if (id === "data") return byteRate > 0 ? Math.min(size, wav.length - offset - 8) / byteRate : 0;
    offset += 8 + size + (size % 2);
  }
  return 0;
}

// yue2.cpp (MIT, github.com/ServeurpersoCom/yue2.cpp) with the Serveurperso/YuE2-GGUF files (row 2529).
async function generateWithYueSynth(ctx: RunContext, values: Values, cwd: string, deps: RunDependencies, binary: string): Promise<number> {
  const modelDir = resolve(cwd, need(values, "model-dir"));
  const mainGguf = values["main-gguf"] ?? "YuE2-3B-Q8_0.gguf";
  const vaeGguf = values["vae-gguf"] ?? "YuE2-Vae-F32.gguf";
  for (const name of [mainGguf, vaeGguf]) {
    if (!(await stat(join(modelDir, name)).catch(() => null))?.isFile()) throw new MusicCommandError(`model-missing: ${join(modelDir, name)}`);
  }
  const out = resolve(cwd, need(values, "out"));
  if (!out.endsWith(".wav")) throw new MusicCommandError("--out must name a .wav file.", 2);
  if (await stat(out).catch(() => null)) throw new MusicCommandError(`${out} already exists; choose another --out.`);
  const cot = values.cot ?? "full";
  if (cot !== "off" && cot !== "full") throw new MusicCommandError("--cot must be off or full.", 2);
  const duration = values.duration === undefined ? 120 : Number(values.duration);
  if (!Number.isFinite(duration) || duration < 10 || duration > 300) throw new MusicCommandError("--duration must be between 10 and 300 seconds.", 2);
  const seed = values.seed === undefined ? 20261108 : Number(values.seed);
  if (!Number.isInteger(seed) || seed < 0) throw new MusicCommandError("--seed must be a non-negative integer.", 2);
  const { lyrics, lyricModelSha256 } = await songLyrics(values, cwd, deps);
  const part = `${out}.part.wav`;
  const requestFile = `${out}.request.json`;
  await writeFile(requestFile, JSON.stringify({ style: need(values, "style"), lyrics: lyrics.trim(), cot, duration, lm_seed: seed, seed, output_format: "wav16" }));
  const started = Date.now();
  try {
    const run = await exec(binary, ["--model", join(modelDir, mainGguf), "--vae", join(modelDir, vaeGguf), "--request", requestFile, "--out", part], 3_000_000);
    if (run.code !== 0 || !(await stat(part).catch(() => null))?.isFile()) {
      await rm(part, { force: true });
      throw new MusicCommandError(`YuE2 failed (exit ${run.code}): ${run.stderr.slice(-600)}`);
    }
  } finally {
    await rm(requestFile, { force: true });
  }
  await rename(part, out);
  const elapsedSeconds = (Date.now() - started) / 1000;
  const seconds = wavSeconds(await readFile(out));
  const result = {
    out,
    model: "YuE2-3B (m-a-p/YuE2-3B via yue2.cpp GGUF)",
    licence: YUE2_LICENCE,
    mainGguf,
    mainSha256: await sha256(join(modelDir, mainGguf)),
    lyricModelSha256: lyricModelSha256 ?? null,
    lyricsSource: values["lyrics-file"] ? "file" : "local-model",
    seconds,
    elapsedSeconds,
    realTimeFactor: seconds > 0 ? elapsedSeconds / seconds : null,
    outSha256: await sha256(out),
  };
  if (values.json) print(ctx, JSON.stringify(result));
  else print(ctx, `Wrote ${out} (${seconds.toFixed(1)} s, real-time factor ${(result.realTimeFactor ?? 0).toFixed(2)}). Licence: ${YUE2_LICENCE}`);
  return 0;
}

async function cmdGenerate(ctx: RunContext, values: Values, cwd: string, deps: RunDependencies): Promise<number> {
  const env = deps.env ?? process.env;
  const yueSynth = values["yue-synth"] ?? (values.audiocpp === undefined ? env.ORVLET_YUE2_SYNTH : undefined);
  if (yueSynth) return await generateWithYueSynth(ctx, values, cwd, deps, yueSynth);
  const modelDir = resolve(cwd, need(values, "model-dir"));
  const mainGguf = values["main-gguf"] ?? "yue2-3b-q8_0.gguf";
  const vaeGguf = values["vae-gguf"] ?? "yue2-vae-f16.gguf";
  for (const name of [mainGguf, vaeGguf, "sidecars/yue2-model-config.json"]) {
    if (!(await stat(join(modelDir, name)).catch(() => null))?.isFile()) throw new MusicCommandError(`model-missing: ${join(modelDir, name)}`);
  }
  const binary = values.audiocpp ?? env.ORVLET_AUDIOCPP;
  if (!binary) throw new MusicCommandError("Set --audiocpp or ORVLET_AUDIOCPP to a built audiocpp_cli.", 2);
  const out = resolve(cwd, need(values, "out"));
  if (!out.endsWith(".wav")) throw new MusicCommandError("--out must name a .wav file.", 2);
  if (await stat(out).catch(() => null)) throw new MusicCommandError(`${out} already exists; choose another --out.`);
  const cot = values.cot ?? "off";
  if (cot !== "off" && cot !== "full") throw new MusicCommandError("--cot must be off or full.", 2);
  const { lyrics, lyricModelSha256 } = await songLyrics(values, cwd, deps);
  const part = `${out}.part`;
  const started = Date.now();
  const run = await exec(
    binary,
    [
      "--task", "gen", "--family", "yue2", "--model", modelDir, "--backend", values.backend ?? "metal", "--threads", "8",
      "--text", lyrics.trim(),
      "--request-option", `style=${need(values, "style")}`,
      "--request-option", `cot=${cot}`,
      "--request-option", `seed=${values.seed ?? "20261108"}`,
      "--request-option", `num_inference_steps=${values.steps ?? "8"}`,
      "--session-option", `yue2.model_gguf=${mainGguf}`,
      "--session-option", `yue2.vae_gguf=${vaeGguf}`,
      "--out", part,
    ],
    3_000_000,
  );
  if (run.code !== 0 || !(await stat(part).catch(() => null))?.isFile()) {
    await rm(part, { force: true });
    throw new MusicCommandError(`YuE2 failed (exit ${run.code}): ${run.stderr.slice(-600)}`);
  }
  await rename(part, out);
  const elapsedSeconds = (Date.now() - started) / 1000;
  const wav = await readFile(out);
  const byteRate = wav.readUInt32LE(28);
  const seconds = byteRate > 0 ? (wav.length - 44) / byteRate : 0;
  const result = {
    out,
    model: "YuE2-3B (m-a-p/YuE2-3B via audio.cpp GGUF)",
    licence: YUE2_LICENCE,
    mainGguf,
    mainSha256: await sha256(join(modelDir, mainGguf)),
    lyricModelSha256: lyricModelSha256 ?? null,
    lyricsSource: values["lyrics-file"] ? "file" : "local-model",
    seconds,
    elapsedSeconds,
    realTimeFactor: seconds > 0 ? elapsedSeconds / seconds : null,
    outSha256: await sha256(out),
  };
  if (values.json) print(ctx, JSON.stringify(result));
  else print(ctx, `Wrote ${out} (${seconds.toFixed(1)} s, real-time factor ${(result.realTimeFactor ?? 0).toFixed(2)}). Licence: ${YUE2_LICENCE}`);
  return 0;
}

async function cmdTranscribe(ctx: RunContext, values: Values, deps: RunDependencies): Promise<number> {
  const args = ["transcribe", "--route", values.route ?? "granite-speech5", "--model-dir", need(values, "model-dir"), "--audio", need(values, "audio")];
  if (values.python) args.push("--python", values.python);
  if (values.json) args.push("--json");
  return await runSpeechCommand(ctx, args, deps);
}

export async function runMusicCommand(ctx: RunContext, argv: readonly string[], deps: RunDependencies): Promise<number> {
  const cwd = (deps.cwd ?? process.cwd)();
  try {
    const parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true });
    const [subcommand] = parsed.positionals;
    if (parsed.values.help || subcommand === undefined || subcommand === "help") {
      print(ctx, USAGE);
      return 0;
    }
    switch (subcommand) {
      case "lyrics":
        return await cmdLyrics(ctx, parsed.values, deps);
      case "generate":
        return await cmdGenerate(ctx, parsed.values, cwd, deps);
      case "transcribe":
        return await cmdTranscribe(ctx, parsed.values, deps);
      default:
        throw new MusicCommandError(`Unknown music subcommand: ${subcommand}`, 2);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.stderr.write(`${message}\n${error instanceof MusicCommandError && error.exitCode !== 2 ? "" : `\n${USAGE}\n`}`);
    return error instanceof MusicCommandError ? error.exitCode : 2;
  }
}
