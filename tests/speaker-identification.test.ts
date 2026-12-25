// Run with: pnpm exec tsx --test tests/speaker-identification.test.ts
// Settings → Voice → Speaker identification (specs/speakerkit-voiceprint-diarization-v153-row-1190.md,
// "Desktop entry point"): Main's module with a fake open panel and a scripted fake Orvlet Engine on
// 127.0.0.1, through the real engine media client and real multipart requests. The real engine run is
// tests/fixtures/speaker-identification-real-app.row1190.mjs.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOrvletEngineMediaService } from "../packages/services/src/model-provider/orvletEngineMedia.ts";
import {
  createSpeakerIdentification,
  SPEAKER_IDENTIFICATION_BUSY_MESSAGE,
  type SpeakerIdentificationPorts,
} from "../packages/desktop/src/main/speakerIdentification.ts";

const TOKEN = "d".repeat(64);
const DIARIZATION_ID = "diar_5f0c6a52-31a8-4e0e-9a51-3d2ad0f3b7c4";
const VOICEPRINT_ID = "0b9b1b8e-6a4e-4a4f-9f53-8d1c2f2b7a11";

interface EngineCall {
  method: string;
  path: string;
  authorization?: string;
  fields: Record<string, string>;
  json?: unknown;
  file?: { name: string; bytes: Buffer };
}

const speakers = [
  { id: "speaker_0", speaking_seconds: 4, suggestion: { voiceprint_id: VOICEPRINT_ID, name: "Ada", distance: 0.12, maximum_distance: 0.5 }, candidates: [] },
  { id: "speaker_1", speaking_seconds: 5, suggestion: null, candidates: [{ voiceprint_id: VOICEPRINT_ID, distance: 0.71 }] },
];
const turns = [
  { start: 0, end: 4, speaker: "speaker_0" },
  { start: 4, end: 9, speaker: "speaker_1" },
];

async function fakeEngine(options: { hold?: boolean } = {}) {
  const calls: EngineCall[] = [];
  let voiceprints: unknown[] = [];
  const server: Server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const type = request.headers["content-type"] ?? "";
    const call: EngineCall = { method: request.method ?? "GET", path: request.url ?? "", authorization: request.headers.authorization, fields: {} };
    if (type.startsWith("multipart/form-data")) {
      const form = await new Response(body, { headers: { "content-type": type } }).formData();
      for (const [key, value] of form.entries()) {
        if (typeof value === "string") call.fields[key] = value;
        else call.file = { name: value.name, bytes: Buffer.from(await value.arrayBuffer()) };
      }
    } else if (body.length > 0) call.json = JSON.parse(body.toString("utf8"));
    calls.push(call);
    const send = (status: number, value: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    if (options.hold && (call.path === "/v1/audio/diarizations" || call.path === "/v1/audio/transcriptions")) {
      request.socket.on("close", () => calls.push({ method: "CLOSED", path: call.path, fields: {} }));
      return;
    }
    switch (`${call.method} ${call.path}`) {
      case "POST /v1/audio/diarizations":
        return send(200, { object: "audio.diarization", id: DIARIZATION_ID, model: "speakerkit-pyannote", duration: 9, overlap_seconds: 0.5, suggestions_available: true, speakers, segments: turns });
      case "POST /v1/audio/transcriptions":
        return send(200, {
          text: "Good morning. Morning, all.",
          duration: 9,
          language: "en",
          speaker_assignment: call.fields.model?.startsWith("/") ? "speaker_runs" : "word_timings",
          diarization: { id: DIARIZATION_ID, model: "speakerkit-pyannote", speakers, turns, overlap_seconds: 0.5, suggestions_available: true },
          segments: [
            { start: 0, end: 4, speaker: "speaker_0", text: "Good morning." },
            { start: 4, end: 9, speaker: "speaker_1", text: "Morning, all." },
          ],
        });
      case "POST /v1/audio/voiceprints": {
        const profile = { id: VOICEPRINT_ID, name: "Grace", dimension: 256, samples: 1, consent: { person: "Grace", confirmed_at: 1_791_700_000 } };
        voiceprints = [profile];
        return send(201, profile);
      }
      case "GET /v1/audio/voiceprints":
        return send(200, { object: "list", data: voiceprints, readable: true });
      case `DELETE /v1/audio/voiceprints/${VOICEPRINT_ID}`:
        voiceprints = [];
        return send(200, { id: VOICEPRINT_ID, deleted: true });
      case "GET /v1/audio/speaker-diarization":
        return send(200, { model: "speakerkit-pyannote", name: "SpeakerKit speaker diarization (pyannote)", repository: "argmaxinc/speakerkit-coreml", revision: "556fc52a13327837688f02289457cded017802e9", expected_bytes: 12_000_000, state: "not_installed" });
      case "POST /v1/audio/speaker-diarization/install":
        return send(202, { model: "speakerkit-pyannote", name: "SpeakerKit speaker diarization (pyannote)", repository: "argmaxinc/speakerkit-coreml", revision: "556fc52a13327837688f02289457cded017802e9", expected_bytes: 12_000_000, state: "downloading", received_bytes: 0, total_bytes: 0 });
      default:
        return send(404, { error: { type: "invalid_request_error", message: "unknown" } });
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  const media = createOrvletEngineMediaService({ endpoint: async () => ({ baseUrl: `http://127.0.0.1:${port}/v1`, token: TOKEN, generation: 1 }) });
  return { media, calls, close: () => new Promise<void>((done) => server.close(() => done())) };
}

async function recording(t: test.TestContext, name = "Weekly sync.wav") {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-speakers-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, name);
  await writeFile(path, Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(2_000, 3)]));
  return path;
}

