// `orvlet speak` (row 2664, specs/orvlet-engine.md "Speech"): asks a chat model for a reply, streams
// its text, and reads each sentence aloud as it arrives through the local engine's
// `POST /v1/audio/speech` (PCM, chunked). Audio is played by a local player process; nothing leaves
// the Mac and no audio file is kept unless --out names one.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

export const SPEAK_USAGE = `Usage: orvlet speak [options] <prompt>

  Streams a chat reply from a local OpenAI-compatible endpoint and plays each sentence through the
  Orvlet Engine's speech route as it arrives.

  --base-url <url>       Engine API root (default $ORVLET_ENGINE_URL, e.g. http://127.0.0.1:1234/v1)
  --api-key <key>        Bearer token (default $ORVLET_ENGINE_TOKEN)
  --model <id>           Chat model (default $ORVLET_SPEAK_MODEL)
  --voice <id>           Installed voice (default $ORVLET_SPEAK_VOICE, else the first listed)
  --speech-model <id>    Speech model (default apple-speech)
  --player <path>        Player executable (default ffplay when installed, else afplay)
  --player-arg <arg>     Repeatable extra player argument
  --max-tokens <n>       Reply limit (default 512)
  --out <file.wav>       Also write the played audio to one WAV file
  --no-play              Synthesize without playing (use with --out)
  --json                 Print one JSON result at the end
  --help                 Show this help
`;

interface SpeakOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  voice?: string;
  speechModel: string;
  player?: string;
  playerArgs: string[];
  maxTokens: number;
  out?: string;
  play: boolean;
  json: boolean;
  prompt: string;
}

export interface SpeakContext {
  argv: readonly string[];
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
}

function usageError(message: string): Error {
  return Object.assign(new Error(message), { exitCode: 2 });
}

function readStdin(stdin: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stdin.on("data", (chunk: string | Uint8Array) => chunks.push(Buffer.from(chunk)));
    stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    stdin.on("error", reject);
  });
}

async function options(argv: readonly string[], context: SpeakContext): Promise<SpeakOptions> {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      "base-url": { type: "string" },
      "api-key": { type: "string" },
      model: { type: "string" },
      voice: { type: "string" },
      "speech-model": { type: "string" },
      player: { type: "string" },
      "player-arg": { type: "string", multiple: true },
      "max-tokens": { type: "string" },
      out: { type: "string" },
      "no-play": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (parsed.values.help) throw Object.assign(new Error(SPEAK_USAGE), { exitCode: 0 });
  const baseUrl = (parsed.values["base-url"] ?? context.env.ORVLET_ENGINE_URL ?? "").trim().replace(/\/+$/u, "");
  if (!baseUrl) throw usageError("speak needs --base-url or $ORVLET_ENGINE_URL (the engine's /v1 root).");
  const apiKey = (parsed.values["api-key"] ?? context.env.ORVLET_ENGINE_TOKEN ?? "").trim();
  if (!apiKey) throw usageError("speak needs --api-key or $ORVLET_ENGINE_TOKEN.");
  const model = (parsed.values.model ?? context.env.ORVLET_SPEAK_MODEL ?? "").trim();
  if (!model) throw usageError("speak needs --model or $ORVLET_SPEAK_MODEL (a chat model loaded in the engine).");
  const maxTokens = Number(parsed.values["max-tokens"] ?? "512");
  if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 8192) throw usageError("--max-tokens takes 1 to 8192.");
  let prompt = parsed.positionals.join(" ").trim();
  if (!prompt) {
    if ((context.stdin as { isTTY?: boolean }).isTTY) throw usageError("Give the prompt as arguments or on standard input.");
    prompt = (await readStdin(context.stdin)).trim();
  }
  if (!prompt) throw usageError("Give the prompt as arguments or on standard input.");
  return {
    baseUrl,
    apiKey,
    model,
    ...(parsed.values.voice ? { voice: parsed.values.voice } : context.env.ORVLET_SPEAK_VOICE ? { voice: context.env.ORVLET_SPEAK_VOICE } : {}),
    speechModel: parsed.values["speech-model"] ?? "apple-speech",
    ...(parsed.values.player ? { player: parsed.values.player } : {}),
    playerArgs: parsed.values["player-arg"] ?? [],
    maxTokens,
    ...(parsed.values.out ? { out: parsed.values.out } : {}),
    play: parsed.values["no-play"] !== true,
    json: parsed.values.json === true,
    prompt,
  };
}

function wav(pcm: Uint8Array): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(pcm.byteLength + 36, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24_000, 24);
  header.writeUInt32LE(24_000 * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.byteLength, 40);
  return Buffer.concat([header, Buffer.from(pcm)]);
}

/** Splits off every sentence that can be spoken now; the tail stays for the next text delta. */
export function splitSentences(text: string): { complete: string[]; rest: string } {
  const complete: string[] = [];
  let start = 0;
  for (const match of text.matchAll(/[.!?](?=\s)|\n/gu)) {
    const end = (match.index ?? 0) + match[0].length;
    const piece = text.slice(start, end).trim();
    if (piece) complete.push(piece);
    start = end;
  }
  return { complete, rest: text.slice(start) };
}

