// Run with: pnpm exec tsx --test packages/services/test/timedCaptionRoutes.row1492.test.ts
// Row 1492 real-route adapters (specs/timed-translated-captions.md, "Real routes"): word grouping
// from aligned words, the engine transcriber's two calls, the per-line model translator and the
// OpenAI-compatible completion request shape. Fakes stand in for the engine and the model here;
// timedCaptions-real.row1492.test.ts runs the real ones.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import {
  CaptionRouteError,
  cleanTranslatedLine,
  createEngineCaptionTranscriber,
  createModelCaptionTranslator,
  createOpenAiCompatibleCompletion,
  segmentAlignedWords,
} from "../src/captions/timedCaptionRoutes.js";

test("aligned words group into captions at sentence ends and long pauses, bounds from timed words only", () => {
  const segments = segmentAlignedWords([
    { text: "Marie", start: 0.61, end: 0.9 },
    { text: "Curie", start: 0.9, end: 1.3 },
    { text: "arrived.", start: 1.3, end: 1.9 },
    { text: "Then", start: 3.1, end: 3.3 },
    { text: "silence", start: 3.3, end: 3.8 },
    { text: "and", start: 5.0, end: 5.2 },
    { text: "more", start: null, end: null },
    { text: "words", start: 5.4, end: 5.9 },
  ]);
  assert.deepEqual(segments, [
    { id: "seg-1", startMs: 610, endMs: 1_900, text: "Marie Curie arrived." },
    { id: "seg-2", startMs: 3_100, endMs: 3_800, text: "Then silence" },
    { id: "seg-3", startMs: 5_000, endMs: 5_900, text: "and more words" },
  ]);
  assert.throws(() => segmentAlignedWords([{ text: "lost.", start: null, end: null }]), CaptionRouteError);
});

test("the engine transcriber transcribes, then aligns that exact transcript with the same Whisper folder", async () => {
  const calls: { kind: string; request: Record<string, unknown> }[] = [];
  const transcribe = createEngineCaptionTranscriber({
    whisperModelPath: "/models/faster-whisper-base",
    media: {
      async transcribe(request) {
        calls.push({ kind: "transcribe", request: { ...request, audio: request.audio.byteLength } });
        return { text: " Hello there. Bye. ", durationSeconds: 3, language: "en" };
      },
      async alignTranscript(request) {
        calls.push({ kind: "align", request: { ...request, audio: request.audio.byteLength } });
        return {
          format: "json" as const,
          alignment: {
            model: "whisper",
            text: request.transcript,
            durationSeconds: 3,
            language: "en",
            words: [
              { text: "Hello", start: 0.2, end: 0.5 },
              { text: "there.", start: 0.5, end: 0.9 },
              { text: "Bye.", start: 2.0, end: 2.4 },
            ],
            mismatches: { unmatchedTranscriptWords: [], extraRecognizedWords: [] },
          },
        };
      },
    },
  });
  const segments = await transcribe({ wav: new Uint8Array(44), sourceLanguage: "en-US" });
  assert.deepEqual(segments.map((segment) => segment.text), ["Hello there.", "Bye."]);
  assert.equal(calls[0]?.request.whisperModelPath, "/models/faster-whisper-base");
  assert.equal(calls[0]?.request.language, "en");
  assert.equal(calls[1]?.request.transcript, "Hello there. Bye.");
  assert.equal(calls[1]?.request.whisperModelPath, "/models/faster-whisper-base");
  assert.equal(calls[1]?.request.responseFormat, "json");
});

test("the translator sends one line with the name/number rule and cleans reasoning and quotes", async () => {
  const seen: { system: string; user: string }[] = [];
  const translate = createModelCaptionTranslator({
    glossary: ["Paris"],
    complete: async (request) => {
      seen.push(request);
      return '<think>hmm</think> "Llegó a Paris en 1891."';
    },
  });
  const text = await translate({ segmentId: "seg-1", text: "She came to Paris in 1891.", sourceLanguage: "en", targetLanguage: "es" });
  assert.equal(text, "Llegó a Paris en 1891.");
  assert.match(seen[0]?.system ?? "", /from en to es/u);
  assert.match(seen[0]?.system ?? "", /Keep these names exactly as written: Paris\./u);
  assert.equal(seen[0]?.user, "She came to Paris in 1891.");
  assert.equal(cleanTranslatedLine("«Bonjour»"), "Bonjour");
  const empty = createModelCaptionTranslator({ complete: async () => "<think>x</think>  " });
  await assert.rejects(empty({ segmentId: "s", text: "x", sourceLanguage: "en", targetLanguage: "fr" }), CaptionRouteError);
});

test("the OpenAI-compatible completion posts a deterministic chat request with the bearer token", async () => {
  let captured: { headers: Record<string, unknown>; body: Record<string, unknown> } | undefined;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    captured = { headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: "Hola." } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const complete = createOpenAiCompatibleCompletion({ baseUrl: `http://127.0.0.1:${port}/v1/`, model: "qwen", token: "tok" });
    assert.equal(await complete({ system: "S", user: "Hello." }), "Hola.");
    assert.equal(captured?.headers.authorization, "Bearer tok");
    assert.equal(captured?.body.model, "qwen");
    assert.equal(captured?.body.temperature, 0);
    assert.deepEqual(captured?.body.messages, [
      { role: "system", content: "S" },
      { role: "user", content: "Hello." },
    ]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
