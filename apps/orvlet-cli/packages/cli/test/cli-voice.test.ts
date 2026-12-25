// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/cli-voice.test.ts
// Voice input in the terminal CLI (specs/cli-voice.md): the real CLI voice module and the real TUI
// against a fake voice helper that speaks protocol version 3 with a scripted audio source
// (tests/fixtures/fake-voice-helper.mjs). No microphone, no macOS prompt, no network.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { testRender } from "@mbears/opentui-react/test-utils";
import {
  createCliVoice,
  terminalAppName,
  VOICE_OFF_MESSAGE,
  voicePermissionMessage,
} from "../src/voice/cli-voice.ts";
import { TuiApp } from "../../tui/src/app.tsx";
import type { TuiOptions, TuiSubmitPromptResult } from "../../tui/src/types.ts";

const FAKE_HELPER = resolve(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../../../../tests/fixtures/fake-voice-helper.mjs",
);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function scratch(t: test.TestContext, script: Record<string, unknown>) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-cli-voice-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const helper = join(home, "orvlet-voice");
  await writeFile(helper, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_HELPER}" "$@"\n`);
  await chmod(helper, 0o755);
  const log = join(home, "helper.log");
  // The helper inherits this process's environment (as the real one would).
  process.env.FAKE_VOICE_SCRIPT = JSON.stringify(script);
  process.env.FAKE_VOICE_LOG = log;
  const env = { HOME: home, ORVLET_VOICE_HELPER: helper, PATH: process.env.PATH };
  const readLog = async () =>
    (await readFile(log, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            method?: string;
            started?: number;
            params?: Record<string, unknown>;
          },
      );
  return { home, env, readLog };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("voice is off by default and nothing starts until /voice on", async (t) => {
  const { home, env, readLog } = await scratch(t, { sessions: [{ partials: ["hello"] }] });
  const voice = createCliVoice({ env, pauseMs: 200 });
  const signal = new AbortController().signal;
  assert.deepEqual(await voice.dictate({ signal, onPartial: () => {} }), {
    message: VOICE_OFF_MESSAGE,
  });
  assert.equal(await voice.command("allow"), VOICE_OFF_MESSAGE);
  assert.deepEqual(await readLog(), [], "no helper ran");
  assert.match(await voice.command("on"), /Voice input is on/u);
  const settings = join(home, ".orvlet", "cli", "voice.json");
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), { version: 1, enabled: true });
  assert.equal((await stat(settings)).mode & 0o777, 0o600);
  assert.equal(await voice.command("off"), "Voice input is off.");
  assert.deepEqual(await voice.dictate({ signal, onPartial: () => {} }), {
    message: VOICE_OFF_MESSAGE,
  });
});