async function* chatDeltas(optionsValue: SpeakOptions): AsyncGenerator<string> {
  const response = await fetch(`${optionsValue.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${optionsValue.apiKey}` },
    body: JSON.stringify({
      model: optionsValue.model,
      messages: [{ role: "user", content: optionsValue.prompt }],
      max_tokens: optionsValue.maxTokens,
      stream: true,
    }),
  });
  if (!response.ok || !response.body) {
    throw new Error(`The chat endpoint answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
  }
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") return;
      try {
        const event = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: string } }> };
        const text = event.choices?.[0]?.delta?.content;
        if (typeof text === "string" && text) yield text;
      } catch {
        // A keep-alive or an event this command does not use.
      }
    }
  }
}

function resolvePlayer(optionsValue: SpeakOptions): { file: string; args: string[]; rawPcm: boolean } {
  if (optionsValue.player) return { file: optionsValue.player, args: optionsValue.playerArgs, rawPcm: false };
  if (existsSync("/opt/homebrew/bin/ffplay")) {
    return {
      file: "/opt/homebrew/bin/ffplay",
      args: ["-autoexit", "-nodisp", "-loglevel", "error", "-f", "s16le", "-ar", "24000", "-ch_layout", "mono", "-i", "pipe:0", ...optionsValue.playerArgs],
      rawPcm: true,
    };
  }
  return { file: "/usr/bin/afplay", args: optionsValue.playerArgs, rawPcm: false };
}

async function playSentence(optionsValue: SpeakOptions, voice: string, sentence: string): Promise<Uint8Array> {
  const response = await fetch(`${optionsValue.baseUrl}/audio/speech`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${optionsValue.apiKey}` },
    body: JSON.stringify({
      model: optionsValue.speechModel,
      input: sentence,
      voice,
      response_format: "pcm",
      stream_format: "audio",
    }),
  });
  if (!response.ok || !response.body) {
    throw new Error(`The speech endpoint answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
  }
  const player = optionsValue.play ? resolvePlayer(optionsValue) : null;
  const chunks: Uint8Array[] = [];
  if (!player || !player.rawPcm) {
    // afplay needs a complete file; still read the streamed chunks in order.
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) chunks.push(chunk);
    const pcm = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
    if (player) {
      const dir = await mkdtemp(join(tmpdir(), "orvlet-speak-"));
      const file = join(dir, "sentence.wav");
      try {
        await writeFile(file, wav(pcm));
        await new Promise<void>((resolve, reject) => {
          const child = spawn(player.file, [...player.args, file], { stdio: ["ignore", "inherit", "inherit"] });
          child.on("error", reject);
          child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${player.file} exited ${code}`))));
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    return pcm;
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(player.file, player.args, { stdio: ["pipe", "inherit", "inherit"] });
    const stdin = child.stdin;
    if (!stdin) {
      child.kill("SIGTERM");
      reject(new Error(`${player.file} did not accept audio on standard input.`));
      return;
    }
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${player.file} exited ${code}`))));
    void (async () => {
      try {
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
          chunks.push(chunk);
          if (!stdin.write(chunk)) await new Promise((done) => stdin.once("drain", done));
        }
        stdin.end();
      } catch (error) {
        child.kill("SIGTERM");
        reject(error);
      }
    })();
  });
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

export async function runSpeakCommand(context: SpeakContext): Promise<number> {
  let parsed: SpeakOptions;
  try {
    parsed = await options(context.argv, context);
  } catch (error) {
    const code = (error as { exitCode?: number }).exitCode ?? 1;
    const message = error instanceof Error ? error.message : String(error);
    (code === 0 ? context.stdout : context.stderr).write(`${message}\n`);
    return code;
  }
  try {
    let voice = parsed.voice;
    if (!voice) {
      const voices = await fetch(`${parsed.baseUrl}/audio/voices`, {
        headers: { authorization: `Bearer ${parsed.apiKey}` },
      });
      const list = (await voices.json().catch(() => ({}))) as { data?: Array<{ id?: string }> };
      voice = list.data?.find((entry) => typeof entry.id === "string")?.id;
      if (!voice) throw new Error("No installed speech voice is available; pass --voice.");
    }
    const audio: Uint8Array[] = [];
    let reply = "";
    let pending = "";
    let spoken = 0;
    const speak = async (sentence: string) => {
      audio.push(await playSentence(parsed, voice!, sentence));
      spoken += 1;
    };
    for await (const delta of chatDeltas(parsed)) {
      reply += delta;
      pending += delta;
      const split = splitSentences(pending);
      pending = split.rest;
      for (const sentence of split.complete) await speak(sentence);
    }
    if (pending.trim()) await speak(pending.trim());
    if (parsed.out) {
      const pcm = Buffer.concat(audio.map((chunk) => Buffer.from(chunk)));
      await writeFile(parsed.out, wav(pcm));
    }
    if (parsed.json) {
      context.stdout.write(`${JSON.stringify({ model: parsed.model, voice, sentences: spoken, characters: reply.length, out: parsed.out ?? null })}\n`);
    } else {
      context.stdout.write(`${reply.trim()}\n`);
    }
    return 0;
  } catch (error) {
    context.stderr.write(`speak: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
