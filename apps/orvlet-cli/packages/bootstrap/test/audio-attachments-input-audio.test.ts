// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/audio-attachments-input-audio.test.ts
// Audio attachments (specs/orvlet-engine-audio-input.md, "Desktop chat attachments"): a WAV attached to
// a prompt reaches an audio-capable model as an OpenAI `input_audio` part, through the real app, the
// runtime's attachment resolution and media gating, and the real provider adapter; a model without
// audio input gets the text note and no audio. The provider is a scripted loopback server that
// records each request. The WAV is generated in memory; no microphone, no network.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { createOrvletApp } from "../src/app/create-app.ts";
import type { OrvletApp } from "../src/app/types.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { mapAttachmentRefsToTurnAttachments } from "../src/orvlet-protocol-v4/commands/attachment-refs.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

/** A 0.25 s 16 kHz mono PCM16 WAV with a 440 Hz tone. */
function toneWav(): Buffer {
  const samples = 4_000;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF", 0, "latin1");
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write("WAVEfmt ", 8, "latin1");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16_000, 24);
  wav.writeUInt32LE(32_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "latin1");
  wav.writeUInt32LE(samples * 2, 40);
  for (let index = 0; index < samples; index += 1) {
    wav.writeInt16LE(Math.round(8_000 * Math.sin((2 * Math.PI * 440 * index) / 16_000)), 44 + index * 2);
  }
  return wav;
}

const cleanups: Array<() => Promise<void> | void> = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

async function runWithModel(supportsAudio: boolean | undefined) {
  const model: FakeModel = await startFakeModel([{ text: ["Heard it."] }]);
  const home: AcpHome = await createAcpHome(
    model.port,
    undefined,
    supportsAudio === undefined ? {} : { modelProperties: { inputFormat: { supportsAudio } } },
  );
  const runtime = await startProcessProviderRegistryRuntime(home.env);
  const store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
  cleanups.push(async () => {
    store.close();
    runtime.dispose();
    await model.close();
    await home.cleanup();
  });
  const wav = toneWav();
  const wavPath = join(home.workspace, "question.wav");
  await writeFile(wavPath, wav);
  const app = await createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: runtime.runtime.registryService,
    runtimeConfig: { mode: "build", modelStreaming: "on", workingDirectory: home.workspace },
  });
  try {
    // The desktop composer sends a local path with the file's MIME type (v4 attachment refs).
    const attachments = await mapAttachmentRefsToTurnAttachments({} as OrvletApp, [
      { ref: wavPath, fileName: "question.wav", mime: "audio/wav", bytes: wav.length },
    ]);
    assert.equal(attachments?.[0]?.type, "audio");
    const result = await app.submitPrompt({ text: "What is in this recording?", attachments: attachments! });
    assert.equal(result.response, "Heard it.");
  } finally {
    await app.close();
  }
  const request = model.turnRequests[0] as { messages: Array<{ role: string; content: unknown }> };
  const user = request.messages.filter((message) => message.role === "user").at(-1)!;
  return { wav, content: user.content as Array<Record<string, unknown>> | string };
}

test("an audio-capable model receives the attached WAV as input_audio", { timeout: 90_000 }, async () => {
  const { wav, content } = await runWithModel(true);
  assert.ok(Array.isArray(content), "multipart user content");
  const audio = content.find((part) => part.type === "input_audio") as
    | { input_audio: { data: string; format: string } }
    | undefined;
  assert.ok(audio, JSON.stringify(content).slice(0, 400));
  assert.equal(audio.input_audio.format, "wav");
  assert.deepEqual(Buffer.from(audio.input_audio.data, "base64"), wav);
  assert.ok(content.some((part) => part.type === "text" && String(part.text).includes("What is in this recording?")));
});

test("a model without audio input never receives audio; it gets the attachment note", { timeout: 90_000 }, async () => {
  for (const supportsAudio of [false, undefined]) {
    const { content } = await runWithModel(supportsAudio);
    const text = JSON.stringify(content);
    assert.equal(text.includes("input_audio"), false, `supportsAudio ${String(supportsAudio)}`);
    assert.match(text, /does not support audio input/u);
    assert.match(text, /question\.wav/u);
  }
});
