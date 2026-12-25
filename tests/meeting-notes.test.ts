// Run with: pnpm exec tsx --test tests/meeting-notes.test.ts
// Meeting notes from a recording (specs/meeting-notes.md): Main's module with a fake open panel and a
// scripted fake Orvlet Engine on 127.0.0.1 (the real engine media client and a real multipart
// request). No microphone, no real engine, nothing leaves this computer.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOrvletEngineMediaService } from "../packages/services/src/model-provider/orvletEngineMedia.ts";
import { createMeetingNotes, MEETING_AUDIO_MAX_BYTES, MEETING_NOTES_BUSY_MESSAGE } from "../packages/desktop/src/main/meetingNotes.ts";

const TOKEN = "b".repeat(64);

async function fakeEngine(text: string) {
  const requests: Array<{ authorization?: string; body: string }> = [];
  const server: Server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    requests.push({ authorization: request.headers.authorization, body: Buffer.concat(chunks).toString("latin1") });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ text, duration: 754.2, language: "en-US" }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  const media = createOrvletEngineMediaService({ endpoint: async () => ({ baseUrl: `http://127.0.0.1:${port}/v1`, token: TOKEN, generation: 1 }) });
  return { media, requests, close: () => new Promise<void>((done) => server.close(() => done())) };
}

async function scratch(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-meeting-notes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const recording = join(dir, "Weekly sync.m4a");
  await writeFile(recording, Buffer.from("fake m4a audio bytes"));
  return { dir, recording };
}

test("a picked recording is transcribed by the engine on this Mac; discard trashes only it, once", async (t) => {
  const { dir, recording } = await scratch(t);
  const engine = await fakeEngine("  Alice: ship Friday. Bob: I'll write the tests by Thursday.  ");
  t.after(engine.close);
  const trashed: string[] = [];
  const notes = createMeetingNotes({
    pickFile: async () => recording,
    confirm: async () => ({ trash: true }),
    size: async (path) => (await readFile(path)).length,
    readFile: async (path) => new Uint8Array(await readFile(path)),
    transcribe: (request) => engine.media.transcribe(request),
    language: async () => "en-US",
    trash: async (path) => {
      trashed.push(path);
    },
  });
  const result = await notes.transcribe("task-1");
  assert.equal(result.ok, true, JSON.stringify(result));
  const ok = result as Extract<typeof result, { ok: true }>;
  assert.equal(ok.transcript, "Alice: ship Friday. Bob: I'll write the tests by Thursday.");
  assert.equal(ok.fileName, "Weekly sync.m4a");
  assert.equal(ok.durationSeconds, 754.2);
  assert.equal(ok.trashRequested, true);
  // One multipart request to the engine's loopback address with its token, the audio and the language.
  assert.equal(engine.requests.length, 1);
  assert.equal(engine.requests[0]!.authorization, `Bearer ${TOKEN}`);
  assert.match(engine.requests[0]!.body, /name="model"\r\n\r\napple-speech-recognition/u);
  assert.match(engine.requests[0]!.body, /name="language"\r\n\r\nen-US/u);
  assert.match(engine.requests[0]!.body, /fake m4a audio bytes/u);
  assert.doesNotMatch(JSON.stringify(ok), new RegExp(dir.replaceAll("/", "\\/"), "u"), "the path stays in Main");

  assert.deepEqual(await notes.discard(ok.recordingId), { ok: true, trashed: true });
  assert.deepEqual(trashed, [recording]);
  assert.equal((await notes.discard(ok.recordingId)).ok, false, "only once");
  assert.equal((await notes.discard("00000000-0000-4000-8000-000000000000")).ok, false);
  assert.deepEqual((await readdir(dir)).sort(), ["Weekly sync.m4a"], "nothing else was written");
});

