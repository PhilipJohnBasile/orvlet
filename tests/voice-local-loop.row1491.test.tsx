// Row 1491: the local voice conversation loop with background tool jobs (specs/voice-conversation.md,
// "Background jobs" and "Panel"). One recorded audio file (macOS `say`, never the microphone) is
// played by the built voice helper into Electron Main's real voice controller; its conversation
// events drive the renderer's real useVoiceConversation hook and VoiceConversationPanel in JSDOM.
// The task is a scripted stand-in (its reply text, its Stop and one long background job), and
// speech is a fake system voice that records what was spoken and cancelled.
//
// Two hearing routes:
// - scripted transcripts on the file's real audio levels (always, when the helper is built);
// - the real Orvlet Engine's streaming local Whisper with Silero VAD, when ORVLET_ENGINE_TEST_BINARY,
//   ORVLET_VOICE_TEST_WHISPER_CT2 (a CTranslate2 Whisper folder) and ORVLET_VOICE_TEST_SILERO_VAD
//   (a Silero .mlmodelc) are set.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/voice-local-loop.row1491.test.tsx
// Node's own WebSocket first: the engine's realtime socket must not see JSDOM's Event class.
import { restoreNativeEvents } from "./support/native-websocket-first.ts";
import { testDom } from "../packages/ui/test/domGlobals.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, VoiceConversationEvent, VoiceStatus } from "../packages/shared/src/index.ts";
import type { BackgroundWorkSummary, ConversationSnapshot } from "../packages/shared/src/orvlet-protocol-v4/index.ts";
import { connectEngineRealtimeTranscription } from "../packages/shared/src/node/engine-realtime-transcription.ts";
import { createOrvletEngineMediaService } from "../packages/services/src/model-provider/orvletEngineMedia.ts";
import { startOrvletEngineProcess, type OrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";
import { createVoiceController, type VoiceSessionOwner } from "../packages/desktop/src/main/voice/voiceController.ts";
import { createVoiceHelperClient } from "../packages/desktop/src/main/voice/voiceHelperClient.ts";
import { PlatformProvider } from "../packages/ui/src/hooks/usePlatform.tsx";
import { OrvletIntlProvider } from "../packages/ui/src/i18n/IntlProvider.tsx";
import { useVoiceConversation } from "../packages/ui/src/v4/voice/useVoiceConversation.ts";
import { VoiceConversationPanel } from "../packages/ui/src/v4/voice/VoiceConversationPanel.tsx";
import {
  killVoiceHelpers,
  spawnTestVoiceHelper,
  VOICE_HELPER_TEST_ARGS,
  voiceHelperBuilt,
  voiceHelperPath,
  voiceHelperProblem,
} from "./support/voice-helper-harness.ts";

after(() => killVoiceHelpers());

// ── A fake system voice: each sentence "plays" for SENTENCE_MS unless cancelled ──

const SENTENCE_MS = 1_500;
interface Spoken { text: string; startedAt: number; endedAt: number | null; cancelled: boolean }
const spoken: Spoken[] = [];
let playing: { entry: Spoken; utterance: FakeUtterance; timer: ReturnType<typeof setTimeout> } | null = null;
class FakeUtterance {
  voice: unknown = null;
  lang = "en-US";
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly text: string) {}
}
const finish = (cancelled: boolean) => {
  const current = playing;
  if (!current) return;
  playing = null;
  clearTimeout(current.timer);
  current.entry.endedAt = Date.now();
  current.entry.cancelled = cancelled;
  current.utterance.onend?.();
};
const fakeSynthesis = {
  getVoices: () => [{ name: "Test voice", lang: "en-US", localService: true, default: true, voiceURI: "test" }],
  speak(utterance: FakeUtterance) {
    finish(true);
    const entry: Spoken = { text: utterance.text, startedAt: Date.now(), endedAt: null, cancelled: false };
    spoken.push(entry);
    playing = { entry, utterance, timer: setTimeout(() => finish(false), SENTENCE_MS) };
  },
  cancel: () => finish(true),
  get speaking() {
    return playing !== null;
  },
};
restoreNativeEvents();
const view = testDom.window as unknown as Record<string, unknown>;
view.speechSynthesis = fakeSynthesis;
(globalThis as Record<string, unknown>).SpeechSynthesisUtterance = FakeUtterance;
view.SpeechSynthesisUtterance = FakeUtterance;
(view.HTMLElement as { prototype: Record<string, unknown> }).prototype.scrollIntoView = () => undefined;

