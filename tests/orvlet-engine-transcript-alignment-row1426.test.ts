import assert from "node:assert/strict";
import test from "node:test";
import { ORVLET_ENGINE_TRANSCRIPTION_MODEL } from "../packages/shared/src/orvlet-engine.ts";
import { alignTranscriptRequest, type OrvletEngineTranscriptAlignmentRequest } from "../packages/services/src/model-provider/orvletEngineTranscriptAlignment.ts";

const request = (transcript = "Hello world"): OrvletEngineTranscriptAlignmentRequest => ({ audio: new Uint8Array([1]), fileName: "local.wav", transcript });
const fail = (message: string) => new Error(message);
const json = (words = [{ text: "Hello", start: 0.1, end: 0.5 }, { text: "world", start: 0.6, end: 1 }]) => ({
  model: ORVLET_ENGINE_TRANSCRIPTION_MODEL, text: "Hello world", duration: 2, language: "en-US", words,
  mismatches: { unmatched_transcript_words: [], extra_recognized_words: [] },
});
const formats = ["srt", "vtt", "tsv"] as const;
const types = { srt: "application/x-subrip", vtt: "text/vtt", tsv: "text/tab-separated-values" };
const exportBody = (format: typeof formats[number], secondWord = "world", secondStart = "00:00:00.600", secondEnd = "00:00:01.000") => {
  if (format === "tsv") return `index\tword\tstart_seconds\tend_seconds\n1\tHello\t0.1\t0.5\n2\t${secondWord}\t${secondStart}\t${secondEnd}\n`;
  const start = format === "srt" ? secondStart.replace(".", ",") : secondStart;
  const end = format === "srt" ? secondEnd.replace(".", ",") : secondEnd;
  return format === "srt" ? `1\n00:00:00,100 --> 00:00:00,500\nHello\n\n2\n${start} --> ${end}\n${secondWord}\n`
    : `WEBVTT\n\n00:00:00.100 --> 00:00:00.500\nHello\n\n${start} --> ${end}\n${secondWord}\n`;
};
const response = (format: typeof formats[number], body: string) => new Response(body, { headers: { "content-type": types[format] } });

test("alignment JSON cannot substitute, reorder or omit supplied words", async () => {
  for (const words of [
    [{ text: "Other", start: 0.1, end: 0.5 }, { text: "world", start: 0.6, end: 1 }],
    [{ text: "world", start: 0.1, end: 0.5 }, { text: "Hello", start: 0.6, end: 1 }],
    [{ text: "Hello", start: 0.1, end: 0.5 }],
  ]) await assert.rejects(alignTranscriptRequest(request(), async () => Response.json(json(words)), fail), /alignment Orvlet cannot read/u);
});

test("all export formats validate every cue, preserving valid bytes", async () => {
  for (const format of formats) {
    const body = format === "tsv" ? exportBody(format, "world", "0.6", "1.0") : exportBody(format);
    let supplied: FormData | undefined;
    const result = await alignTranscriptRequest({ ...request(), responseFormat: format }, async (path, init) => {
      assert.equal(path, "/audio/alignments"); supplied = init.body as FormData; return response(format, body);
    }, fail);
    assert.deepEqual(result, { format, text: body });
    assert.equal(supplied!.get("response_format"), format, "reuse one native format request");
    for (const invalid of [
      format === "tsv" ? exportBody(format, "unrelated", "0.6", "1") : exportBody(format, "unrelated"),
      format === "tsv" ? exportBody(format, "world", "0.05", "0.1") : exportBody(format, "world", "00:00:00.050", "00:00:00.100"),
      format === "tsv" ? exportBody(format, "world", "0.6", "601") : exportBody(format, "world", "00:00:00.600", "00:10:01.000"),
      format === "tsv" ? exportBody(format, "world", "NaN", "1") : exportBody(format, "world", "00:00:99.000", "00:01:40.000"),
      format === "tsv" ? exportBody(format, "world", "1", "1") : exportBody(format, "world", "00:00:01.000", "00:00:01.000"),
    ]) await assert.rejects(alignTranscriptRequest({ ...request(), responseFormat: format }, async () => response(format, invalid), fail), /timestamp export Orvlet cannot read/u);
  }
});

test("exports reject header-only data, missing cues and surplus cues", async () => {
  for (const format of formats) {
    const header = format === "vtt" ? "WEBVTT\n\n" : format === "tsv" ? "index\tword\tstart_seconds\tend_seconds\n" : "1\n00:00:00,100 --> 00:00:00,500\nHello\n";
    await assert.rejects(alignTranscriptRequest({ ...request(), responseFormat: format }, async () => response(format, header), fail), /timestamp export Orvlet cannot read/u);
    const body = format === "tsv" ? exportBody(format, "world", "0.6", "1") : exportBody(format);
    await assert.rejects(alignTranscriptRequest({ ...request("Hello"), responseFormat: format }, async () => response(format, body), fail), /timestamp export Orvlet cannot read/u);
  }
});

