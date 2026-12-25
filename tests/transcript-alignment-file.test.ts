// Run with: pnpm exec tsx --test tests/transcript-alignment-file.test.ts
// `/align-transcript` (specs/local-transcript-alignment.md, "Desktop entry point"): Main's module with
// fake panels and a scripted fake Orvlet Engine on 127.0.0.1, through the real engine media client and
// a real multipart request. The recording is speech synthesized on this Mac with `say -o`; no
// microphone, no speech recognition, no real engine, and nothing leaves this computer.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { transcriptAlignmentFileMessage, transcriptAlignmentFileResultSchema } from "../packages/shared/src/transcriptAlignmentFile.ts";
import { createOrvletEngineMediaService } from "../packages/services/src/model-provider/orvletEngineMedia.ts";
import {
  createTranscriptAlignmentFile,
  TRANSCRIPT_ALIGNMENT_BUSY_MESSAGE,
  TRANSCRIPT_FILE_MAX_BYTES,
  type TranscriptAlignmentFilePorts,
} from "../packages/desktop/src/main/transcriptAlignmentFile.ts";

const TOKEN = "c".repeat(64);
const TRANSCRIPT = "The quick brown fox jumps over the lazy dog.\n";
// multipart/form-data sends a string field's line breaks as CRLF; the engine aligns and echoes that.
const SENT_TRANSCRIPT = "The quick brown fox jumps over the lazy dog.\r\n";
const WORDS = ["The", "quick", "brown", "fox", "jumps", "over", "the", "lazy", "dog."];

const hasSay = process.platform === "darwin" && await promisify(execFile)("/usr/bin/which", ["say"]).then(() => true, () => false);

interface EngineCall {
  authorization?: string;
  path?: string;
  fields: Record<string, string>;
  file?: { name: string; bytes: Buffer };
}

type Reply = { status: number; type: string; body: string };

function stamp(seconds: number, separator: string) {
  const ms = Math.round(seconds * 1000);
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}${separator}${pad(ms % 1000, 3)}`;
}

const timings = WORDS.map((_, index) => [0.2 + index * 0.25, 0.4 + index * 0.25] as const);

function reply(format: string, unmatched = false, echoed = SENT_TRANSCRIPT, model = "apple-speech-recognition"): Reply {
  if (format === "srt") {
    return { status: 200, type: "application/x-subrip", body: `${WORDS.map((word, index) => `${index + 1}\n${stamp(timings[index]![0], ",")} --> ${stamp(timings[index]![1], ",")}\n${word}`).join("\n\n")}\n` };
  }
  if (format === "vtt") {
    return { status: 200, type: "text/vtt", body: `WEBVTT\n\n${WORDS.map((word, index) => `${stamp(timings[index]![0], ".")} --> ${stamp(timings[index]![1], ".")}\n${word}`).join("\n\n")}\n` };
  }
  if (format === "tsv") {
    return { status: 200, type: "text/tab-separated-values", body: `index\tword\tstart_seconds\tend_seconds\n${WORDS.map((word, index) => `${index + 1}\t${word}\t${timings[index]![0]}\t${timings[index]![1]}`).join("\n")}\n` };
  }
  const words = WORDS.map((word, index) => unmatched && index === 2
    ? { text: word, start: null, end: null }
    : { text: word, start: timings[index]![0], end: timings[index]![1] });
  return {
    status: 200,
    type: "application/json",
    body: JSON.stringify({
      text: echoed, duration: 3.2, language: "en-US", model, words,
      mismatches: { unmatched_transcript_words: unmatched ? ["brown"] : [], extra_recognized_words: unmatched ? ["crown"] : [] },
    }),
  };
}

async function fakeEngine(answer: (format: string, transcript: string) => Reply) {
  const calls: EngineCall[] = [];
  const server: Server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const form = await new Response(Buffer.concat(chunks), { headers: { "content-type": request.headers["content-type"] ?? "" } }).formData();
    const call: EngineCall = { authorization: request.headers.authorization, path: request.url, fields: {} };
    for (const [key, value] of form.entries()) {
      if (typeof value === "string") call.fields[key] = value;
      else call.file = { name: value.name, bytes: Buffer.from(await value.arrayBuffer()) };
    }
    calls.push(call);
    const result = answer(call.fields.response_format ?? "json", call.fields.transcript ?? "");
    response.writeHead(result.status, { "content-type": result.type });
    response.end(result.body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  const media = createOrvletEngineMediaService({ endpoint: async () => ({ baseUrl: `http://127.0.0.1:${port}/v1`, token: TOKEN, generation: 1 }) });
  return { media, calls, close: () => new Promise<void>((done) => server.close(() => done())) };
}