// ── The scripted task ──

const REPLY_1 =
  "The build is green on main. Two jobs are still queued. The test suite is running in the background now. It covers the desktop and the CLI. The last run took four minutes. I will tell you when it finishes.";
const REPLY_2 = "The tests are what the background job runs.";
const JOB_TITLE = "Run the test suite";

function snapshotOf(input: {
  running: boolean;
  rows: Array<{ rowId: number; text: string; streaming: boolean }>;
  job: BackgroundWorkSummary["status"];
}): ConversationSnapshot {
  const works: BackgroundWorkSummary[] = [
    { workId: "job-1", kind: "bash", title: JOB_TITLE, status: input.job, startedAt: Date.now() - 5_000, anchorRowId: 3 },
  ];
  return {
    control: { phase: input.running ? "running" : "idle", canStop: input.running },
    rows: {
      window: [
        { kind: "userInput", rowId: 1, text: "Run the tests in the background" },
        { kind: "assistantText", rowId: 2, text: "Started.", state: "complete" },
        ...input.rows.map((row) => ({ kind: "assistantText", rowId: row.rowId, text: row.text, state: row.streaming ? "streaming" : "complete" })),
      ],
    },
    pendingInteractions: [],
    backgroundWorks: works,
    config: { model: "fixture-model" },
  } as unknown as ConversationSnapshot;
}

interface TaskLog {
  sends: string[];
  stops: number;
  resolves: number;
  jobDone(): void;
  repeat(): void;
}
const task: TaskLog = { sends: [], stops: 0, resolves: 0, jobDone() {}, repeat() {} };
let api: ReturnType<typeof useVoiceConversation> | null = null;

function Harness() {
  const [state, setState] = useState({ running: false, rows: [] as Array<{ rowId: number; text: string; streaming: boolean }>, job: "running" as BackgroundWorkSummary["status"] });
  task.jobDone = () => setState((current) => ({ ...current, job: "resultPending" }));
  task.repeat = () => setState((current) => ({ ...current }));
  const snapshot = snapshotOf(state);
  api = useVoiceConversation({
    sessionId: "task-1491",
    focused: true,
    snapshot,
    send: async (text) => {
      task.sends.push(text);
      const rowId = 10 + task.sends.length;
      const reply = task.sends.length === 1 ? REPLY_1 : REPLY_2;
      // The turn runs; after the model's first-token wait the reply streams in, then completes.
      // The first turn keeps running (its tool call), so a barge-in has a turn to stop.
      setState((current) => ({ ...current, running: true }));
      setTimeout(() => {
        setState((current) => ({ ...current, rows: [...current.rows, { rowId, text: reply.slice(0, 40), streaming: true }] }));
      }, 400);
      setTimeout(() => {
        setState((current) => ({
          ...current,
          running: task.sends.length === 1,
          rows: current.rows.map((row) => (row.rowId === rowId ? { ...row, text: reply, streaming: false } : row)),
        }));
      }, 600);
      return true;
    },
    resolveInteraction: async () => {
      task.resolves += 1;
      return true;
    },
    stopTurn: () => {
      task.stops += 1;
      setState((current) => ({ ...current, running: false }));
    },
  });
  return (
    <VoiceConversationPanel
      state={api.state}
      silentReplies={api.silentReplies}
      route={api.route}
      jobNotes={api.jobNotes}
      onStop={api.stop}
      onDismiss={api.dismiss}
    />
  );
}