test("without microphone access nothing records; /voice allow is the only prompt path", async (t) => {
  const { env, readLog } = await scratch(t, {
    microphone: "notDetermined",
    sessions: [{ partials: ["x"] }],
  });
  const voice = createCliVoice({ env, pauseMs: 200 });
  await voice.command("on");
  assert.deepEqual(
    await voice.dictate({ signal: new AbortController().signal, onPartial: () => {} }),
    {
      message: voicePermissionMessage(env),
    },
  );
  assert.match(voicePermissionMessage(env), /allow your terminal app in System Settings/u);
  assert.equal(terminalAppName({ TERM_PROGRAM: "Apple_Terminal" }), "Terminal");
  assert.equal(terminalAppName({ TERM_PROGRAM: "iTerm.app" }), "iTerm");
  assert.match(voicePermissionMessage({ TERM_PROGRAM: "vscode" }), /allow Visual Studio Code in/u);
  // Cursor and Windsurf set TERM_PROGRAM=vscode too; their own app is named first.
  assert.equal(
    terminalAppName({
      TERM_PROGRAM: "vscode",
      __CFBundleIdentifier: "com.todesktop.230313mzl4w4u92",
    }),
    "Cursor",
  );
  assert.equal(
    terminalAppName({ TERM_PROGRAM: "vscode", __CFBundleIdentifier: "com.exafunction.windsurf" }),
    "Windsurf",
  );
  assert.equal(terminalAppName({ TERM_PROGRAM: "vscode", CURSOR_TRACE_ID: "abc" }), "Cursor");
  assert.equal(
    terminalAppName({ TERM_PROGRAM: "vscode", __CFBundleIdentifier: "com.microsoft.VSCode" }),
    "Visual Studio Code",
  );
  assert.match(
    voicePermissionMessage({
      TERM_PROGRAM: "vscode",
      __CFBundleIdentifier: "com.exafunction.windsurf",
    }),
    /allow Windsurf in/u,
  );
  assert.deepEqual(
    (await readLog()).filter((entry) => entry.method).map((entry) => entry.method),
    ["status"],
    "no start, no prompt",
  );
  assert.equal(await voice.command("allow"), "Voice permissions are ready.");
  const permissionCalls = (await readLog()).filter((entry) => entry.method === "requestPermission");
  assert.deepEqual(
    permissionCalls.map((entry) => entry.params?.kind),
    ["microphone"],
  );
  assert.deepEqual(
    (await readLog()).filter((entry) => entry.method).map((entry) => entry.method),
    ["status", "status", "requestPermission"],
  );
});

test("explicit setup requests speech-recognition authorization on the older on-device engine", async (t) => {
  const { env, readLog } = await scratch(t, {
    engine: "sfSpeech",
    microphone: "notDetermined",
    speechRecognition: "notDetermined",
    microphoneAfterRequest: "granted",
    speechRecognitionAfterRequest: "granted",
  });
  const voice = createCliVoice({ env });
  await voice.command("on");

  assert.equal(await voice.command("allow"), "Voice permissions are ready.");
  assert.deepEqual(
    (await readLog())
      .filter((entry) => entry.method === "requestPermission")
      .map((entry) => entry.params?.kind),
    ["microphone", "speechRecognition"],
  );
});

test("SpeechAnalyzer needs no speech-recognition permission request", async (t) => {
  const { env, readLog } = await scratch(t, {
    engine: "speechAnalyzer",
    microphone: "granted",
    speechRecognition: "notRequired",
  });
  const voice = createCliVoice({ env });
  await voice.command("on");

  assert.equal(await voice.command("allow"), "Voice permissions are ready.");
  assert.deepEqual(
    (await readLog()).filter((entry) => entry.method === "requestPermission"),
    [],
  );
});

test("an sfSpeech dictation with missing speech authorization is rejected before start", async (t) => {
  const { env, readLog } = await scratch(t, {
    engine: "sfSpeech",
    microphone: "granted",
    speechRecognition: "notDetermined",
  });
  const voice = createCliVoice({ env });
  await voice.command("on");

  assert.deepEqual(
    await voice.dictate({ signal: new AbortController().signal, onPartial: () => {} }),
    {
      message: voicePermissionMessage(env, "speechRecognition"),
    },
  );
  assert.ok((await readLog()).some((entry) => entry.method === "status"));
  assert.equal((await readLog()).filter((entry) => entry.method === "start").length, 0);
});

