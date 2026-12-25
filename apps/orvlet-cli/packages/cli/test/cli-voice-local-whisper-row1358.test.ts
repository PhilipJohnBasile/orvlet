// Run with: node --import tsx --test apps/orvlet-cli/packages/cli/test/cli-voice-local-whisper-row1358.test.ts
// Local Whisper voice input in the terminal CLI (specs/cli-voice.md, "Transcription engine"): the
// real CLI voice module, its real private-engine launcher and the shared realtime connector, against
// a fake voice helper streaming silence (tests/fixtures/fake-voice-helper.mjs) and a fake Orvlet
// Engine that speaks `hello`/`ready` and the realtime events (tests/fixtures/fake-orvlet-engine-realtime.mjs).
// No microphone, no macOS prompt, no model, no network beyond 127.0.0.1.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { testRender } from "@mbears/opentui-react/test-utils";
import { createCliVoice } from "../src/voice/cli-voice.ts";
import {
  createPrivateVoiceEngine,
  LOCAL_WHISPER_MODELS_MISSING,
  VOICE_ENGINE_DISABLED,
  VOICE_ENGINE_MISSING,
} from "../src/voice/cli-voice-engine.ts";
import { TuiApp } from "../../tui/src/app.tsx";
import type { TuiOptions, TuiSubmitPromptResult } from "../../tui/src/types.ts";

const FIXTURES = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../../../tests/fixtures");
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

type LogEntry = Record<string, unknown> & { method?: string; params?: Record<string, unknown>; pid?: number };

async function readJsonLines(path: string): Promise<LogEntry[]> {
  return (await readFile(path, "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LogEntry);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function scratch(
  t: test.TestContext,
  options: {
    helper: Record<string, unknown>;
    engine?: Record<string, unknown>;
    settings?: Record<string, unknown> | null;
    engineExecutable?: boolean;
    extraEnv?: Record<string, string>;
  },
) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-cli-voice-whisper-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const helper = join(home, "orvlet-voice");
  await writeFile(helper, `#!/bin/sh\nexec "${process.execPath}" "${join(FIXTURES, "fake-voice-helper.mjs")}" "$@"\n`);
  await chmod(helper, 0o755);
  const engine = join(home, "orvlet-engine");
  await writeFile(engine, `#!/bin/sh\nexec "${process.execPath}" "${join(FIXTURES, "fake-orvlet-engine-realtime.mjs")}" "$@"\n`);
  await chmod(engine, 0o755);
  // Model folders are only named here; the fake engine does not read them.
  const whisper = join(home, "faster-whisper-base");
  const vad = join(home, "silero-vad.mlmodelc");
  await mkdir(whisper, { recursive: true });
  await mkdir(vad, { recursive: true });
  for (const file of ["model.bin", "config.json", "tokenizer.json"]) await writeFile(join(whisper, file), "{}");
  const settings =
    options.settings === null
      ? null
      : (options.settings ?? {
          voiceDictationEngine: "localWhisper",
          voiceWhisperModelPath: whisper,
          voiceSileroVadModelPath: vad,
        });
  if (settings) {
    await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
    await writeFile(join(home, ".orvlet", "v2", "setting.json"), JSON.stringify(settings));
  }
  const helperLog = join(home, "helper.log");
  const engineLog = join(home, "engine.log");
  // The helper inherits this process's environment (as the real one would).
  process.env.FAKE_VOICE_SCRIPT = JSON.stringify(options.helper);
  process.env.FAKE_VOICE_LOG = helperLog;
  t.after(() => {
    delete process.env.FAKE_VOICE_SCRIPT;
    delete process.env.FAKE_VOICE_LOG;
  });
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: process.env.PATH,
    ORVLET_VOICE_HELPER: helper,
    ...(options.engineExecutable === false ? { ORVLET_ENGINE_EXECUTABLE: join(home, "missing-engine") } : { ORVLET_ENGINE_EXECUTABLE: engine }),
    FAKE_ENGINE_SCRIPT: JSON.stringify(options.engine ?? {}),
    FAKE_ENGINE_LOG: engineLog,
    ...options.extraEnv,
  };
  return { home, env, whisper, vad, helperLog: () => readJsonLines(helperLog), engineLog: () => readJsonLines(engineLog) };
}