test("supplied punctuation and Unicode words follow the native grouping without rewriting", async () => {
  const transcript = '“  Héllo , 世界 !';
  const value = { ...json(), text: transcript, words: [{ text: '“Héllo,', start: 0.1, end: 0.5 }, { text: "世界!", start: 0.6, end: 1 }] };
  const result = await alignTranscriptRequest(request(transcript), async () => Response.json(value), fail);
  assert.equal(result.format, "json");
  if (result.format === "json") assert.equal(result.alignment.text, transcript);
  const body = 'index\tword\tstart_seconds\tend_seconds\n1\t"""Hello"""\t0.1\t0.5\n';
  assert.deepEqual(await alignTranscriptRequest({ ...request('"Hello"'), responseFormat: "tsv" }, async () => response("tsv", body), fail), { format: "tsv", text: body });
});

test("JSON bounds and mismatch metadata remain fail closed", async () => {
  for (const value of [
    { ...json(), words: [{ text: "Hello", start: 0.8, end: 1.2 }, { text: "world", start: 0.5, end: 1 }] },
    { ...json(), words: [{ text: "Hello", start: 0.1, end: 0.5 }, { text: "world", start: 0.6, end: 3 }] },
    { ...json(), words: [{ text: "Hello", start: null, end: null }, { text: "world", start: 0.6, end: 1 }] },
  ]) await assert.rejects(alignTranscriptRequest(request(), async () => Response.json(value), fail), /alignment Orvlet cannot read/u);
});

test("Stop during a pending body read cancels the reader and rejects without partial output", async () => {
  const controller = new AbortController();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({ start(next) { stream = next; }, cancel() { cancelled = true; } });
  const pending = alignTranscriptRequest({ ...request(), signal: controller.signal }, async () => new Response(body, { headers: { "content-type": "application/json" } }), fail);
  const outcome = pending.then(() => "accepted", (error: unknown) => error);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  controller.abort();
  const result = await Promise.race([outcome, new Promise<string>((resolve) => setTimeout(() => resolve("still-reading"), 100))]);
  if (!cancelled) { stream.enqueue(new TextEncoder().encode(JSON.stringify(json()))); stream.close(); }
  await outcome;
  assert.equal(cancelled, true);
  assert.ok(result instanceof DOMException && result.name === "AbortError", "Stop returns cancellation instead of waiting for audio output");
});

test("a pre-aborted alignment accepts no output and preserves the cancellation reason", async () => {
  const controller = new AbortController(); const reason = new Error("Synthetic user stop"); controller.abort(reason);
  let calls = 0;
  await assert.rejects(alignTranscriptRequest({ ...request(), signal: controller.signal }, async () => { calls++; return Response.json(json()); }, fail), (error: unknown) => error === reason);
  assert.equal(calls, 1, "the existing call contract receives the already-aborted signal");
});

test("Stop between headers and body admission discards the response stream", async () => {
  const controller = new AbortController(); const reason = new Error("Stopped after headers");
  let cancelled = false; let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(next) { stream = next; }, cancel() { cancelled = true; } });
  const pending = alignTranscriptRequest({ ...request(), signal: controller.signal }, async () => {
    controller.abort(reason); return new Response(body, { headers: { "content-type": "application/json" } });
  }, fail);
  const outcome = pending.then(() => "accepted", (error: unknown) => error);
  const result = await Promise.race([outcome, new Promise<string>((resolve) => setTimeout(() => resolve("still-reading"), 100))]);
  if (!cancelled) { stream.enqueue(new TextEncoder().encode(JSON.stringify(json()))); stream.close(); }
  await outcome;
  assert.equal(result, reason); assert.equal(cancelled, true);
});

test("enclosed alphabetic symbols attach as punctuation in every native format", async () => {
  const transcript = "Hello Ⓐ world";
  const value = { ...json(), text: transcript, words: [{ text: "HelloⒶ", start: 0.1, end: 0.5 }, { text: "world", start: 0.6, end: 1 }] };
  const aligned = await alignTranscriptRequest(request(transcript), async () => Response.json(value), fail);
  assert.equal(aligned.format, "json");
  for (const format of formats) {
    const body = (format === "tsv" ? exportBody(format, "world", "0.6", "1.0") : exportBody(format)).replace("Hello", "HelloⒶ");
    assert.deepEqual(await alignTranscriptRequest({ ...request(transcript), responseFormat: format }, async () => response(format, body), fail), { format, text: body });
  }
});