function ports(path: string | null, engine: { media: ReturnType<typeof createOrvletEngineMediaService> }, overrides: Partial<SpeakerIdentificationPorts> = {}) {
  const value: SpeakerIdentificationPorts = {
    pickFile: async () => path,
    size: async (file) => (await readFile(file)).length,
    readFile: async (file) => new Uint8Array(await readFile(file)),
    transcription: async () => ({ language: "en-US" }),
    engine: engine.media,
    ...overrides,
  };
  return value;
}

test("speakers only: the picked recording reaches the engine with the token and comes back as speakers", async (t) => {
  const path = await recording(t);
  const engine = await fakeEngine();
  t.after(engine.close);
  const flow = createSpeakerIdentification(ports(path, engine));
  const result = await flow.identify({ transcribe: false, speakers: 2 });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.identification.fileName, "Weekly sync.wav");
  assert.equal(result.identification.transcript, undefined);
  assert.deepEqual(result.identification.speakers[0]?.suggestion, { voiceprintId: VOICEPRINT_ID, name: "Ada", distance: 0.12, maximumDistance: 0.5 });
  assert.equal(result.identification.speakers[1]?.suggestion, null);
  assert.ok(!JSON.stringify(result).includes(path), "the path never reaches the renderer");
  const call = engine.calls[0]!;
  assert.equal(call.authorization, `Bearer ${TOKEN}`);
  assert.equal(call.path, "/v1/audio/diarizations");
  assert.deepEqual(call.fields, { speakers: "2", response_format: "json" });
  assert.ok(call.file?.bytes.equals(await readFile(path)));
});

test("transcribe with speakers: on-device by default, the user's Whisper folder when that is the transcriber", async (t) => {
  const path = await recording(t);
  const engine = await fakeEngine();
  t.after(engine.close);
  const onDevice = await createSpeakerIdentification(ports(path, engine)).identify({ transcribe: true });
  assert.equal(onDevice.ok, true);
  assert.deepEqual(engine.calls[0]!.fields, { model: "apple-speech-recognition", response_format: "verbose_json", diarize: "true", language: "en-US" });
  if (onDevice.ok) assert.equal(onDevice.identification.transcript?.assignment, "word_timings");

  const whisper = await createSpeakerIdentification(
    ports(path, engine, { transcription: async () => ({ language: "system", whisperModelPath: "/Users/me/models/faster-whisper-base" }) }),
  ).identify({ transcribe: true });
  assert.deepEqual(engine.calls[1]!.fields, { model: "/Users/me/models/faster-whisper-base", response_format: "verbose_json", diarize: "true" });
  assert.equal(whisper.ok, true);
  if (!whisper.ok) return;
  assert.equal(whisper.identification.transcript?.assignment, "speaker_runs");
  assert.deepEqual(whisper.identification.transcript?.segments.map((segment) => segment.speaker), ["speaker_0", "speaker_1"]);
});