async function scratch(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-align-transcript-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const audio = join(dir, "Fox reading.wav");
  // Real synthesized speech from a system voice; the engine never sees anything else.
  await promisify(execFile)("/usr/bin/say", ["-o", audio, "--data-format=LEI16@16000", TRANSCRIPT.trim()]);
  const transcript = join(dir, "Fox reading.txt");
  await writeFile(transcript, TRANSCRIPT);
  return { dir, audio, transcript };
}

function ports(base: { audio: string; transcript: string; output: string | null }, engine: { media: ReturnType<typeof createOrvletEngineMediaService> }, overrides: Partial<TranscriptAlignmentFilePorts> = {}) {
  const proposed: string[] = [];
  const written: string[] = [];
  const value: TranscriptAlignmentFilePorts = {
    pickAudio: async () => base.audio,
    pickTranscript: async () => base.transcript,
    pickOutput: async (_audio, defaultName) => {
      proposed.push(defaultName);
      return base.output;
    },
    size: async (path) => (await readFile(path)).length,
    readFile: async (path) => new Uint8Array(await readFile(path)),
    writeFile: async (path, text) => {
      written.push(path);
      await writeFile(path, text);
    },
    align: (request) => engine.media.alignTranscript(request),
    language: async () => "en-US",
    ...overrides,
  };
  return { value, proposed, written };
}

test("synthesized speech, its transcript and the chosen format reach the engine; each export is saved only to the chosen file", { skip: !hasSay && "needs macOS say" }, async (t) => {
  const { dir, audio, transcript } = await scratch(t);
  const engine = await fakeEngine((format) => reply(format));
  t.after(engine.close);
  const audioBytes = await readFile(audio);
  assert.equal(audioBytes.subarray(0, 4).toString("latin1"), "RIFF", "say wrote a real WAV file");
  assert.ok(audioBytes.length > 20_000, "the synthesized sentence has audible length");

  for (const format of ["srt", "vtt", "tsv", "json"] as const) {
    const output = join(dir, `Fox reading.${format}`);
    const flow = ports({ audio, transcript, output }, engine);
    const result = await createTranscriptAlignmentFile(flow.value).align();
    assert.deepEqual(result, { ok: true, outputName: `Fox reading.${format}`, format, words: 9, matchedWords: 9 });
    assert.ok(transcriptAlignmentFileResultSchema.safeParse(result).success, "the preload accepts the result");
    assert.equal(transcriptAlignmentFileMessage(result), `Saved word timings to Fox reading.${format}: 9 of 9 words matched.`);
    assert.deepEqual(flow.proposed, ["Fox reading.srt"]);
    assert.deepEqual(flow.written, [output]);
    const call = engine.calls.at(-1)!;
    assert.equal(call.authorization, `Bearer ${TOKEN}`);
    assert.equal(call.path, "/v1/audio/alignments");
    assert.deepEqual(call.fields, { model: "apple-speech-recognition", transcript: SENT_TRANSCRIPT, response_format: format, language: "en-US" });
    assert.equal(call.file?.name, "Fox reading.wav");
    assert.ok(call.file?.bytes.equals(audioBytes), "the engine received exactly the synthesized audio");
    const saved = await readFile(output, "utf8");
    if (format === "json") {
      const json = JSON.parse(saved) as { text: string; words: Array<{ text: string; start: number | null }>; mismatches: Record<string, string[]> };
      assert.equal(json.text, SENT_TRANSCRIPT, "the JSON keeps the text the engine aligned");
      assert.deepEqual(json.words.map((word) => word.text), WORDS);
      assert.deepEqual(json.mismatches, { unmatched_transcript_words: [], extra_recognized_words: [] });
    } else {
      assert.equal(saved, reply(format).body, "the validated export is written byte for byte");
    }
  }
  assert.equal(engine.calls.length, 4);
  const names = (await readdir(dir)).sort();
  assert.deepEqual(names, ["Fox reading.json", "Fox reading.srt", "Fox reading.tsv", "Fox reading.txt", "Fox reading.vtt", "Fox reading.wav"]);
});

