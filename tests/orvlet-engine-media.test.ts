// Embeddings and speech from the Orvlet Engine for other Orvlet features (specs/orvlet-engine.md,
// "Embeddings" and "Voice"): the service client against a loopback fake engine (endpoint and token
// per call, multipart upload, answer validation, fail-closed without an engine), the options Main
// hands the engine, and, when ORVLET_ENGINE_TEST_BINARY names a built engine, the real engine
// through Main's process starter. Nothing here records audio or asks macOS for a permission.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  ORVLET_ENGINE_TRANSCRIPTION_MODEL,
  orvletEngineOptionsSchema,
  type OrvletEngineEndpoint,
} from "../packages/shared/src/orvlet-engine.ts";
import {
  createOrvletEngineMediaService,
  OrvletEngineMediaError,
} from "../packages/services/src/model-provider/orvletEngineMedia.ts";
import { buildOrvletEngineOptions } from "../packages/desktop/src/main/orvletEngine.ts";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";

interface Seen {
  method: string;
  path: string;
  authorization: string | undefined;
  contentType: string | undefined;
  body: Buffer;
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** A fake engine: answers like the Swift server and records what it saw. */
async function fakeEngine(
  answer: (seen: Seen) => { status?: number; json?: unknown; body?: Buffer; type?: string },
): Promise<{ server: Server; port: number; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer(async (request, response) => {
    const entry: Seen = {
      method: request.method ?? "",
      path: request.url ?? "",
      authorization: request.headers.authorization,
      contentType: request.headers["content-type"],
      body: await readBody(request),
    };
    seen.push(entry);
    const reply = answer(entry);
    const body = reply.body ?? Buffer.from(JSON.stringify(reply.json ?? {}));
    response.writeHead(reply.status ?? 200, { "Content-Type": reply.type ?? "application/json" });
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as AddressInfo).port, seen };
}

function endpointFor(port: number, token: string, generation = 1): OrvletEngineEndpoint {
  return { baseUrl: `http://127.0.0.1:${port}/v1`, token, generation };
}

const TOKEN = "a".repeat(64);
const MODEL = "sentence-transformers/all-MiniLM-L6-v2";

test("embed resolves the endpoint per call, names the configured encoder and validates the vectors", async () => {
  const engine = await fakeEngine((seen) => {
    if (seen.path === "/v1/models") {
      return { json: { data: [{ id: "chat-model", capabilities: ["chat"] }, { id: MODEL, capabilities: ["embeddings"] }] } };
    }
    const request = JSON.parse(seen.body.toString("utf8")) as { model: string; input: string[] };
    return {
      json: {
        model: request.model,
        data: request.input.map((_text, index) => ({ index, embedding: [index === 0 ? 1 : 0, index === 0 ? 0 : 1] })).reverse(),
        usage: { prompt_tokens: 7, total_tokens: 7 },
      },
    };
  });
  try {
    let resolved = 0;
    const media = createOrvletEngineMediaService({
      endpoint: async () => {
        resolved += 1;
        return endpointFor(engine.port, TOKEN, resolved);
      },
    });
    assert.equal(await media.embeddingModel(), MODEL);
    const result = await media.embed(["first", "second"]);
    assert.deepEqual(result.vectors.map((vector) => Array.from(vector)), [
      [1, 0],
      [0, 1],
    ]);
    assert.equal(result.dimensions, 2);
    assert.equal(result.promptTokens, 7);
    assert.equal(result.model, MODEL);
    // Every HTTP call resolved the endpoint again (a restarted engine has a new port and token).
    assert.equal(resolved, 3);
    assert.ok(engine.seen.every((seen) => seen.authorization === `Bearer ${TOKEN}`));
    const post = engine.seen.find((seen) => seen.path === "/v1/embeddings")!;
    assert.deepEqual(JSON.parse(post.body.toString("utf8")), { model: MODEL, input: ["first", "second"], encoding_format: "float" });
    await assert.rejects(media.embed([]), OrvletEngineMediaError);
  } finally {
    engine.server.close();
  }
});

test("embed says to choose a model when the engine serves none, and surfaces the engine's refusals", async () => {
  const engine = await fakeEngine((seen) =>
    seen.path === "/v1/models"
      ? { json: { data: [{ id: "chat-model", capabilities: ["chat"] }] } }
      : { status: 400, json: { error: { message: "No embedding model is chosen." } } },
  );
  try {
    const media = createOrvletEngineMediaService({ endpoint: async () => endpointFor(engine.port, TOKEN) });
    await assert.rejects(media.embed(["x"]), /Use for embeddings/u);
    assert.equal(await media.embeddingModel(), null);
  } finally {
    engine.server.close();
  }
});

test("transcribe uploads multipart audio with the model and language and reads the transcript", async () => {
  const engine = await fakeEngine(() => ({ json: { text: "hello world", duration: 1.25, language: "en-US", task: "transcribe" } }));
  try {
    const media = createOrvletEngineMediaService({ endpoint: async () => endpointFor(engine.port, TOKEN) });
    const audio = new Uint8Array(Buffer.from("RIFF....WAVE"));
    const result = await media.transcribe({ audio, fileName: "dictation.wav", language: "en-US" });
    assert.deepEqual(result, { text: "hello world", durationSeconds: 1.25, language: "en-US" });
    const seen = engine.seen[0]!;
    assert.equal(seen.path, "/v1/audio/transcriptions");
    assert.match(seen.contentType ?? "", /^multipart\/form-data; boundary=/u);
    const body = seen.body.toString("latin1");
    assert.match(body, new RegExp(`name="model"\\r\\n\\r\\n${ORVLET_ENGINE_TRANSCRIPTION_MODEL}\\r\\n`, "u"));
    assert.match(body, /name="language"\r\n\r\nen-US\r\n/u);
    assert.match(body, /name="file"; filename="dictation.wav"/u);
    assert.ok(body.includes("RIFF....WAVE"));
    await assert.rejects(
      media.transcribe({ audio: new Uint8Array(0), fileName: "empty.wav" }),
      /up to 25 MiB/u,
    );
  } finally {
    engine.server.close();
  }
});

test("alignTranscript sends the supplied transcript and returns strict word timings with mismatches", async () => {
  const engine = await fakeEngine(() => ({
    json: {
      model: ORVLET_ENGINE_TRANSCRIPTION_MODEL,
      text: "Hello, brave world!",
      duration: 2.5,
      language: "en-US",
      words: [
        { text: "Hello,", start: 0.1, end: 0.5 },
        { text: "brave", start: null, end: null },
        { text: "world!", start: 1.1, end: 1.6 },
      ],
      mismatches: { unmatched_transcript_words: ["brave"], extra_recognized_words: ["friend"] },
    },
  }));
  try {
    const media = createOrvletEngineMediaService({ endpoint: async () => endpointFor(engine.port, TOKEN) });
    const result = await media.alignTranscript({
      audio: new Uint8Array(Buffer.from("RIFF....WAVE")),
      fileName: "interview.wav",
      transcript: "Hello, brave world!",
      language: "en-US",
    });
    assert.deepEqual(result, {
      format: "json",
      alignment: {
        model: ORVLET_ENGINE_TRANSCRIPTION_MODEL,
        text: "Hello, brave world!",
        durationSeconds: 2.5,
        language: "en-US",
        words: [
          { text: "Hello,", start: 0.1, end: 0.5 },
          { text: "brave", start: null, end: null },
          { text: "world!", start: 1.1, end: 1.6 },
        ],
        mismatches: { unmatchedTranscriptWords: ["brave"], extraRecognizedWords: ["friend"] },
      },
    });
    const seen = engine.seen[0]!;
    assert.equal(seen.path, "/v1/audio/alignments");
    assert.equal(seen.authorization, `Bearer ${TOKEN}`);
    assert.match(seen.contentType ?? "", /^multipart\/form-data; boundary=/u);
    const body = seen.body.toString("latin1");
    assert.match(body, new RegExp(`name="model"\\r\\n\\r\\n${ORVLET_ENGINE_TRANSCRIPTION_MODEL}\\r\\n`, "u"));
    assert.match(body, /name="transcript"\r\n\r\nHello, brave world!\r\n/u);
    assert.match(body, /name="response_format"\r\n\r\njson\r\n/u);
    assert.match(body, /name="language"\r\n\r\nen-US\r\n/u);
    assert.match(body, /name="file"; filename="interview.wav"/u);
  } finally {
    engine.server.close();
  }
});

test("alignTranscript validates and labels SRT, WebVTT, and TSV exports", async () => {
  const outputs = [
    { format: "srt" as const, type: "application/x-subrip", body: "1\n00:00:00,100 --> 00:00:00,500\nHello\n" },
    { format: "vtt" as const, type: "text/vtt", body: "WEBVTT\n\n00:00:00.100 --> 00:00:00.500\nHello\n" },
    { format: "tsv" as const, type: "text/tab-separated-values", body: "index\tword\tstart_seconds\tend_seconds\n1\tHello\t0.1\t0.5\n" },
  ];
  for (const output of outputs) {
    const engine = await fakeEngine(() => ({ body: Buffer.from(output.body), type: `${output.type}; charset=utf-8` }));
    try {
      const media = createOrvletEngineMediaService({ endpoint: async () => endpointFor(engine.port, TOKEN) });
      const result = await media.alignTranscript({
        audio: new Uint8Array(Buffer.from("RIFF....WAVE")),
        fileName: "interview.wav",
        transcript: "Hello",
        responseFormat: output.format,
      });
      assert.deepEqual(result, { format: output.format, text: output.body });
      assert.match(engine.seen[0]?.body.toString("latin1") ?? "", new RegExp(`name="response_format"\\r\\n\\r\\n${output.format}\\r\\n`, "u"));
    } finally {
      engine.server.close();
    }
  }
});

test("alignTranscript rejects inconsistent word mappings, invalid exports, and oversized input", async () => {
  const invalidAlignment = await fakeEngine(() => ({ json: {
    model: ORVLET_ENGINE_TRANSCRIPTION_MODEL,
    text: "Hello world",
    duration: 1,
    language: "en-US",
    words: [{ text: "Hello", start: null, end: null }, { text: "world", start: 0.5, end: 1.1 }],
    mismatches: { unmatched_transcript_words: [], extra_recognized_words: [] },
  } }));
  const wrongExport = await fakeEngine(() => ({ body: Buffer.from("not webvtt"), type: "text/plain" }));
  try {
    const invalidMedia = createOrvletEngineMediaService({ endpoint: async () => endpointFor(invalidAlignment.port, TOKEN) });
    await assert.rejects(invalidMedia.alignTranscript({
      audio: new Uint8Array(Buffer.from("RIFF....WAVE")),
      fileName: "interview.wav",
      transcript: "Hello world",
    }), /alignment Orvlet cannot read/u);
    const exportMedia = createOrvletEngineMediaService({ endpoint: async () => endpointFor(wrongExport.port, TOKEN) });
    await assert.rejects(exportMedia.alignTranscript({
      audio: new Uint8Array(Buffer.from("RIFF....WAVE")),
      fileName: "interview.wav",
      transcript: "Hello",
      responseFormat: "vtt",
    }), /unexpected format/u);
    await assert.rejects(exportMedia.alignTranscript({ audio: new Uint8Array(), fileName: "empty.wav", transcript: "Hello" }), /up to 25 MiB/u);
    await assert.rejects(exportMedia.alignTranscript({
      audio: new Uint8Array(Buffer.from("RIFF....WAVE")),
      fileName: "interview.wav",
      transcript: "word ".repeat(2_049),
    }), /1–2,048 supplied words/u);
  } finally {
    invalidAlignment.server.close();
    wrongExport.server.close();
  }
});

test("generateImage forwards optional source, mask, and strength fields to the existing route", async () => {
  const engine = await fakeEngine(() => ({ json: {
    model: "stable-diffusion-local",
    data: [{ seed: 7, path: "/local/images/edited.png" }],
    size: "512x512",
    steps: 20,
    timings: { generation_seconds: 1.5 },
  } }));
  try {
    const media = createOrvletEngineMediaService({ endpoint: async () => endpointFor(engine.port, TOKEN) });
    const result = await media.generateImage({
      prompt: "Make the sky blue",
      responseFormat: "url",
      sourcePng: "source-base64",
      maskPng: "mask-base64",
      strength: 0.6,
    });
    assert.equal(result.images[0]?.path, "/local/images/edited.png");
    assert.equal(engine.seen[0]?.path, "/v1/images/generations");
    assert.equal(engine.seen[0]?.authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(JSON.parse(engine.seen[0]!.body.toString("utf8")), {
      prompt: "Make the sky blue",
      response_format: "url",
      image: "source-base64",
      mask: "mask-base64",
      strength: 0.6,
    });
  } finally {
    engine.server.close();
  }
});

test("speech returns WAV bytes and refuses what is not WAV; voices are validated", async () => {
  let wav = true;
  const engine = await fakeEngine((seen) => {
    if (seen.path === "/v1/audio/voices") {
      return { json: { object: "list", data: [{ id: "com.apple.voice.compact.en-US.Samantha", name: "Samantha", language: "en-US", quality: 1 }] } };
    }
    const header = Buffer.alloc(44);
    header.write(wav ? "RIFF" : "OggS", 0, "latin1");
    return { body: Buffer.concat([header, Buffer.alloc(4800)]), type: "audio/wav" };
  });
  try {
    const media = createOrvletEngineMediaService({ endpoint: async () => endpointFor(engine.port, TOKEN) });
    const voices = await media.listVoices();
    assert.equal(voices[0]?.name, "Samantha");
    const audio = await media.synthesize({ text: "Hello", voice: voices[0]!.id, speed: 1.5 });
    assert.equal(Buffer.from(audio.subarray(0, 4)).toString("latin1"), "RIFF");
    const request = JSON.parse(engine.seen.at(-1)!.body.toString("utf8")) as Record<string, unknown>;
    assert.deepEqual(request, {
      model: "apple-speech",
      input: "Hello",
      voice: "com.apple.voice.compact.en-US.Samantha",
      response_format: "wav",
      speed: 1.5,
    });
    wav = false;
    await assert.rejects(media.synthesize({ text: "Hello", voice: "v" }), /cannot play/u);
    await assert.rejects(media.synthesize({ text: "  ", voice: "v" }), OrvletEngineMediaError);
  } finally {
    engine.server.close();
  }
});

test("without an engine (remote and web hosts) every call fails closed; a non-loopback endpoint is refused", async () => {
  const none = createOrvletEngineMediaService({});
  await assert.rejects(none.embed(["x"]), /only in the Orvlet desktop app/u);
  await assert.rejects(none.listVoices(), /only in the Orvlet desktop app/u);
  await assert.rejects(none.alignTranscript({ audio: new Uint8Array([1]), fileName: "audio.wav", transcript: "hello" }), /only in the Orvlet desktop app/u);
  let fetched = false;
  const remote = createOrvletEngineMediaService({
    endpoint: async () => ({ baseUrl: "http://10.0.0.2:8080/v1", token: TOKEN, generation: 1 }),
    fetch: (async () => {
      fetched = true;
      return new Response("{}");
    }) as typeof fetch,
  });
  await assert.rejects(remote.listVoices(), /not a loopback address/u);
  await assert.rejects(remote.alignTranscript({ audio: new Uint8Array([1]), fileName: "audio.wav", transcript: "hello" }), /not a loopback address/u);
  assert.equal(fetched, false);
});

test("alignTranscript passes caller cancellation into the authenticated request", async () => {
  const controller = new AbortController();
  controller.abort();
  let signal: AbortSignal | undefined;
  const media = createOrvletEngineMediaService({
    endpoint: async () => endpointFor(1, TOKEN),
    fetch: (async (_input, init) => {
      signal = init?.signal ?? undefined;
      throw new DOMException("The operation was aborted.", "AbortError");
    }) as typeof fetch,
  });
  await assert.rejects(media.alignTranscript({
    audio: new Uint8Array([1]),
    fileName: "audio.wav",
    transcript: "hello",
    signal: controller.signal,
  }), { name: "AbortError" });
  assert.equal(signal?.aborted, true);
});

test("Main passes the embedding model chosen in settings to the engine", () => {
  const options = buildOrvletEngineOptions({ orvletEmbeddingModel: `  ${MODEL}  ` }, "/data", "/home/me");
  assert.equal(options.embeddingModel, MODEL);
  assert.equal(orvletEngineOptionsSchema.safeParse(options).success, true);
  assert.equal("embeddingModel" in buildOrvletEngineOptions({ orvletEmbeddingModel: "" }, "/data", "/home/me"), false);
  assert.equal("embeddingModel" in buildOrvletEngineOptions({}, "/data", "/home/me"), false);
});

// ── The real engine (only when a built engine is named) ──

const engineBinary = process.env.ORVLET_ENGINE_TEST_BINARY;
const embedderHome = process.env.ORVLET_ENGINE_TEST_EMBEDDER_HOME;

test(
  "the built engine speaks with an Apple voice and embeds with the encoder chosen in settings",
  { skip: engineBinary ? false : "set ORVLET_ENGINE_TEST_BINARY to a built orvlet-engine" },
  async () => {
    const token = randomBytes(32).toString("hex");
    const engine = await startOrvletEngineProcess({
      executablePath: engineBinary!,
      token,
      engineOptions: {
        idleUnloadSeconds: 60,
        promptReuse: true,
        ...(embedderHome ? { home: embedderHome, embeddingModel: MODEL } : {}),
      },
      logger: { info() {}, warn() {} },
    });
    try {
      assert.ok(engine.capabilities.includes("speech"));
      assert.ok(engine.capabilities.includes("transcription"));
      const media = createOrvletEngineMediaService({
        endpoint: async () => ({ baseUrl: `http://127.0.0.1:${engine.port}/v1`, token, generation: 1 }),
      });
      const voices = await media.listVoices();
      const voice = voices.find((entry) => entry.language === "en-US") ?? voices[0];
      assert.ok(voice, "no Apple voice is installed");
      const audio = await media.synthesize({ text: "Orvlet reads this aloud.", voice: voice.id });
      assert.equal(Buffer.from(audio.subarray(0, 4)).toString("latin1"), "RIFF");
      assert.ok(audio.byteLength > 24_000, `speech has ${audio.byteLength} bytes`);
      if (embedderHome) {
        assert.equal(await media.embeddingModel(), MODEL);
        const result = await media.embed(["The cat sat on the mat.", "A cat was sitting on a rug.", "Invoices are due monthly."]);
        assert.equal(result.dimensions, 384);
        const dot = (a: readonly number[], b: readonly number[]) => a.reduce((sum, value, index) => sum + value * b[index]!, 0);
        assert.ok(dot(result.vectors[0]!, result.vectors[1]!) > dot(result.vectors[0]!, result.vectors[2]!));
        // configure without the setting: the engine refuses embeddings again (no request can re-enable them).
        await engine.request("configure", { options: { idleUnloadSeconds: 60, promptReuse: true, home: embedderHome } });
        await assert.rejects(media.embed(["x"]), /Use for embeddings/u);
      }
    } finally {
      await engine.stop();
    }
  },
);
