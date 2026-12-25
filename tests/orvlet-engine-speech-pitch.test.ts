// Pitch for Orvlet Engine voices (specs/neural-voice-synthesis.md): the setting and IPC contracts,
// the service request against a loopback fake engine, and (opt-in) the real engine rendering an
// installed Apple voice an octave apart, measured from the returned audio. No neural model is
// involved or claimed; emotion stays refused.
// Real path: ORVLET_ENGINE_TEST_BINARY or a fresh debug build; pnpm exec tsx --test tests/orvlet-engine-speech-pitch.test.ts
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { engineSpeechIpcRequestSchema, engineSpeechRequestSchema } from "../packages/shared/src/index.ts";
import { appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";
import { createOrvletEngineMediaService } from "../packages/services/src/model-provider/orvletEngineMedia.ts";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";
import { freshEngineBinary } from "./support/engineBinary.ts";

const TOKEN = "ab".repeat(32);

async function body(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

test("the pitch setting and speech request are bounded semitones", () => {
  assert.equal(appSettingsSchema.parse({ readAloudEnginePitch: -6 }).readAloudEnginePitch, -6);
  assert.equal(appSettingsSchema.parse({ readAloudEnginePitch: 13 }).readAloudEnginePitch, undefined);
  assert.equal(appSettingsSchema.parse({ readAloudEnginePitch: 1.5 }).readAloudEnginePitch, undefined);
  assert.equal(appSettingsSchema.parse({}).readAloudEnginePitch, undefined);
  assert.equal(engineSpeechRequestSchema.safeParse({ text: "Hi", voice: "v", pitch: 12 }).success, true);
  assert.equal(engineSpeechRequestSchema.safeParse({ text: "Hi", voice: "v", pitch: -12.5 }).success, false);
  assert.equal(engineSpeechRequestSchema.safeParse({ text: "Hi", voice: "v", emotion: "excited" }).success, false);
  assert.equal(
    engineSpeechIpcRequestSchema.safeParse({ text: "Hi", voice: "v", pitch: 3, requestId: "11111111-1111-4111-8111-111111111111" }).success,
    true,
  );
});

test("the service sends pitch only when it is not the voice default", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const server = createServer(async (request, response) => {
    seen.push(JSON.parse(await body(request)) as Record<string, unknown>);
    const header = Buffer.alloc(44);
    header.write("RIFF", 0, "latin1");
    response.writeHead(200, { "Content-Type": "audio/wav" });
    response.end(Buffer.concat([header, Buffer.alloc(4800)]));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    const media = createOrvletEngineMediaService({
      endpoint: async () => ({ baseUrl: `http://127.0.0.1:${port}/v1`, token: TOKEN, generation: 1 }),
    });
    await media.synthesize({ text: "Hello", voice: "v", speed: 1, pitch: -6 });
    await media.synthesize({ text: "Hello", voice: "v", pitch: 0 });
    assert.equal(seen[0]?.pitch, -6);
    assert.equal("pitch" in (seen[1] ?? {}), false);
  } finally {
    server.close();
  }
});

/** Median fundamental frequency (Hz) of voiced 40 ms frames of a 24 kHz mono PCM16 WAV. */
function medianPitch(wav: Uint8Array): number {
  const data = Buffer.from(wav);
  const samples = new Float64Array((data.length - 44) / 2);
  for (let index = 0; index < samples.length; index += 1) samples[index] = data.readInt16LE(44 + index * 2) / 32_768;
  const rate = 24_000;
  const frame = 960;
  const shortest = Math.floor(rate / 500);
  const longest = Math.floor(rate / 60);
  const pitches: number[] = [];
  for (let start = 0; start + frame + longest < samples.length; start += frame) {
    let energy = 0;
    for (let index = 0; index < frame; index += 1) energy += samples[start + index]! ** 2;
    if (energy / frame < 1e-4) continue;
    let bestLag = 0;
    let best = 0;
    for (let lag = shortest; lag <= longest; lag += 1) {
      let sum = 0;
      for (let index = 0; index < frame; index += 1) sum += samples[start + index]! * samples[start + index + lag]!;
      if (sum / energy > best) {
        best = sum / energy;
        bestLag = lag;
      }
    }
    if (best > 0.5 && bestLag > 0) pitches.push(rate / bestLag);
  }
  pitches.sort((a, b) => a - b);
  return pitches[Math.floor(pitches.length / 2)] ?? 0;
}

const binary =
  process.env.ORVLET_ENGINE_TEST_BINARY ?? join(process.cwd(), "packages/desktop/native/orvlet-engine/.build/out/Products/Debug/orvlet-engine");
const available = process.platform === "darwin" && (await freshEngineBinary(binary)) !== null;

test("the real engine raises an installed voice about an octave, lowers it less, and refuses emotion", {
  skip: available ? false : "needs macOS and a fresh engine build",
  timeout: 120_000,
}, async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-engine-pitch-"));
  const engine = await startOrvletEngineProcess({
    executablePath: binary,
    token: TOKEN,
    engineOptions: { idleUnloadSeconds: 0, promptReuse: false, home, modelsDirectory: join(home, "models"), stateDirectory: join(home, "state") },
    logger: { info() {}, warn() {} },
    startTimeoutMs: 30_000,
  });
  try {
    const media = createOrvletEngineMediaService({
      endpoint: async () => ({ baseUrl: `http://127.0.0.1:${engine.port}/v1`, token: TOKEN, generation: 1 }),
    });
    const voices = await media.listVoices();
    const voice = voices.find((entry) => entry.id.includes("Samantha")) ?? voices.find((entry) => entry.language.startsWith("en"));
    assert.ok(voice, "an installed English voice");
    const text = "The weather today is calm and clear, with a light breeze over the water.";
    const pitches: Record<string, number> = {};
    for (const pitch of [-12, 0, 12]) pitches[pitch] = medianPitch(await media.synthesize({ text, voice: voice.id, pitch }));
    console.log(`${voice.id}: -12 st ${Math.round(pitches[-12]!)} Hz, 0 st ${Math.round(pitches[0]!)} Hz, +12 st ${Math.round(pitches[12]!)} Hz`);
    assert.ok(pitches[12]! / pitches[0]! > 1.6, "raised about an octave");
    // Apple's voices lower less than they raise (measured about 13% lower for -12 semitones on the
    // compact Samantha voice); only the direction is required downward.
    assert.ok(pitches[-12]! / pitches[0]! < 0.95, "lowered");
    const response = await fetch(`http://127.0.0.1:${engine.port}/v1/audio/speech`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "apple-speech", input: "Hi.", voice: voice.id, response_format: "wav", emotion: "excited" }),
    });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /does not support emotion/u);
  } finally {
    await engine.stop();
    await rm(home, { recursive: true, force: true });
  }
});
