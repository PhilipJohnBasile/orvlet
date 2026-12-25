// Opt-in real file-input capture and local ASR. No microphone, system audio or permission prompts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createMeetingsCaptureController } from "../../packages/desktop/src/main/meetingsCapture.ts";
import { createVoiceHelperClient } from "../../packages/shared/src/node/voice-helper-client.ts";
import { startOrvletEngineProcess } from "../../packages/desktop/src/main/orvletEngineProcess.ts";
import { createOrvletEngineMediaService } from "../../packages/services/src/model-provider/orvletEngineMedia.ts";

const output = process.env.ORVLET_FIXTURE_OUTPUT;
assert.ok(output, "ORVLET_FIXTURE_OUTPUT is required");
await mkdir(output, { recursive: true });
const audioFile = join(output, "synthetic-meeting.wav");
execFileSync("/usr/bin/say", ["-o", audioFile, "--data-format=LEI16@16000", "We decided to release on Friday. Sam will review the tests on Thursday. The budget is five hundred dollars."]);
const logger = { info: (_message: string) => {}, warn: (_message: string) => {} };
const token = randomBytes(32).toString("hex");
const engine = await startOrvletEngineProcess({ executablePath: resolve("packages/desktop/resources/orvlet-engine/orvlet-engine"), token, engineOptions: { idleUnloadSeconds: 900, promptReuse: false, stateDirectory: join(output, "engine") }, logger });
const media = createOrvletEngineMediaService({ endpoint: async () => ({ baseUrl: `http://127.0.0.1:${engine.port}/v1`, token, generation: 1 }) });
const controller = createMeetingsCaptureController({
  createHelper: async () => ({ helper: createVoiceHelperClient({ executablePath: resolve("packages/desktop/resources/voice/orvlet-voice"), args: ["--allow-test-audio"], logger, onEvent: () => {} }), testAudioFile: audioFile }),
  transcribe: async (audio, signal) => (await media.transcribe({ audio, fileName: "meeting.wav", language: "en-US", signal })).text,
});
let report: Record<string, unknown> = { passed: false, input: "synthetic speech file", microphoneOpened: false, systemAudioCaptured: false, transcription: "real on-device Orvlet Engine", permissionPrompts: false };
try {
  await assert.rejects(controller.start(1, { consent: true, includeSystemAudio: true }), /test audio/u);
  const started = await controller.start(1, { consent: true, includeSystemAudio: false });
  await delay(11_000);
  const result = await controller.read(1, { ...started, stop: true });
  const text = result.segments.map((part) => part.text).join(" ");
  report = { ...report, result, passed: !result.active && !result.warning && /Friday/iu.test(text) && /Thursday/iu.test(text) && /hundred|500/iu.test(text) };
  assert.equal(report.passed, true, JSON.stringify(result));
  console.log(JSON.stringify({ passed: true, transcript: text }));
} catch (error) { report.error = String(error); throw error; }
finally { await controller.ownerGone(); await engine.stop(); await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2) + "\n"); }