test("a dictation streams partials, ends after a pause and stops the helper; a cancel inserts nothing", async (t) => {
  const { env, readLog } = await scratch(t, {
    sessions: [
      {
        partials: ["fix the", "fix the failing", "fix the failing test"],
        final: "Fix the failing test.",
        intervalMs: 40,
      },
      { partials: ["never", "never finished"], intervalMs: 40 },
    ],
  });
  const voice = createCliVoice({ env, pauseMs: 300 });
  await voice.command("on");
  const partials: string[] = [];
  const result = await voice.dictate({
    signal: new AbortController().signal,
    onPartial: (text) => partials.push(text),
  });
  assert.deepEqual(result, { text: "Fix the failing test." });
  assert.deepEqual(partials, ["fix the", "fix the failing", "fix the failing test"]);
  const first = await readLog();
  const start = first.find((entry) => entry.method === "start")!;
  assert.equal(start.params!.mode, "recognize");
  assert.equal(start.params!.language, "system");
  assert.ok(first.some((entry) => entry.method === "stop"));
  await sleep(200);
  assert.equal(
    alive(first.find((entry) => entry.started)!.started!),
    false,
    "the helper exited, releasing the audio source",
  );

  const cancel = new AbortController();
  const pending = voice.dictate({ signal: cancel.signal, onPartial: () => cancel.abort() });
  assert.deepEqual(await pending, { message: "Voice input was cancelled." });
  assert.ok((await readLog()).some((entry) => entry.method === "cancel"));
});

test("the actual TUI puts a dictation in the draft and sends /voice send as a steering message", async (t) => {
  const { env } = await scratch(t, {
    sessions: [
      { partials: ["rename the helper"], final: "Rename the helper.", intervalMs: 30 },
      { partials: ["also update the tests"], final: "Also update the tests.", intervalMs: 30 },
    ],
  });
  const voice = createCliVoice({ env, pauseMs: 250 });
  await voice.command("on");
  let finish!: (result: TuiSubmitPromptResult) => void;
  const prompts: string[] = [];
  const steered: string[] = [];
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
    submitPrompt: async (text) => {
      prompts.push(text);
      return new Promise<TuiSubmitPromptResult>((done) => {
        finish = done;
      });
    },
    sendInput: async (input) => {
      steered.push(typeof input === "string" ? input : input.text);
      return { kind: "steered" } as never;
    },
  };
  const setup = await testRender(
    React.createElement(TuiApp, {
      options,
      onExit: () => {},
      copySelection: async () => ({ status: "empty" }) as never,
      hasCopyableSelection: () => false,
    }),
    { width: 110, height: 34 },
  );
  // Dictation takes real time (the fake helper paces its audio); poll frames with real sleeps.
  const eventually = async (check: (frame: string) => boolean, timeoutMs = 10_000) => {
    const until = Date.now() + timeoutMs;
    for (;;) {
      try {
        return await setup.waitForFrame(check, { maxPasses: 5 });
      } catch (error) {
        if (Date.now() > until) {
          const frame = await setup.waitForFrame(() => true);
          throw new Error(
            `${error instanceof Error ? error.message : String(error)}\nLast frame:\n${frame}`,
          );
        }
      }
      await act(async () => sleep(50));
    }
  };
  const until = async (check: () => boolean, timeoutMs = 10_000) => {
    const end = Date.now() + timeoutMs;
    while (!check()) {
      if (Date.now() > end) throw new Error("Timed out");
      await act(async () => sleep(50));
    }
  };
  const submitText = async (text: string) => {
    await act(async () => setup.mockInput.typeText(text));
    await setup.waitForFrame((frame) => frame.includes(text));
    await act(async () => setup.mockInput.pressEnter());
  };
  try {
    await setup.waitForFrame((text) => text.includes("Type a prompt"));
    await submitText("/voice");
    await eventually((text) => text.includes("Rename the helper."));
    assert.deepEqual(prompts, [], "a dictation into the draft sends nothing");
    await act(async () => setup.mockInput.pressEnter());
    await until(() => prompts.length === 1);
    assert.equal(prompts[0], "Rename the helper.");
    await act(async () => sleep(150));
    await submitText("/voice send");
    await until(() => steered.includes("Also update the tests."));
    assert.deepEqual(steered, ["Also update the tests."], JSON.stringify({ steered, prompts }));
    assert.equal(
      prompts.length,
      1,
      "the dictation steered the running turn instead of starting another",
    );
  } finally {
    if (finish) finish({ response: "Done" });
    setup.renderer.destroy();
    delete process.env.FAKE_VOICE_SCRIPT;
    delete process.env.FAKE_VOICE_LOG;
  }
});