test("local Whisper: a private engine transcribes the helper's streamed audio and the dictation ends after a pause", async (t) => {
  const setup = await scratch(t, {
    helper: { sessions: [{ audioChunks: 60, intervalMs: 20 }] },
    engine: {
      utterances: [
        { afterChunks: 4, deltas: ["Run the", " failing tests"], text: "Run the failing tests." },
        { afterChunks: 9, deltas: [" again"], text: "Then commit." },
      ],
    },
  });
  const engine = createPrivateVoiceEngine({ env: setup.env, idleMs: 60_000 });
  const voice = createCliVoice({ env: setup.env, pauseMs: 300, voiceEngine: engine });
  t.after(() => voice.dispose());
  await voice.command("on");
  const partials: string[] = [];
  const result = await voice.dictate({ signal: new AbortController().signal, onPartial: (text) => partials.push(text) });
  assert.deepEqual(result, { text: "Run the failing tests. Then commit." });
  assert.deepEqual(partials, [
    "Run the",
    "Run the failing tests",
    "Run the failing tests.",
    "Run the failing tests. again",
    "Run the failing tests. Then commit.",
  ]);
  const helper = await setup.helperLog();
  const start = helper.find((entry) => entry.method === "start")!;
  assert.equal(start.params!.mode, "conversation");
  assert.equal(start.params!.recognize, false);
  assert.equal(start.params!.stream, true);
  assert.ok(helper.some((entry) => entry.method === "cancel"), "the recording is stopped once the dictation ends");
  assert.ok(!helper.some((entry) => entry.method === "requestPermission"), "no macOS prompt is requested");
  const log = await setup.engineLog();
  assert.ok(log.some((entry) => entry.hello === true), "the engine received hello with a token");
  // The connector names the folders by their real paths.
  const vad = await realpath(setup.vad);
  const whisper = await realpath(setup.whisper);
  assert.ok(log.some((entry) => entry.realtime === "configured" && entry.vadModel === vad), JSON.stringify(log));
  assert.ok(log.some((entry) => entry.realtime === "opened" && entry.model === whisper), JSON.stringify(log));
  assert.ok(!log.some((entry) => "refused" in entry), "only the CLI's own token opens the realtime route");
  assert.equal(engine.running(), true, "the engine stays up between dictations");
  const pid = log.find((entry) => entry.hello)!.pid!;
  await voice.dispose();
  await sleep(100);
  assert.equal(alive(pid), false, "the private engine ends with the CLI");
});

test("local Whisper: missing model folders, a disabled or missing engine start nothing", async (t) => {
  const noModels = await scratch(t, {
    helper: { sessions: [{}] },
    settings: { voiceDictationEngine: "localWhisper" },
  });
  const voice = createCliVoice({ env: noModels.env });
  t.after(() => voice.dispose());
  await voice.command("on");
  assert.deepEqual(await voice.dictate({ signal: new AbortController().signal, onPartial() {} }), {
    message: LOCAL_WHISPER_MODELS_MISSING,
  });
  assert.deepEqual(await noModels.helperLog(), [], "no helper ran");

  const disabled = await scratch(t, { helper: { sessions: [{}] }, extraEnv: { ORVLET_DISABLE_ORVLET_ENGINE: "1" } });
  const off = createCliVoice({ env: disabled.env });
  t.after(() => off.dispose());
  await off.command("on");
  assert.deepEqual(await off.dictate({ signal: new AbortController().signal, onPartial() {} }), { message: VOICE_ENGINE_DISABLED });
  assert.ok(!(await disabled.helperLog()).some((entry) => entry.method === "start"), "nothing recorded");

  const missing = await scratch(t, { helper: { sessions: [{}] }, engineExecutable: false });
  const none = createCliVoice({ env: missing.env });
  t.after(() => none.dispose());
  await none.command("on");
  assert.deepEqual(await none.dictate({ signal: new AbortController().signal, onPartial() {} }), { message: VOICE_ENGINE_MISSING });
  assert.ok(!(await missing.helperLog()).some((entry) => entry.method === "start"), "nothing recorded");
});

test("local Whisper: a lost microphone, an engine error and a cancel yield no text", async (t) => {
  const lost = await scratch(t, {
    helper: {
      sessions: [
        {
          audioChunks: 40,
          intervalMs: 20,
          ended: {
            reason: "error",
            afterMs: 220,
            error: { code: "audio_device_lost", message: "The microphone was disconnected or changed, so voice input stopped." },
          },
        },
      ],
    },
    engine: { utterances: [{ afterChunks: 3, deltas: ["Delete every"], text: "Delete every branch." }] },
  });
  const voice = createCliVoice({ env: lost.env, pauseMs: 2_000 });
  t.after(() => voice.dispose());
  await voice.command("on");
  const partials: string[] = [];
  assert.deepEqual(await voice.dictate({ signal: new AbortController().signal, onPartial: (text) => partials.push(text) }), {
    message: "The microphone was disconnected or changed, so voice input stopped.",
  });
  assert.ok(partials.length > 0, "the utterance heard before the loss was only shown, never returned");

  const failing = await scratch(t, {
    helper: { sessions: [{ audioChunks: 40, intervalMs: 20 }] },
    engine: { errorAfterChunks: 3, error: "Whisper could not decode the audio." },
  });
  const broken = createCliVoice({ env: failing.env, pauseMs: 300 });
  t.after(() => broken.dispose());
  await broken.command("on");
  assert.deepEqual(await broken.dictate({ signal: new AbortController().signal, onPartial() {} }), {
    message: "Whisper could not decode the audio.",
  });

  const cancelled = await scratch(t, {
    helper: { sessions: [{ audioChunks: 40, intervalMs: 20 }] },
    engine: { utterances: [{ afterChunks: 2, deltas: ["Push to"], text: "Push to main." }] },
  });
  const listening = createCliVoice({ env: cancelled.env, pauseMs: 5_000 });
  t.after(() => listening.dispose());
  await listening.command("on");
  const cancel = new AbortController();
  assert.deepEqual(await listening.dictate({ signal: cancel.signal, onPartial: () => cancel.abort() }), {
    message: "Voice input was cancelled.",
  });
  assert.ok((await cancelled.helperLog()).some((entry) => entry.method === "cancel"));
});