test("JSON keeps unmatched words; a refused or unreadable subtitle export writes nothing", { skip: !hasSay && "needs macOS say" }, async (t) => {
  const { dir, audio, transcript } = await scratch(t);
  let mode: "unmatched" | "refused" | "garbled" = "unmatched";
  const engine = await fakeEngine((format) => {
    if (mode === "refused") {
      return { status: 400, type: "application/json", body: JSON.stringify({ error: { type: "invalid_request_error", message: "Timestamp export needs a complete word match. Request json to inspect unmatched words." } }) };
    }
    if (mode === "garbled") return { status: 200, type: "application/x-subrip", body: "1\nnot a cue\n" };
    return reply(format, true);
  });
  t.after(engine.close);

  const json = join(dir, "partial.json");
  const unmatched = await createTranscriptAlignmentFile(ports({ audio, transcript, output: json }, engine).value).align();
  assert.deepEqual(unmatched, { ok: true, outputName: "partial.json", format: "json", words: 9, matchedWords: 8 });
  assert.equal(transcriptAlignmentFileMessage(unmatched), "Saved word timings to partial.json: 8 of 9 words matched.");
  const saved = JSON.parse(await readFile(json, "utf8")) as { words: Array<{ start: number | null }>; mismatches: Record<string, string[]> };
  assert.equal(saved.words[2]!.start, null, "no timing is invented for an unmatched word");
  assert.deepEqual(saved.mismatches, { unmatched_transcript_words: ["brown"], extra_recognized_words: ["crown"] });

  const lf = await fakeEngine((format) => reply(format, false, TRANSCRIPT));
  t.after(lf.close);
  const mismatched = await createTranscriptAlignmentFile(ports({ audio, transcript, output: join(dir, "lf.json") }, lf).value).align();
  assert.equal(mismatched.ok, false, "an echo that differs from the sent text is refused");

  mode = "refused";
  const srt = join(dir, "refused.srt");
  const refused = await createTranscriptAlignmentFile(ports({ audio, transcript, output: srt }, engine).value).align();
  assert.deepEqual(refused, {
    ok: false,
    message: "The transcript could not be aligned: Timestamp export needs a complete word match. Request json to inspect unmatched words. Save as .json to see which words did not match.",
  });
  mode = "garbled";
  const garbled = await createTranscriptAlignmentFile(ports({ audio, transcript, output: srt }, engine).value).align();
  assert.equal(garbled.ok, false);
  assert.match((garbled as { message: string }).message, /timestamp export Orvlet cannot read/u);
  assert.deepEqual((await readdir(dir)).sort(), ["Fox reading.txt", "Fox reading.wav", "partial.json"], "refusals write nothing");

  const failingWrite = await createTranscriptAlignmentFile(ports({ audio, transcript, output: join(dir, "x.json") }, engine, {
    writeFile: async () => {
      throw new Error("disk full");
    },
  }).value);
  mode = "unmatched";
  assert.deepEqual(await failingWrite.align(), { ok: false, message: "The timings could not be saved: disk full" });
});

test("cancels, bad transcripts, wrong types and an unsupported output never call the engine", { skip: !hasSay && "needs macOS say" }, async (t) => {
  const { dir, audio, transcript } = await scratch(t);
  const engine = await fakeEngine((format) => reply(format));
  t.after(engine.close);
  const output = join(dir, "out.srt");
  const run = (overrides: Partial<TranscriptAlignmentFilePorts>, paths: { audio?: string; transcript?: string; output?: string | null } = {}) =>
    createTranscriptAlignmentFile(ports({ audio: paths.audio ?? audio, transcript: paths.transcript ?? transcript, output: paths.output === undefined ? output : paths.output }, engine, overrides).value).align();

  assert.deepEqual(await run({ pickAudio: async () => null }), { ok: false, cancelled: true });
  assert.deepEqual(await run({ pickTranscript: async () => null }), { ok: false, cancelled: true });
  assert.deepEqual(await run({}, { output: null }), { ok: false, cancelled: true });
  assert.equal(transcriptAlignmentFileMessage({ ok: false, cancelled: true }), null, "a cancel shows nothing");

  const empty = join(dir, "empty.txt");
  await writeFile(empty, " \n\t");
  assert.deepEqual(await run({}, { transcript: empty }), { ok: false, message: "The transcript is empty." });
  const large = join(dir, "large.txt");
  await writeFile(large, "word ".repeat(TRANSCRIPT_FILE_MAX_BYTES / 5 + 1));
  assert.deepEqual(await run({}, { transcript: large }), { ok: false, message: "The transcript must be UTF-8 text of at most 64 KiB." });
  const binary = join(dir, "binary.txt");
  await writeFile(binary, Buffer.from([0xff, 0xfe, 0x00, 0x41]));
  assert.deepEqual(await run({}, { transcript: binary }), { ok: false, message: "The transcript must be UTF-8 text of at most 64 KiB." });
  const pdf = join(dir, "transcript.pdf");
  await writeFile(pdf, "%PDF");
  assert.deepEqual(await run({}, { transcript: pdf }), { ok: false, message: "Choose the transcript as a .txt or .md file." });
  const video = join(dir, "clip.mov");
  await writeFile(video, "fake");
  assert.deepEqual(await run({}, { audio: video }), { ok: false, message: "Choose a WAV, MP3, M4A, AIFF, FLAC or CAF recording." });
  const silent = join(dir, "silent.wav");
  await writeFile(silent, "");
  assert.deepEqual(await run({}, { audio: silent }), { ok: false, message: "The recording is empty." });
  assert.deepEqual(await run({ size: async () => 25 * 1024 * 1024 + 1 }), { ok: false, message: "The recording is larger than 25 MiB; export it at a lower bitrate or split it." });
  assert.deepEqual(await run({}, { output: join(dir, "out.docx") }), { ok: false, message: "Save the timings as .srt, .vtt, .tsv or .json." });
  assert.equal(engine.calls.length, 0, "nothing before the alignment step called the engine");
  assert.ok(!(await readdir(dir)).some((name) => name.startsWith("out.")), "no output was written");

  // The Voice setting `system` sends no language.
  const system = await run({ language: async () => "system" });
  assert.equal(system.ok, true);
  assert.equal(engine.calls.at(-1)!.fields.language, undefined);
});