// ── Main's controller as the platform ──

const ready: VoiceStatus = {
  supported: true, microphone: "granted", speechRecognition: "notRequired", inputSource: "testAudio",
  language: { requested: "en-US", resolved: "en-US", availability: "installed" },
};

function platformFor(controller: ReturnType<typeof createVoiceController>) {
  const listeners = new Set<(event: VoiceConversationEvent) => void>();
  const events: VoiceConversationEvent[] = [];
  /** How long after the speech ended each utterance reached the window (transcription latency). */
  const latencies: number[] = [];
  const owner: VoiceSessionOwner = {
    id: 1,
    send: () => undefined,
    sendConversation: (event) => {
      events.push(event);
      if (event.type === "utterance") latencies.push(Date.now() - event.endedAt);
      for (const listener of listeners) listener(event);
    },
  };
  const platform = {
    getVoiceStatus: async () => ready,
    startVoiceConversation: () => controller.startConversation(owner),
    stopVoiceConversation: (sessionId: string) => controller.cancel(owner, sessionId),
    onVoiceConversationEvent: (listener: (event: VoiceConversationEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as IPlatformService;
  return { platform, events, latencies };
}

function sayFile(dir: string): string {
  const path = join(dir, "conversation.wav");
  const result = spawnSync("/usr/bin/say", [
    "--data-format=LEI16@16000",
    "-o",
    path,
    "What is the status of the build? [[slnc 4800]] Stop. Tell me about the tests instead. [[slnc 6000]]",
  ]);
  assert.equal(result.status, 0, String(result.stderr));
  return path;
}

const q = (selector: string) => testDom.window.document.querySelector<HTMLElement>(selector);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function runLoop(options: { hearing: "script" | "whisper"; engine?: OrvletEngineProcess; token?: string }, t: { diagnostic(message: string): void }) {
  spoken.length = 0;
  Object.assign(task, { sends: [], stops: 0, resolves: 0 });
  const dir = mkdtempSync(join(tmpdir(), "orvlet-voice-loop-"));
  const audio = sayFile(dir);
  const whisper = process.env.ORVLET_VOICE_TEST_WHISPER_CT2 ?? "";
  const vad = process.env.ORVLET_VOICE_TEST_SILERO_VAD ?? "";
  const controller = createVoiceController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: voiceHelperPath,
    createHelper: (hooks) =>
      createVoiceHelperClient({
        executablePath: voiceHelperPath,
        args: VOICE_HELPER_TEST_ARGS,
        logger: { info() {}, warn() {} },
        onEvent: hooks.onEvent,
        onExit: hooks.onExit,
        spawnProcess: () => spawnTestVoiceHelper(),
      }),
    readPreferences: async () =>
      options.hearing === "whisper"
        ? { language: "en", punctuation: true, engine: "localWhisper" as const, whisperModelPath: whisper, vadModelPath: vad }
        : { language: "en-US", punctuation: true },
    ...(options.hearing === "whisper"
      ? {
          openRealtimeTranscription: (request) =>
            connectEngineRealtimeTranscription({ ...request, endpoint: { baseUrl: `http://127.0.0.1:${options.engine!.port}/v1`, token: options.token! } }),
        }
      : { testTranscripts: ["What is the status of the build?", "Stop. Tell me about the tests instead."] }),
    // Only ever this file: the microphone is never opened.
    testAudioFile: audio,
    logger: { info() {}, warn() {} },
  });
  const { platform, events, latencies } = platformFor(controller);
  const root = createRoot(testDom.window.document.getElementById("root")!);
  const phases: string[] = [];
  // Every phase the panel shows, in order (the observer sees each committed render).
  const record = () => {
    const phase = q('[data-testid="voice-conversation-panel"]')?.dataset.voicePhase ?? "off";
    if (phases.at(-1) !== phase) phases.push(phase);
  };
  const observer = new testDom.window.MutationObserver(record);
  observer.observe(testDom.window.document.getElementById("root")!, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-voice-phase"] });
  let route = "";
  try {
    await act(async () => {
      root.render(
        <PlatformProvider platform={platform}>
          <OrvletIntlProvider>
            <Harness />
          </OrvletIntlProvider>
        </PlatformProvider>,
      );
    });
    await act(async () => api!.start());
    await act(async () => wait(1_000));
    route = q('[data-testid="voice-conversation-route"]')?.textContent ?? "";
    assert.equal(q('[data-testid="voice-conversation-panel"]')?.dataset.voiceInput, "testAudio");
    // The conversation plays out: the first reply is interrupted by the second utterance.
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline && task.sends.length < 2) await act(async () => wait(100));
    await act(async () => wait(3_500));
    // The long background job finishes while the conversation continues.
    await act(async () => task.jobDone());
    await act(async () => wait(2_000));
    await act(async () => task.repeat());
    await act(async () => wait(1_800));
    const notes = [...testDom.window.document.querySelectorAll<HTMLElement>('[data-testid="voice-background-jobs"] li')].map((li) => ({
      text: li.textContent ?? "",
      anchor: li.dataset.anchorRowId ?? null,
    }));
    // Stop ends capture: the panel closes and Main holds no microphone session.
    await act(async () => q('[data-testid="voice-conversation-stop"]')!.click());
    await act(async () => wait(500));
    const report = {
      route,
      phases,
      sends: task.sends,
      stops: task.stops,
      resolves: task.resolves,
      spoken: spoken.map((entry) => ({ text: entry.text, cancelled: entry.cancelled, ms: (entry.endedAt ?? Date.now()) - entry.startedAt })),
      notes,
      events: events.map((event) => event.type),
      utteranceLatencyMs: latencies,
      micPurposeAfterStop: controller.micPurpose(),
      panelAfterStop: q('[data-testid="voice-conversation-panel"]') !== null,
      playingAfterStop: fakeSynthesis.speaking,
    };
    t.diagnostic(JSON.stringify(report));
    return report;
  } finally {
    observer.disconnect();
    await act(async () => root.unmount());
    await controller.dispose();
    killVoiceHelpers();
    rmSync(dir, { recursive: true, force: true });
  }
}

function assertLoop(report: Awaited<ReturnType<typeof runLoop>>, hearing: string) {
  // listen → respond → barge-in → listen → respond → listen, in this order.
  const order = ["listening", "thinking", "speaking", "listening", "thinking", "speaking", "listening"];
  let at = 0;
  for (const phase of report.phases) if (phase === order[at]) at += 1;
  assert.equal(at, order.length, `phases ${report.phases.join(" → ")}`);
  assert.equal(report.sends.length, 2, `two utterances sent once each: ${JSON.stringify(report.sends)}`);
  assert.match(report.sends[0]!.toLowerCase(), /status of the build/u);
  assert.match(report.sends[1]!.toLowerCase(), /tests instead/u);
  // The barge-in cancelled synthesis mid-sentence and dropped the rest of the first reply.
  const first = report.spoken.findIndex((entry) => entry.text.startsWith("The build is green"));
  assert.ok(first >= 0, "the first reply was spoken");
  const cancelled = report.spoken.filter((entry) => entry.cancelled && REPLY_1.includes(entry.text));
  assert.ok(cancelled.length >= 1, "a sentence of the first reply was cut off");
  const cutAt = report.spoken.findIndex((entry) => entry.cancelled && REPLY_1.includes(entry.text));
  const unsaid = REPLY_1.split(/(?<=\.) /u).filter((sentence) => !report.spoken.some((entry) => entry.text === sentence));
  assert.ok(unsaid.length >= 1, "the rest of the first reply was dropped, never spoken");
  assert.equal(report.spoken.slice(cutAt + 1).some((entry) => REPLY_1.includes(entry.text)), false, "nothing of the first reply after the cut");
  assert.equal(report.stops, 1, "the running turn was stopped once");
  // No tool action is replayed: nothing was approved, nothing was re-sent.
  assert.equal(report.resolves, 0);
  // The job's completion was spoken exactly once and linked to its transcript row.
  assert.equal(report.spoken.filter((entry) => entry.text === `${JOB_TITLE} finished.`).length, 1);
  assert.deepEqual(report.notes, [{ text: `${JOB_TITLE} finished.Show in transcript`, anchor: "3" }]);
  // The route line names the capture, the hearing route, the answering model and the voice.
  assert.match(report.route, /^Test audio file · hearing with /u);
  assert.ok(report.route.includes(hearing), report.route);
  assert.match(report.route, /replies from fixture-model · replies spoken with system voice$/u);
  // Stopping ended capture and released speech.
  assert.equal(report.micPurposeAfterStop, null);
  assert.equal(report.panelAfterStop, false);
  assert.equal(report.playingAfterStop, false);
}

const helperSkip = process.platform === "darwin" && existsSync("/usr/bin/say") && voiceHelperBuilt ? false : "needs macOS, say and the built voice helper";

test("recorded turns drive listen, reply, barge-in and a background job's single announcement (scripted transcripts)", { skip: helperSkip, timeout: 90_000 }, async (t) => {
  assert.equal(await voiceHelperProblem(), null);
  const report = await runLoop({ hearing: "script" }, t);
  assertLoop(report, "scripted test transcripts");
});

const ENGINE = process.env.ORVLET_ENGINE_TEST_BINARY;
const engineSkip =
  helperSkip === false && ENGINE && existsSync(ENGINE) && process.env.ORVLET_VOICE_TEST_WHISPER_CT2 && process.env.ORVLET_VOICE_TEST_SILERO_VAD
    ? false
    : "set ORVLET_ENGINE_TEST_BINARY, ORVLET_VOICE_TEST_WHISPER_CT2 and ORVLET_VOICE_TEST_SILERO_VAD to hear with the real engine";

test("the same loop hears through the real engine's streaming local Whisper with Silero VAD", { skip: engineSkip, timeout: 180_000 }, async (t) => {
  assert.equal(await voiceHelperProblem(), null);
  const home = mkdtempSync(join(tmpdir(), "orvlet-voice-loop-engine-"));
  const token = "b".repeat(64);
  const engine = await startOrvletEngineProcess({
    executablePath: ENGINE!,
    token,
    engineOptions: { idleUnloadSeconds: 0, promptReuse: false, home, modelsDirectory: join(home, "models"), stateDirectory: join(home, "state") },
    logger: { info() {}, warn() {} },
    startTimeoutMs: 60_000,
  });
  try {
    // Warm the checkpoint first (the engine keeps one Whisper loaded for file and realtime use), so
    // the conversation measures warm transcription; the cold load is reported separately.
    const media = createOrvletEngineMediaService({ endpoint: async () => ({ baseUrl: `http://127.0.0.1:${engine.port}/v1`, token, generation: 1 }) });
    const warmDir = mkdtempSync(join(tmpdir(), "orvlet-voice-loop-warm-"));
    const warmFile = join(warmDir, "warm.wav");
    assert.equal(spawnSync("/usr/bin/say", ["--data-format=LEI16@16000", "-o", warmFile, "Warm up."]).status, 0);
    const coldStarted = Date.now();
    const warm = await media.transcribe({
      audio: new Uint8Array(readFileSync(warmFile)),
      fileName: "warm.wav",
      language: "en",
      whisperModelPath: process.env.ORVLET_VOICE_TEST_WHISPER_CT2!,
      signal: AbortSignal.timeout(120_000),
    });
    t.diagnostic(`cold Whisper load and first transcription: ${Date.now() - coldStarted} ms ("${warm.text}")`);
    rmSync(warmDir, { recursive: true, force: true });
    const report = await runLoop({ hearing: "whisper", engine, token }, t);
    assertLoop(report, "local Whisper (");
  } finally {
    await engine.stop();
    rmSync(home, { recursive: true, force: true });
  }
});