test("cancel, wrong types, size limits, empty transcripts and expiry keep the recording", async (t) => {
  const { recording } = await scratch(t);
  const trashed: string[] = [];
  let clock = 1_000;
  const base = {
    size: async () => 20,
    readFile: async () => new Uint8Array([1, 2, 3]),
    transcribe: async () => ({ text: "hello", durationSeconds: 60, language: "en-US" }),
    language: async () => "system",
    trash: async (path: string) => {
      trashed.push(path);
    },
    now: () => clock,
  };
  assert.deepEqual(await createMeetingNotes({ ...base, pickFile: async () => null, confirm: async () => ({ trash: true }) }).transcribe("task-1"), { ok: false, cancelled: true });
  assert.deepEqual(await createMeetingNotes({ ...base, pickFile: async () => recording, confirm: async () => null }).transcribe("task-1"), { ok: false, cancelled: true });
  const wrong = await createMeetingNotes({ ...base, pickFile: async () => "/tmp/notes.txt", confirm: async () => ({ trash: true }) }).transcribe("task-1");
  assert.match((wrong as { message: string }).message, /WAV, MP3, M4A/u);
  const big = await createMeetingNotes({ ...base, size: async () => MEETING_AUDIO_MAX_BYTES + 1, pickFile: async () => recording, confirm: async () => ({ trash: true }) }).transcribe("task-1");
  assert.match((big as { message: string }).message, /larger than 25 MiB/u);
  const silent = await createMeetingNotes({
    ...base,
    transcribe: async () => ({ text: "   ", durationSeconds: 5, language: "en-US" }),
    pickFile: async () => recording,
    confirm: async () => ({ trash: true }),
  }).transcribe("task-1");
  assert.deepEqual(silent, { ok: false, message: "Nothing was recognized in the recording." });
  const failing = await createMeetingNotes({
    ...base,
    transcribe: async () => {
      throw new Error("The Orvlet Engine is not available in this build.");
    },
    pickFile: async () => recording,
    confirm: async () => ({ trash: true }),
  }).transcribe("task-1");
  assert.match((failing as { message: string }).message, /could not be transcribed: The Orvlet Engine is not available/u);

  const keep = createMeetingNotes({ ...base, pickFile: async () => recording, confirm: async () => ({ trash: false }) });
  const kept = (await keep.transcribe("task-1")) as { recordingId: string; trashRequested: boolean };
  assert.equal(kept.trashRequested, false);
  assert.deepEqual(await keep.discard(kept.recordingId), { ok: true, trashed: false });

  const expiring = createMeetingNotes({ ...base, pickFile: async () => recording, confirm: async () => ({ trash: true }) });
  const late = (await expiring.transcribe("task-1")) as { recordingId: string };
  clock += 11 * 60_000;
  assert.equal((await expiring.discard(late.recordingId)).ok, false);
  assert.deepEqual(trashed, [], "nothing was trashed");
});

test("Main claims the task for the whole flow, across windows, until it ends", async (t) => {
  const { recording } = await scratch(t);
  const trashed: string[] = [];
  let clock = 1_000;
  let pick: () => Promise<string | null> = async () => recording;
  let panels = 0;
  const notes = createMeetingNotes({
    pickFile: async () => {
      panels += 1;
      return pick();
    },
    confirm: async () => ({ trash: true }),
    size: async () => 20,
    readFile: async () => new Uint8Array([1, 2, 3]),
    transcribe: async () => ({ text: "hello", durationSeconds: 60, language: "en-US" }),
    language: async () => "system",
    trash: async (path) => {
      trashed.push(path);
    },
    now: () => clock,
  });
  // While the first window's open panel is up, a second window asks for the same task.
  let releasePanel: (path: string | null) => void = () => undefined;
  pick = () => new Promise((resolve) => (releasePanel = resolve));
  const first = notes.transcribe("task-1");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await notes.transcribe("task-1"), { ok: false, message: MEETING_NOTES_BUSY_MESSAGE });
  assert.equal(panels, 1, "the second request shows no panel");
  pick = async () => recording;
  const other = (await notes.transcribe("task-2")) as { ok: boolean; recordingId: string };
  assert.equal(other.ok, true, "another task is not blocked");
  releasePanel(recording);
  const done = (await first) as { ok: boolean; recordingId: string };
  assert.equal(done.ok, true);
  // Transcribed but not yet ended: still claimed.
  assert.deepEqual(await notes.transcribe("task-1"), { ok: false, message: MEETING_NOTES_BUSY_MESSAGE });
  // The pane reports the end with keep (the notes were not started): released, file untouched.
  assert.deepEqual(await notes.discard(done.recordingId, { keep: true }), { ok: true, trashed: false });
  assert.deepEqual(trashed, []);
  const second = (await notes.transcribe("task-1")) as { ok: boolean; recordingId: string };
  assert.equal(second.ok, true);
  // A discard releases the task too.
  assert.deepEqual(await notes.discard(second.recordingId), { ok: true, trashed: true });
  // A cancel inside Main releases it at once.
  pick = async () => null;
  assert.deepEqual(await notes.transcribe("task-1"), { ok: false, cancelled: true });
  pick = async () => recording;
  assert.equal(((await notes.transcribe("task-1")) as { ok: boolean }).ok, true);
  // A flow that never reports its end is released after the recording id's ten minutes.
  assert.deepEqual(await notes.transcribe("task-1"), { ok: false, message: MEETING_NOTES_BUSY_MESSAGE });
  clock += 11 * 60_000;
  assert.equal(((await notes.transcribe("task-1")) as { ok: boolean }).ok, true);
  assert.equal((await notes.discard(other.recordingId, { keep: true })).ok, false, "task-2's id expired meanwhile");
});
