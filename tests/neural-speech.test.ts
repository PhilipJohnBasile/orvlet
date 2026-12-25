// Neural speech (specs/neural-voice-synthesis.md): settings and IPC contracts, the voice selection
// Read aloud and voice mode share, the media service against a loopback fake engine, and (when a
// fresh debug engine build exists) the real engine process with an isolated state folder: the
// state route, the unavailable-model refusal without network, and a stub model that fails to load.
// No model is downloaded and no real neural model is claimed.
// Run with: node --import tsx --test tests/neural-speech.test.ts
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  engineSpeechIpcRequestSchema,
  engineSpeechRequestSchema,
  neuralSpeechInstallRequestSchema,
  neuralSpeechStatusSchema,
} from "../packages/shared/src/index.ts";
import { appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";
import { createOrvletEngineMediaService, OrvletEngineMediaError } from "../packages/services/src/model-provider/orvletEngineMedia.ts";
import { engineSpeechRequest, engineSpeechSelection } from "../packages/ui/src/v4/engineSpeechSelection.ts";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";
import { freshEngineBinary } from "./support/engineBinary.ts";

const TOKEN = "cd".repeat(32);
const REQUEST_ID = "11111111-1111-4111-8111-111111111111";

async function body(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function wireStatus(state: string, extra: Record<string, unknown> = {}) {
  return {
    model: "qwen3-tts-1.7b",
    name: "Qwen3-TTS 1.7B",
    expected_bytes: 2_200_000_000,
    state,
    license_details: {
      category: "unknown",
      requiresAcceptance: true,
      summary: "The model card states no license, so you may not have the right to use this model.",
    },
    upstream_repository: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice",
    upstream_license: "apache-2.0",
    voices: [{ id: "ryan", name: "Ryan", language: "English", description: "Dynamic male voice." }],
    emotions: ["neutral", "calm", "friendly", "excited", "serious"],
    languages: ["english"],
    ...extra,
  };
}

test("settings keep the Apple path by default and drop invalid neural values", () => {
  const empty = appSettingsSchema.parse({});
  assert.equal(empty.readAloudVoiceSource, undefined);
  assert.equal(empty.readAloudNeuralVoice, undefined);
  const chosen = appSettingsSchema.parse({ readAloudVoiceSource: "neural", readAloudNeuralVoice: "serena", readAloudNeuralEmotion: "calm" });
  assert.equal(chosen.readAloudVoiceSource, "neural");
  assert.equal(chosen.readAloudNeuralVoice, "serena");
  assert.equal(chosen.readAloudNeuralEmotion, "calm");
  const invalid = appSettingsSchema.parse({
    readAloudVoiceSource: "cloud",
    readAloudNeuralVoice: "com.apple.voice.compact.en-US.Samantha",
    readAloudNeuralEmotion: "angry",
    readAloudEngineVoice: "com.apple.voice.compact.en-US.Samantha",
  });
  assert.equal(invalid.readAloudVoiceSource, undefined);
  assert.equal(invalid.readAloudNeuralVoice, undefined);
  assert.equal(invalid.readAloudNeuralEmotion, undefined);
  assert.equal(invalid.readAloudEngineVoice, "com.apple.voice.compact.en-US.Samantha", "the Apple voice preference is untouched");
});

test("the IPC request takes a neural voice and emotion only with the neural model", () => {
  assert.equal(engineSpeechRequestSchema.safeParse({ text: "Hi", voice: "ryan", model: "qwen3-tts-1.7b", emotion: "calm" }).success, true);
  assert.equal(engineSpeechRequestSchema.safeParse({ text: "Hi", voice: "com.apple.x", model: "qwen3-tts-1.7b" }).success, false);
  assert.equal(engineSpeechRequestSchema.safeParse({ text: "Hi", voice: "ryan", model: "qwen3-tts-1.7b", emotion: "angry" }).success, false);
  assert.equal(engineSpeechRequestSchema.safeParse({ text: "Hi", voice: "v", emotion: "calm" }).success, false);
  assert.equal(engineSpeechRequestSchema.safeParse({ text: "Hi", voice: "v", model: "apple-speech", emotion: "neutral" }).success, true);
  assert.equal(engineSpeechRequestSchema.safeParse({ text: "Hi", voice: "v", model: "other" }).success, false);
  assert.equal(
    engineSpeechIpcRequestSchema.safeParse({ text: "Hi", voice: "aiden", model: "qwen3-tts-1.7b", requestId: REQUEST_ID }).success,
    true,
  );
  assert.equal(
    engineSpeechIpcRequestSchema.safeParse({ text: "Hi", voice: "v", model: "qwen3-tts-1.7b", requestId: REQUEST_ID }).success,
    false,
  );
});

test("the install IPC request carries only a bounded licence acceptance", () => {
  assert.deepEqual(neuralSpeechInstallRequestSchema.parse({}), {});
  assert.deepEqual(neuralSpeechInstallRequestSchema.parse({ acceptLicense: "none" }), { acceptLicense: "none" });
  assert.equal(neuralSpeechInstallRequestSchema.safeParse({ acceptLicense: "" }).success, false);
  assert.equal(neuralSpeechInstallRequestSchema.safeParse({ acceptLicense: 3 }).success, false);
  assert.equal(neuralSpeechInstallRequestSchema.safeParse({ accept: true }).success, false);
});

test("Read aloud and voice mode resolve the same voice choice", () => {
  assert.equal(engineSpeechSelection(null), null);
  assert.equal(engineSpeechSelection({}), null);
  assert.deepEqual(engineSpeechSelection({ readAloudEngineVoice: "com.apple.v", readAloudEnginePitch: 3 }), { voice: "com.apple.v", pitch: 3 });
  // Choosing the neural voice wins over a saved Apple voice, which stays saved.
  const neural = engineSpeechSelection({
    readAloudVoiceSource: "neural",
    readAloudEngineVoice: "com.apple.v",
    readAloudNeuralEmotion: "excited",
    readAloudEnginePitch: -2,
  });
  assert.deepEqual(neural, { model: "qwen3-tts-1.7b", voice: "ryan", emotion: "excited", pitch: -2 });
  assert.deepEqual(engineSpeechSelection({ readAloudVoiceSource: "neural", readAloudNeuralVoice: "vivian", readAloudNeuralEmotion: "neutral" }), {
    model: "qwen3-tts-1.7b",
    voice: "vivian",
  });
  assert.deepEqual(engineSpeechSelection({ readAloudVoiceSource: "system", readAloudNeuralVoice: "vivian" }), null);
  const request = engineSpeechRequest(neural!, "Hello.", 1.25);
  assert.deepEqual(request, { text: "Hello.", voice: "ryan", speed: 1.25, pitch: -2, model: "qwen3-tts-1.7b", emotion: "excited" });
  assert.equal(engineSpeechRequestSchema.safeParse(request).success, true);
});

test("the media service drives the neural routes and sends the neural request", async () => {
  const seen: Array<{ method: string; url: string; body: string; auth: string | undefined }> = [];
  let state = "not_installed";
  const server = createServer(async (request, response) => {
    const text = await body(request);
    seen.push({ method: request.method ?? "", url: request.url ?? "", body: text, auth: request.headers.authorization });
    const json = (status: number, value: unknown) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(value));
    };
    if (request.url === "/v1/audio/neural-speech" && request.method === "GET") return json(200, wireStatus(state));
    if (request.url === "/v1/audio/neural-speech/install") {
      state = "downloading";
      return json(202, wireStatus(state, { received_bytes: 0, total_bytes: 10, files_done: 0, files_total: 2 }));
    }
    if (request.url === "/v1/audio/neural-speech/cancel") {
      state = "not_installed";
      return json(200, wireStatus(state));
    }
    if (request.url === "/v1/audio/neural-speech" && request.method === "DELETE") return json(200, wireStatus("not_installed"));
    if (request.url === "/v1/audio/speech") {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (parsed.model === "qwen3-tts-1.7b" && state !== "installed") {
        return json(400, { error: { message: "The neural speech model is not installed. Download it in Settings → Voice." } });
      }
      const header = Buffer.alloc(44);
      header.write("RIFF", 0, "latin1");
      response.writeHead(200, { "Content-Type": "audio/wav" });
      return response.end(Buffer.concat([header, Buffer.alloc(4800)]));
    }
    json(404, { error: { message: "unknown" } });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    const media = createOrvletEngineMediaService({
      endpoint: async () => ({ baseUrl: `http://127.0.0.1:${port}/v1`, token: TOKEN, generation: 1 }),
    });
    const initial = await media.neuralSpeechStatus();
    assert.equal(initial.state, "not_installed");
    assert.equal(initial.expectedBytes, 2_200_000_000);
    assert.equal(initial.voices[0]?.id, "ryan");
    // The status surfaces the licence the Download action accepts (and the upstream licence).
    assert.equal(initial.licenseDetails?.category, "unknown");
    assert.equal(initial.licenseDetails?.requiresAcceptance, true);
    assert.equal(initial.upstreamRepository, "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice");
    assert.equal(initial.upstreamLicense, "apache-2.0");
    const neural = { text: "Hello", voice: "ryan", model: "qwen3-tts-1.7b" as const, emotion: "calm" as const, pitch: 2, speed: 1.5 };
    await assert.rejects(media.synthesize(neural), (error: unknown) => {
      assert.ok(error instanceof OrvletEngineMediaError);
      assert.match(error.message, /not installed\. Download it in Settings → Voice/u);
      return true;
    });
    // An install call without an acceptance sends no body; only the Download action's call carries one.
    await media.installNeuralSpeech();
    const downloading = await media.installNeuralSpeech("none");
    assert.equal(downloading.state, "downloading");
    assert.equal(downloading.filesTotal, 2);
    const installs = seen.filter((entry) => entry.url === "/v1/audio/neural-speech/install");
    assert.deepEqual(installs.map((entry) => entry.body), ["", JSON.stringify({ acceptLicense: "none" })]);
    assert.equal((await media.cancelNeuralSpeechInstall()).state, "not_installed");
    state = "installed";
    const wav = await media.synthesize(neural);
    assert.equal(Buffer.from(wav.subarray(0, 4)).toString("latin1"), "RIFF");
    await media.synthesize({ text: "Hello", voice: "com.apple.v", emotion: "neutral" });
    await assert.rejects(media.synthesize({ text: "Hello", voice: "com.apple.v", emotion: "calm" }), /Emotion needs the neural voice/u);
    assert.equal((await media.removeNeuralSpeech()).state, "not_installed");
    const speech = seen.filter((entry) => entry.url === "/v1/audio/speech").map((entry) => JSON.parse(entry.body) as Record<string, unknown>);
    assert.deepEqual(speech[1], {
      model: "qwen3-tts-1.7b",
      input: "Hello",
      voice: "ryan",
      response_format: "wav",
      emotion: "calm",
      speed: 1.5,
      pitch: 2,
    });
    assert.equal(speech[2]?.model, "apple-speech");
    assert.equal("emotion" in (speech[2] ?? {}), false, "the Apple path never sends emotion");
    assert.ok(seen.every((entry) => entry.auth === `Bearer ${TOKEN}`));
    assert.deepEqual(
      seen.map((entry) => `${entry.method} ${entry.url}`).filter((entry) => entry.includes("neural-speech")),
      [
        "GET /v1/audio/neural-speech",
        "POST /v1/audio/neural-speech/install",
        "POST /v1/audio/neural-speech/install",
        "POST /v1/audio/neural-speech/cancel",
        "DELETE /v1/audio/neural-speech",
      ],
    );
  } finally {
    server.close();
  }
});

test("the media service refuses an engine answer that does not match the protocol", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ model: "something-else", state: "installed" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    const media = createOrvletEngineMediaService({
      endpoint: async () => ({ baseUrl: `http://127.0.0.1:${port}/v1`, token: TOKEN, generation: 1 }),
    });
    await assert.rejects(media.neuralSpeechStatus(), /neural speech state Orvlet cannot read/u);
  } finally {
    server.close();
  }
});