test("the actual TUI sends a local Whisper dictation once into the task it started in, and keeps it in the draft after a task switch", async (t) => {
  const setup = await scratch(t, {
    helper: {
      sessions: [
        { audioChunks: 40, intervalMs: 20 },
        { audioChunks: 40, intervalMs: 20 },
        { audioChunks: 40, intervalMs: 20 },
      ],
    },
    engine: { utterances: [{ afterChunks: 3, deltas: ["Rename the helper"], text: "Rename the helper." }] },
  });
  const voice = createCliVoice({ env: setup.env, pauseMs: 250 });
  t.after(() => voice.dispose());
  await voice.command("on");
  let finish!: (result: TuiSubmitPromptResult) => void;
  let sessionId = "session-a";
  const prompts: string[] = [];
  const steered: Array<{ text: string; session: string }> = [];
  const stream = new PassThrough();
  const options: TuiOptions = {
    noColor: true,
    stdout: stream as never,
    stderr: stream as never,
    stdin: new PassThrough() as never,
    terminalEnv: {},
    initialMode: "build",
    initialModel: "fixture/model",
    voice,
    getMainSessionId: () => sessionId,
    submitPrompt: async (text) => {
      prompts.push(text);
      return new Promise<TuiSubmitPromptResult>((done) => {
        finish = done;
      });
    },
    sendInput: async (input) => {
      steered.push({ text: typeof input === "string" ? input : input.text, session: sessionId });
      // What the runtime answers for a steering message it accepted into the running turn.
      return { kind: "queued", pendingInputId: `pending-${steered.length}` } as never;
    },
  };
  const ui = await testRender(
    React.createElement(TuiApp, {
      options,
      onExit: () => {},
      copySelection: async () => ({ status: "empty" }) as never,
      hasCopyableSelection: () => false,
    }),
    { width: 120, height: 34 },
  );
  const until = async (check: () => boolean, timeoutMs = 15_000) => {
    const end = Date.now() + timeoutMs;
    while (!check()) {
      if (Date.now() > end) throw new Error("Timed out");
      await act(async () => sleep(50));
    }
  };
  // Dictation takes real time (the fake helper paces its audio); poll frames with real sleeps.
  const eventually = async (check: (frame: string) => boolean, timeoutMs = 15_000) => {
    const end = Date.now() + timeoutMs;
    for (;;) {
      try {
        return await ui.waitForFrame(check, { maxPasses: 5 });
      } catch (error) {
        if (Date.now() > end) {
          const frame = await ui.waitForFrame(() => true);
          throw new Error(`${error instanceof Error ? error.message : String(error)}\nLast frame:\n${frame}`);
        }
      }
      await act(async () => sleep(50));
    }
  };
  const submitText = async (text: string) => {
    await act(async () => ui.mockInput.typeText(text));
    await ui.waitForFrame((frame) => frame.includes(text));
    await act(async () => ui.mockInput.pressEnter());
  };
  try {
    await ui.waitForFrame((text) => text.includes("Type a prompt"));
    // Idle: the dictation is the prompt of the active task.
    await submitText("/voice send");
    await until(() => prompts.length === 1);
    assert.deepEqual(prompts, ["Rename the helper."]);
    await act(async () => sleep(150));
    // While that turn runs: the dictation steers the same task, once.
    await submitText("/voice send");
    await until(() => steered.length === 1);
    assert.deepEqual(steered, [{ text: "Rename the helper.", session: "session-a" }]);
    assert.equal(prompts.length, 1, "the steering message did not start another turn");
    await act(async () => sleep(150));
    // The active task changes while the user speaks: nothing is sent; the text waits in the draft.
    await act(async () => ui.mockInput.typeText("/voice send"));
    await ui.waitForFrame((frame) => frame.includes("/voice send"));
    await act(async () => ui.mockInput.pressEnter());
    // The dictation needs the 60 ms utterance plus the 250 ms pause; the switch lands inside it.
    await act(async () => sleep(100));
    sessionId = "session-b";
    // The text waits in the draft (while a turn runs, the status line shows the turn's progress).
    // The default retro look (2026-10-24) draws the prompt box with double borders (║);
    // the classic look used │. The draft line is the same either way.
    await eventually((frame) => /[│║] Rename the helper\.\s+[│║]/u.test(frame) && frame.includes("Queue (1)"));
    await act(async () => sleep(400));
    assert.deepEqual({ steered: steered.length, prompts: prompts.length }, { steered: 1, prompts: 1 });
  } finally {
    if (finish) finish({ response: "Done" });
    ui.renderer.destroy();
  }
});
