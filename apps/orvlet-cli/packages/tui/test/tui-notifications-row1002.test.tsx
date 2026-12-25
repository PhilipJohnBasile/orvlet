// specs/tui.md: exercise the production result/approval/focus paths with the test renderer.
// External terminal effects are collected; this does not qualify a named terminal emulator.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { testRender } from "@mbears/opentui-react/test-utils";
import type { PermissionBrokerRequest } from "@orvlet/contracts";
import React, { act } from "react";
import { TuiApp } from "../src/app.tsx";
import type { TuiOptions } from "../src/types.ts";
import { waitForFrameWhere } from "./support/frame-wait.ts";

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 20)));

async function renderApp(extra: Partial<TuiOptions> = {}) {
  const notifications: string[] = [];
  let focusListener: ((focus: "focused" | "blurred") => void) | undefined;
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  const options: TuiOptions = {
    noColor: true,
    stderr: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    stdout: stream,
    initialMode: "build",
    initialModel: "fixture/model-a",
    preferences: { notifications: { method: "bell", when: "unfocused" } },
    terminalEnv: {},
    subscribeTerminalFocus: (listener) => {
      focusListener = listener;
      return () => { focusListener = undefined; };
    },
    writeTerminalNotification: (sequence) => { if (sequence) notifications.push(sequence); },
    submitPrompt: async () => ({ response: "Fixture result." }),
    ...extra,
  };
  const setup = await testRender(
    React.createElement(TuiApp, {
      options,
      onExit: () => undefined,
      copySelection: async () => ({ kind: "empty" as const }),
      hasCopyableSelection: () => false,
    }),
    { width: 110, height: 34 },
  );
  async function frameWhere(predicate: (frame: string) => boolean): Promise<string> {
    // Native Markdown highlighting is asynchronous; immediate render passes alone do not yield.
    // One time deadline, not a pass count: a loaded machine can starve the Markdown worker.
    return await waitForFrameWhere({
      step: async () => {
        await settle();
        await setup.renderOnce();
      },
      capture: () => setup.captureCharFrame(),
      predicate,
    });
  }
  async function submit(text: string) {
    await act(async () => {
      await setup.mockInput.typeText(text);
      setup.mockInput.pressEnter();
    });
  }
  return { setup, notifications, frameWhere, submit,
    focus: async (focus: "focused" | "blurred") => act(async () => { focusListener?.(focus); }),
    destroy: () => setup.renderer.destroy(),
  };
}

function request(index: number): PermissionBrokerRequest {
  return {
    requestId: `req-notification-${index}`,
    sessionId: "sess_tui",
    toolCallId: `call-notification-${index}`,
    toolName: "Bash",
    input: { command: `printf fixture-${index}`, description: `Fixture approval ${index}` },
    reason: `Fixture approval ${index}`,
    riskLevel: "medium",
  } as unknown as PermissionBrokerRequest;
}

test("turn completion notifies after blur and suppresses delivery after focus returns", async () => {
  let answer = 0;
  const app = await renderApp({ submitPrompt: async () => ({ response: `Answer ${++answer}.` }) });
  try {
    await app.frameWhere((text) => text.includes("Type a prompt"));
    await app.focus("blurred");
    await app.submit("first prompt");
    await app.frameWhere((text) => text.includes("Answer 1."));
    assert.deepEqual(app.notifications, ["\u0007"]);
    await app.focus("focused");
    await app.submit("second prompt");
    await app.frameWhere((text) => text.includes("Answer 2."));
    assert.deepEqual(app.notifications, ["\u0007"]);
  } finally { app.destroy(); }
});

test("a terminal without focus reports stays quiet", async () => {
  const app = await renderApp();
  try {
    await app.frameWhere((text) => text.includes("Type a prompt"));
    await app.submit("unknown focus");
    await app.frameWhere((text) => text.includes("Fixture result."));
    assert.deepEqual(app.notifications, []);
  } finally { app.destroy(); }
});

for (const failure of ["result", "rejection"] as const) {
  test(`a failed ${failure} does not emit the completion notification`, async () => {
    const app = await renderApp({ submitPrompt: async () => {
      if (failure === "rejection") throw new Error("Fixture submission failed.");
      return { response: "Fixture command failed.", exitCode: 1 };
    } });
    try {
      await app.frameWhere((text) => text.includes("Type a prompt"));
      await app.focus("blurred");
      await app.submit("failing prompt");
      await app.frameWhere((text) => text.includes(failure === "result"
        ? "Fixture command failed." : "Fixture submission failed."));
      assert.deepEqual(app.notifications, []);
    } finally { app.destroy(); }
  });
}