const binary =
  process.env.ORVLET_ENGINE_TEST_BINARY ?? join(process.cwd(), "packages/desktop/native/orvlet-engine/.build/out/Products/Debug/orvlet-engine");
const available = process.platform === "darwin" && (await freshEngineBinary(binary)) !== null;

test("the real engine reports the model state, refuses without it, and fails closed on a broken model", {
  skip: available ? false : "needs macOS and a fresh engine build",
  timeout: 180_000,
}, async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-engine-neural-"));
  const stateDirectory = join(home, "state");
  const engine = await startOrvletEngineProcess({
    executablePath: binary,
    token: TOKEN,
    engineOptions: { idleUnloadSeconds: 0, promptReuse: false, home, modelsDirectory: join(home, "models"), stateDirectory },
    logger: { info() {}, warn() {} },
    startTimeoutMs: 30_000,
  });
  try {
    const media = createOrvletEngineMediaService({
      endpoint: async () => ({ baseUrl: `http://127.0.0.1:${engine.port}/v1`, token: TOKEN, generation: 1 }),
    });
    const status = await media.neuralSpeechStatus();
    assert.equal(status.state, "not_installed");
    assert.equal(status.voices.length, 9);
    // The real engine surfaces the pinned licence state before any download is attempted.
    assert.equal(status.licenseDetails?.category, "unknown");
    assert.equal(status.licenseDetails?.requiresAcceptance, true);
    assert.equal(status.upstreamRepository, "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice");
    assert.equal(status.upstreamLicense, "apache-2.0");
    const wire = neuralSpeechStatusSchema.parse(
      await (await fetch(`http://127.0.0.1:${engine.port}/v1/audio/neural-speech`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json(),
    );
    assert.deepEqual(wire.emotions, ["neutral", "calm", "friendly", "excited", "serious"]);
    const request = { text: "Hello from the neural voice.", voice: "ryan", model: "qwen3-tts-1.7b" as const, emotion: "friendly" as const };
    await assert.rejects(media.synthesize(request), /not installed\. Download it in Settings → Voice/u);
    const models = (await (await fetch(`http://127.0.0.1:${engine.port}/v1/models`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()) as {
      data: Array<{ id: string }>;
    };
    assert.equal(models.data.some((model) => model.id === "qwen3-tts-1.7b"), false);

    // A stub install whose files validate but are not a Core ML model: TTSKit loading fails and the
    // engine reports it instead of speaking with another voice.
    const installed = join(stateDirectory, "neural-speech", "qwen3-tts-1.7b", "installed");
    const components: Array<[string, string]> = [
      ["text_projector", "W8A16"],
      ["code_embedder", "W16A16"],
      ["multi_code_embedder", "W16A16"],
      ["code_decoder", "W8A16-stateful"],
      ["multi_code_decoder", "W8A16-multifunction"],
      ["speech_decoder", "W8A16-multifunction"],
    ];
    const files: Array<{ path: string; size: number; sha256: null; gitOid: null }> = [];
    for (const [component, variant] of components) {
      const path = `model/qwen3_tts/${component}/12hz-1.7b-customvoice/${variant}/Stub.mlmodelc/coremldata.bin`;
      await mkdir(join(installed, path, ".."), { recursive: true });
      await writeFile(join(installed, path), "not a model");
      files.push({ path, size: 11, sha256: null, gitOid: null });
    }
    await mkdir(join(installed, "tokenizer"), { recursive: true });
    await writeFile(join(installed, "tokenizer", "tokenizer.json"), "{}");
    files.push({ path: "tokenizer/tokenizer.json", size: 2, sha256: null, gitOid: null });
    await writeFile(
      join(installed, "manifest.json"),
      JSON.stringify({
        model: "qwen3-tts-1.7b",
        repository: "argmaxinc/ttskit-coreml",
        revision: "a".repeat(40),
        tokenizerRepository: "Qwen/Qwen3-0.6B",
        tokenizerRevision: "b".repeat(40),
        installedAt: 1,
        files,
      }),
    );
    assert.equal((await media.neuralSpeechStatus()).state, "installed");
    await assert.rejects(media.synthesize(request), /could not be loaded/u);
    // Remove deletes only the model's own folder.
    assert.equal((await media.removeNeuralSpeech()).state, "not_installed");
    await assert.rejects(media.synthesize(request), /not installed/u);
  } finally {
    await engine.stop();
    await rm(home, { recursive: true, force: true });
  }
});