test("one flow at a time across windows; the second request shows no panel", { skip: !hasSay && "needs macOS say" }, async (t) => {
  const { dir, audio, transcript } = await scratch(t);
  const engine = await fakeEngine((format) => reply(format));
  t.after(engine.close);
  let release!: () => void;
  const gate = new Promise<void>((done) => (release = done));
  let panels = 0;
  const flow = createTranscriptAlignmentFile(ports({ audio, transcript, output: join(dir, "one.srt") }, engine, {
    pickAudio: async () => {
      panels += 1;
      await gate;
      return audio;
    },
  }).value);
  const first = flow.align();
  assert.deepEqual(await flow.align(), { ok: false, message: TRANSCRIPT_ALIGNMENT_BUSY_MESSAGE });
  assert.equal(panels, 1);
  release();
  assert.equal((await first).ok, true);
  assert.equal((await flow.align()).ok, true, "the next flow runs after the first ends");
});

test("with Voice set to local Whisper the flow aligns with that checkpoint and accepts only its echo", { skip: !hasSay && "needs macOS say" }, async (t) => {
  const { dir, audio, transcript } = await scratch(t);
  const checkpoint = "/Users/example/models/faster-whisper-base";
  const engine = await fakeEngine((format) => reply(format, false, SENT_TRANSCRIPT, checkpoint));
  t.after(engine.close);
  const output = join(dir, "Fox reading.json");
  const flow = ports({ audio, transcript, output }, engine, { whisperModelPath: async () => checkpoint });
  const result = await createTranscriptAlignmentFile(flow.value).align();
  assert.deepEqual(result, { ok: true, outputName: "Fox reading.json", format: "json", words: 9, matchedWords: 9 });
  assert.equal(engine.calls.at(-1)!.fields.model, checkpoint, "the engine is asked for Whisper forced alignment");
  assert.equal((JSON.parse(await readFile(output, "utf8")) as { model: string }).model, checkpoint);

  // An answer from another model is not accepted as this checkpoint's alignment.
  const other = await fakeEngine((format) => reply(format));
  t.after(other.close);
  const wrong = join(dir, "wrong.json");
  const refused = await createTranscriptAlignmentFile(ports({ audio, transcript, output: wrong }, other, { whisperModelPath: async () => checkpoint }).value).align();
  assert.equal(refused.ok, false);
  assert.match(String((refused as { message?: string }).message), /cannot read/u);
  assert.equal(existsSync(wrong), false, "nothing is written");

  // Without a checkpoint the flow keeps Apple speech recognition.
  const apple = await createTranscriptAlignmentFile(ports({ audio, transcript, output: join(dir, "apple.json") }, other, { whisperModelPath: async () => undefined }).value).align();
  assert.equal(apple.ok, true);
  assert.equal(other.calls.at(-1)!.fields.model, "apple-speech-recognition");
});