test("an interrupted turn that resolves does not emit completion", async () => {
  let aborted = false;
  const app = await renderApp({ submitPrompt: async (_prompt, options) =>
    new Promise((resolve) => options.abortSignal.addEventListener("abort", () => {
      aborted = true;
      resolve({ response: "Fixture interrupted result." });
    }, { once: true })) });
  try {
    await app.frameWhere((text) => text.includes("Type a prompt"));
    await app.focus("blurred");
    await app.submit("interrupt this prompt");
    await app.frameWhere((text) => text.includes("esc to interrupt"));
    await act(async () => app.setup.mockInput.pressEscape());
    await app.frameWhere((text) => text.includes("Fixture interrupted result."));
    assert.equal(aborted, true);
    assert.deepEqual(app.notifications, []);
  } finally { app.destroy(); }
});

for (const mode of ["blurred", "focused", "off"] as const) {
  test(`an approval queue in ${mode} mode obeys focus/off and notifies once`, async () => {
    const decisions: string[] = [];
    const app = await renderApp({
      ...(mode === "off" ? { preferences: { notifications: { method: "off", when: "always" } } } : {}),
      submitPrompt: async (_prompt, options) => {
        const answers = await Promise.all([1, 2].map((index) => options.requestPermission!(request(index))));
        decisions.push(...answers.map((answer) => answer.decision));
        return { response: "Fixture approvals answered." };
      },
    });
    try {
      await app.frameWhere((text) => text.includes("Type a prompt"));
      await app.focus(mode === "focused" ? "focused" : "blurred");
      await app.submit("ask two approvals");
      const first = await app.frameWhere((text) => text.includes("Fixture approval 1"));
      assert.match(first, /> Deny/u);
      assert.deepEqual(app.notifications, mode === "blurred" ? ["\u0007"] : []);
      await act(async () => app.setup.mockInput.pressEnter());
      await app.frameWhere((text) => text.includes("Fixture approval 2"));
      assert.deepEqual(app.notifications, mode === "blurred" ? ["\u0007"] : []);
      await act(async () => app.setup.mockInput.pressEnter());
      await app.frameWhere((text) => text.includes("Fixture approvals answered."));
      assert.deepEqual(decisions, ["deny", "deny"]);
      assert.deepEqual(app.notifications, mode === "blurred" ? ["\u0007", "\u0007"] : []);
    } finally { app.destroy(); }
  });
}

test("macos posts one native banner per notification and writes no terminal bytes", async () => {
  const banners: Array<{ title: string; text: string }> = [];
  const app = await renderApp({
    preferences: { notifications: { method: "auto", when: "unfocused" } },
    terminalEnv: { TERM: "xterm-256color", TERM_PROGRAM: "Apple_Terminal" },
    postMacosNotification: async (notification) => { banners.push(notification); return true; },
  });
  try {
    await app.frameWhere((text) => text.includes("Type a prompt"));
    await app.focus("blurred");
    await app.submit("apple terminal prompt");
    await app.frameWhere((text) => text.includes("Fixture result."));
    await app.frameWhere(() => banners.length > 0);
    assert.deepEqual(banners, [{ title: "Orvlet", text: "Orvlet: the turn finished." }]);
    assert.deepEqual(app.notifications, []);
    await app.focus("focused");
    await app.submit("focused prompt");
    await app.frameWhere((text) => (text.match(/Fixture result\./gu) ?? []).length >= 2);
    assert.equal(banners.length, 1);
  } finally { app.destroy(); }
});

for (const failure of ["false", "throw"] as const) {
  test(`a macos banner that cannot be posted (${failure}) falls back to the bell`, async () => {
    let attempts = 0;
    const app = await renderApp({
      preferences: { notifications: { method: "macos", when: "unfocused" } },
      postMacosNotification: async () => {
        attempts += 1;
        if (failure === "throw") throw new Error("osascript missing");
        return false;
      },
    });
    try {
      await app.frameWhere((text) => text.includes("Type a prompt"));
      await app.focus("blurred");
      await app.submit("fallback prompt");
      await app.frameWhere((text) => text.includes("Fixture result."));
      await app.frameWhere(() => app.notifications.length > 0);
      assert.equal(attempts, 1);
      assert.deepEqual(app.notifications, ["\u0007"]);
    } finally { app.destroy(); }
  });
}

test("macos without a poster (not macOS) rings the bell", async () => {
  const app = await renderApp({ preferences: { notifications: { method: "macos", when: "unfocused" } } });
  try {
    await app.frameWhere((text) => text.includes("Type a prompt"));
    await app.focus("blurred");
    await app.submit("no poster prompt");
    await app.frameWhere((text) => text.includes("Fixture result."));
    assert.deepEqual(app.notifications, ["\u0007"]);
  } finally { app.destroy(); }
});
