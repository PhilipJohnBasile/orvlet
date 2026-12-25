// Run with: node --import tsx --test apps/orvlet-cli/packages/cli/test/cli-voice-outcomes-row1358.test.ts
// Voice input in the terminal CLI (specs/cli-voice.md): the real CLI voice module and the real TUI
// against a fake voice helper that speaks protocol version 3 with a scripted audio source
// (tests/fixtures/fake-voice-helper.mjs). No microphone, no macOS prompt, no network.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { testRender } from "@mbears/opentui-react/test-utils";
import { createCliVoice } from "../src/voice/cli-voice.ts";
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

// Reuse the existing helper process fixture and TUI renderer; terminal outcomes never reach submit.
for (const reason of ["error", "cancelled", "superseded", "timeLimit", "endOfAudio"] as const) {
  test(`session terminal ${reason} preserves its outcome instead of partial text`, async (t) => {
    const { env, readLog } = await scratch(t, {
      sessions: [
        {
          partials: ["unsafe partial"],
          final: "Final words.",
          ended: {
            reason,
            afterMs: 80,
            ...(reason === "error"
              ? { error: { code: "internal", message: "Recognition failed." } }
              : {}),
          },
        },
      ],
    });
    const voice = createCliVoice({ env, pauseMs: 500, maxMs: 2000 });
    await voice.command("on");
    const result = await voice.dictate({
      signal: new AbortController().signal,
      onPartial: () => {},
    });
    assert.deepEqual(
      result,
      reason === "timeLimit" || reason === "endOfAudio"
        ? { text: "Final words." }
        : {
            message: reason === "error" ? "Recognition failed." : "Voice input was cancelled.",
          },
    );
    const log = await readLog();
    await sleep(100);
    assert.equal(alive(log.find((entry) => entry.started)!.started!), false, "helper stopped");
    assert.equal(
      log.some((entry) => entry.method === "requestPermission"),
      false,
    );
  });
}

test("an error without details and an unexplained no_session never yield partial text", async (t) => {
  const { env } = await scratch(t, {
    sessions: [
      { partials: ["unsafe partial"], ended: { reason: "error", afterMs: 80 } },
      {
        partials: ["unsafe partial"],
        stopError: { code: "no_session", message: "No such session." },
      },
      {
        partials: ["unsafe partial"],
        stopEndedReason: "error",
        stopEndedError: { code: "internal", message: "Stop failed." },
      },
    ],
  });
  const voice = createCliVoice({ env, pauseMs: 100, maxMs: 2000 });
  await voice.command("on");
  for (const message of ["Voice recognition failed.", "No such session.", "Stop failed."]) {
    assert.deepEqual(
      await voice.dictate({ signal: new AbortController().signal, onPartial: () => {} }),
      { message },
    );
  }
});

test("input cancellation while stop is pending never yields the successful text", async (t) => {
  const { env, readLog } = await scratch(t, {
    sessions: [{ partials: ["unsafe partial"], stopDelayMs: 300 }],
  });
  const voice = createCliVoice({ env, pauseMs: 100, maxMs: 2000 });
  await voice.command("on");
  const cancel = new AbortController();
  const pending = voice.dictate({ signal: cancel.signal, onPartial: () => {} });
  const until = Date.now() + 3000;
  while (!(await readLog()).some((entry) => entry.method === "stop")) {
    assert.ok(Date.now() < until, "stop request observed");
    await sleep(10);
  }
  cancel.abort();
  assert.deepEqual(await pending, { message: "Voice input was cancelled." });
});

test("actual TUI rejects failed draft, idle send and active steering; voice off cancels listening", async (t) => {
  const { env, readLog } = await scratch(t, {
    sessions: [
      ...Array.from({ length: 3 }, () => ({
        partials: ["unsafe partial"],
        final: "Unsafe final.",
        ended: {
          reason: "error",
          afterMs: 120,
          error: { code: "internal", message: "Recognition failed." },
        },
      })),
      { partials: ["do not send"], intervalMs: 30 },
    ],
  });
  const voice = createCliVoice({ env, pauseMs: 1000, maxMs: 3000 });
  await voice.command("on");
  let finish: ((value: TuiSubmitPromptResult) => void) | undefined;
  const prompts: string[] = [],
    steered: string[] = [];
  const stream = new PassThrough();
  const outcomes: Array<{ text: string } | { message: string }> = [];
  const options: TuiOptions = {
    noColor: true,
    stdout: stream as never,
    stderr: stream as never,
    stdin: new PassThrough() as never,
    terminalEnv: {},
    initialMode: "build",
    initialModel: "fixture/model",
    voice: {
      command: (action) => voice.command(action),
      dictate: async (options) => {
        const result = await voice.dictate(options);
        outcomes.push(result);
        return result;
      },
    },
    submitPrompt: async (text) => {
      prompts.push(typeof text === "string" ? text : text.text);
      return new Promise((done) => {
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
  const eventually = async (check: (frame: string) => boolean) => {
    const until = Date.now() + 10000;
    for (;;) {
      try {
        return await setup.waitForFrame(check, { maxPasses: 5 });
      } catch (error) {
        if (Date.now() > until) throw error;
      }
      await act(async () => sleep(50));
    }
  };
  const until = async (check: () => boolean) => {
    const deadline = Date.now() + 5000;
    while (!check()) {
      assert.ok(Date.now() < deadline, "TUI outcome observed");
      await act(async () => sleep(50));
    }
    await act(async () => sleep(50));
  };
  const submitText = async (text: string) => {
    await act(async () => setup.mockInput.typeText(text));
    await setup.waitForFrame((frame) => frame.includes(text));
    await act(async () => setup.mockInput.pressEnter());
  };
  try {
    await setup.waitForFrame((frame) => frame.includes("Type a prompt"));
    await submitText("/voice");
    await until(() => outcomes.length === 1);
    assert.deepEqual(outcomes[0], { message: "Recognition failed." });
    await act(async () => setup.mockInput.pressEnter());
    assert.deepEqual(prompts, [], "failed draft remains empty");
    await submitText("/voice send");
    await until(() => outcomes.length === 2);
    assert.deepEqual(outcomes[1], { message: "Recognition failed." });
    assert.deepEqual(prompts, [], "failed idle send is rejected");
    await submitText("typed task");
    await eventually((frame) => frame.includes("typed task"));
    await act(async () => sleep(150));
    await submitText("/voice send");
    await until(() => outcomes.length === 3);
    assert.deepEqual(outcomes[2], { message: "Recognition failed." });
    assert.deepEqual(prompts, ["typed task"]);
    assert.deepEqual(steered, [], "failed active send is rejected");
    await submitText("/voice send");
    const deadline = Date.now() + 5000;
    while ((await readLog()).filter((entry) => entry.method === "start").length < 4) {
      assert.ok(Date.now() < deadline);
      await act(async () => sleep(50));
    }
    await act(async () => sleep(70));
    await submitText("/voice off");
    await until(() => outcomes.length === 4);
    assert.deepEqual(outcomes[3], { message: "Voice input was cancelled." });
    await act(async () => sleep(200));
    assert.deepEqual(steered, [], "off does not steer partial text");
    assert.ok((await readLog()).some((entry) => entry.method === "cancel"));
  } finally {
    finish?.({ response: "Done" });
    setup.renderer.destroy();
    delete process.env.FAKE_VOICE_SCRIPT;
    delete process.env.FAKE_VOICE_LOG;
  }
});