test("saving needs consent naming the person; delete and list go to the engine", async (t) => {
  const engine = await fakeEngine();
  t.after(engine.close);
  const flow = createSpeakerIdentification(ports(null, engine));
  const noConsent = await flow.saveVoiceprint({ diarizationId: DIARIZATION_ID, speaker: "speaker_1", name: "Grace", consentPerson: "Grace" });
  assert.equal(noConsent.ok, false);
  const otherPerson = await flow.saveVoiceprint({ diarizationId: DIARIZATION_ID, speaker: "speaker_1", name: "Grace", consent: true, consentPerson: "Ada" });
  assert.deepEqual(otherPerson, { ok: false, message: "The person who agreed must be the person the voiceprint is named after." });
  assert.equal(engine.calls.length, 0, "refused before reaching the engine");
  const saved = await flow.saveVoiceprint({ diarizationId: DIARIZATION_ID, speaker: "speaker_1", name: " Grace ", consent: true, consentPerson: "Grace" });
  assert.deepEqual(engine.calls[0]!.json, { diarization_id: DIARIZATION_ID, speaker: "speaker_1", name: "Grace", consent: true, consent_person: "Grace" });
  assert.deepEqual(saved, {
    ok: true,
    saved: { readable: true, voiceprints: [{ id: VOICEPRINT_ID, name: "Grace", consentPerson: "Grace", consentConfirmedAt: 1_791_700_000_000 }] },
  });
  assert.ok(!JSON.stringify(saved).includes("dimension"));
  const deleted = await flow.deleteVoiceprint({ id: VOICEPRINT_ID });
  assert.deepEqual(deleted, { ok: true, saved: { readable: true, voiceprints: [] } });
  assert.equal(engine.calls.at(-2)!.method, "DELETE");
  assert.equal((await flow.deleteVoiceprint({ id: "../x" })).ok, false);
});

test("the model downloads only through install; status is read without downloading", async (t) => {
  const engine = await fakeEngine();
  t.after(engine.close);
  const flow = createSpeakerIdentification(ports(null, engine));
  const status = await flow.status();
  assert.equal(status.ok && status.status.state, "not_installed");
  assert.deepEqual(engine.calls.map((call) => `${call.method} ${call.path}`), ["GET /v1/audio/speaker-diarization"]);
  const install = await flow.install();
  assert.equal(install.ok && install.status.state, "downloading");
  assert.deepEqual(engine.calls.map((call) => `${call.method} ${call.path}`).at(-1), "POST /v1/audio/speaker-diarization/install");
});

test("Stop cancels the running identification and closes the engine request; one runs at a time", async (t) => {
  const path = await recording(t);
  const engine = await fakeEngine({ hold: true });
  t.after(engine.close);
  const flow = createSpeakerIdentification(ports(path, engine));
  const running = flow.identify({ transcribe: false });
  while (!engine.calls.some((call) => call.path === "/v1/audio/diarizations")) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(flow.busy, true);
  assert.deepEqual(await flow.identify({ transcribe: false }), { ok: false, message: SPEAKER_IDENTIFICATION_BUSY_MESSAGE });
  flow.cancel();
  assert.deepEqual(await running, { ok: false, cancelled: true });
  while (!engine.calls.some((call) => call.method === "CLOSED")) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(flow.busy, false);
});

test("a cancelled panel, an unsupported file and an invalid request send nothing", async (t) => {
  const text = await recording(t, "notes.txt");
  const engine = await fakeEngine();
  t.after(engine.close);
  assert.deepEqual(await createSpeakerIdentification(ports(null, engine)).identify({ transcribe: false }), { ok: false, cancelled: true });
  assert.deepEqual(await createSpeakerIdentification(ports(text, engine)).identify({ transcribe: false }), {
    ok: false,
    message: "Choose a WAV, MP3, M4A, AIFF, FLAC or CAF recording.",
  });
  assert.equal((await createSpeakerIdentification(ports(text, engine)).identify({ transcribe: "yes" })).ok, false);
  assert.equal((await createSpeakerIdentification(ports(text, engine)).identify({ transcribe: false, speakers: 0 })).ok, false);
  assert.equal(engine.calls.length, 0);
});

test("formatSpeakerTranscript writes timestamped, speaker-labelled lines and never names unknown speakers (row 1043)", async () => {
  const { formatSpeakerTranscript } = await import("../packages/shared/src/speakerIdentification.ts");
  const base = {
    diarizationId: DIARIZATION_ID,
    fileName: "x.wav",
    durationSeconds: 130,
    overlapSeconds: 0,
    suggestionsAvailable: true,
    speakers: [
      { id: "speaker_0", speakingSeconds: 4, suggestion: { voiceprintId: VOICEPRINT_ID, name: "Ada", distance: 0.12, maximumDistance: 0.5 } },
      { id: "speaker_1", speakingSeconds: 5, suggestion: null },
    ],
    turns: [],
  };
  assert.equal(formatSpeakerTranscript(base), "", "no transcript, no text");
  const text = formatSpeakerTranscript({
    ...base,
    transcript: {
      text: "",
      language: "en",
      assignment: "word_timings",
      segments: [
        { start: 0, end: 4.9, speaker: "speaker_0", text: " Hello. " },
        { start: 65.2, end: null, speaker: "speaker_1", text: "Hi." },
        { start: null, end: null, speaker: null, text: "Untimed." },
      ],
    },
  });
  assert.equal(text, "[00:00-00:04] Speaker 1 (possibly Ada): Hello.\n[01:05] Speaker 2: Hi.\n[--:--] Unassigned: Untimed.");
});
