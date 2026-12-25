import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { PassThrough } from "node:stream";
import { createTestRenderer } from "@mbears/opentui-core/testing";
import { runTuiWithRenderer } from "../src/tui.js";
import type { TuiOptions } from "../src/types.js";
import { renderToStaticMarkup } from "react-dom/server";
import type { ToolTranscriptPart } from "../src/app-model.js";
import { ToolTranscriptPartView } from "../src/app-tool-components.js";
import { handleSecretsCommand, resetTuiSecretDisplayForTests, SECRETS_REVEAL_WARNING } from "../src/app-secret-display.js";
const secret = "sk-proj-B5mN8tQ2xVr3Jc7Wp6Ld9Hy4";
const part: ToolTranscriptPart = { type: "tool", toolCallId: "restored-interaction", toolName: "Read", status: "failed",
  title: `TOKEN=${secret}`, detailLines: ["command: echo TOKEN=••••••••"], revealDetailLines: [`command: echo TOKEN=${secret}`],
  output: `API_KEY=${secret}`, error: `Authorization: Bearer ${secret}`, resultDisplay: { title: `Diff TOKEN=${secret}`,
    filePath: `/fixture/credential-${secret}.txt`, lines: [{ text: `+TOKEN=${secret}`, tone: "addition" }] } };
const render = () => renderToStaticMarkup(<ToolTranscriptPartView part={part} />);
test("restored TUI transcript follows actual double-confirm, expiry, hide and fresh-session masking", () => {
  resetTuiSecretDisplayForTests(); const before = JSON.stringify(part);
  try {
    assert.equal(render().includes(secret), false);
    assert.equal(handleSecretsCommand("/secrets show", 1000)?.changed, false);
    assert.equal(render().includes(secret), false);
    assert.equal(handleSecretsCommand("/secrets show", 31001)?.changed, false, "expired confirmation starts again");
    assert.equal(render().includes(secret), false);
    assert.equal(handleSecretsCommand("/secrets show", 31002)?.changed, true);
    assert.equal(render().includes(secret), true);
    assert.equal(handleSecretsCommand("/secrets hide", 31003)?.changed, true);
    assert.equal(render().includes(secret), false);
    handleSecretsCommand("/secrets show", 31004); handleSecretsCommand("/secrets show", 31005);
    assert.equal(render().includes(secret), true);
    resetTuiSecretDisplayForTests(); assert.equal(render().includes(secret), false);
    assert.equal(JSON.stringify(part), before);
  } finally { resetTuiSecretDisplayForTests(); }
});


type WarningRenderer = Awaited<ReturnType<typeof createTestRenderer>>;
const yieldFrame = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function warningFrame(setup: WarningRenderer, matches: (frame: string) => boolean): Promise<string> {
  let frame = "";
  for (let attempt = 0; attempt < 300; attempt += 1) {
    await yieldFrame(10);
    await setup.renderOnce();
    frame = setup.captureCharFrame();
    if (matches(frame)) return frame;
  }
  throw new Error(`Timed out waiting for the actual warning frame:\n${frame}`);
}

for (const scenario of [
  { name: "narrow terminal", width: 90, height: 28, hideSidebar: false },
  { name: "wide visible sidebar", width: 160, height: 40, hideSidebar: false },
  { name: "wide collapsed sidebar", width: 160, height: 40, hideSidebar: true },
]) {
  test(`complete reveal warning remains visible while typing with ${scenario.name}`, { timeout: 30_000 }, async () => {
    resetTuiSecretDisplayForTests();
    const setup = await createTestRenderer({ width: scenario.width, height: scenario.height, exitOnCtrlC: false });
    const submitted: string[] = [];
    const stream = new PassThrough() as unknown as NodeJS.WriteStream;
    const restored = [{ id: "owned-warning-tool", content: "", role: "agent" as const, parts: [{
      type: "tool" as const, toolCallId: "owned-warning-call", toolName: "Bash", status: "completed" as const,
      input: { command: `echo TOKEN=${secret}` }, output: `TOKEN=${secret}`,
    }] }];
    const before = JSON.stringify(restored);
    const options: TuiOptions = {
      noColor: true, stderr: stream, stdout: stream, stdin: new PassThrough() as unknown as NodeJS.ReadStream,
      workspaceDirectory: "/owned/warning-fixture", initialMode: "build", initialModel: "fixture/model",
      initialResult: { response: "", restoredMessages: restored },
      submitPrompt: async (prompt) => { submitted.push(typeof prompt === "string" ? prompt : prompt.text); return { response: "Unexpected submission" }; },
    };
    const exited = runTuiWithRenderer(options, setup.renderer);
    const mainWidth = scenario.width > 120 && !scenario.hideSidebar ? scenario.width - 42 : scenario.width;
    const mainText = (frame: string) => frame.split("\n").map((line) => line.slice(0, mainWidth)).join("\n").replace(/\s+/gu, " ").trim();
    const completeWarning = (frame: string) => mainText(frame).includes(SECRETS_REVEAL_WARNING);
    const ordinaryCommand = async (command: string) => {
      await setup.mockInput.typeText(command);
      await warningFrame(setup, (frame) => frame.includes(command));
      setup.mockInput.pressEnter();
    };
    try {
      await warningFrame(setup, (frame) => frame.includes("Type a prompt") && frame.includes("echo TOKEN="));
      await yieldFrame(100);
      if (scenario.hideSidebar) {
        setup.mockInput.pressKey("x", { ctrl: true });
        await warningFrame(setup, (frame) => frame.includes("Press B for sidebar"));
        setup.mockInput.pressKey("b");
        await warningFrame(setup, (frame) => !frame.includes("Status") && frame.includes("Type a prompt"));
      }
      await ordinaryCommand("/secrets show");
      const warning = await warningFrame(setup, completeWarning);
      assert.ok(mainText(warning).includes("this terminal and its scrollback"));
      assert.ok(mainText(warning).includes("Type /secrets show again within 30 seconds to confirm."));
      assert.equal(warning.includes(secret), false, "warning does not reveal restored command or output");
      await setup.mockInput.typeText("/secrets hide");
      const typing = await warningFrame(setup, (frame) => frame.includes("/secrets hide") && completeWarning(frame));
      assert.equal(typing.includes(secret), false, "notice stays complete while a cancellation command is typed");
      setup.mockInput.pressEnter();
      const cancelled = await warningFrame(setup, (frame) => !completeWarning(frame) && frame.includes("Type a prompt"));
      assert.equal(cancelled.includes(secret), false, "ordinary Hide cancels without revealing");
      await ordinaryCommand("/secrets show");
      await warningFrame(setup, completeWarning);
      await setup.mockInput.typeText("/secrets show");
      await warningFrame(setup, (frame) => frame.includes("/secrets show") && completeWarning(frame));
      setup.mockInput.pressEnter();
      const shown = await warningFrame(setup, (frame) => !completeWarning(frame) && frame.includes(secret));
      assert.ok(shown.split(secret).length - 1 >= 2, "confirmation reveals actual command and output, not the notice alone");
      await ordinaryCommand("/secrets hide");
      await warningFrame(setup, (frame) => !completeWarning(frame) && !frame.includes(secret) && frame.includes("Type a prompt"));
      assert.equal(JSON.stringify(restored), before, "display and notice do not mutate restored raw tool data");
      assert.deepEqual(submitted, [], "local reveal commands never submit a model prompt");
      setup.mockInput.pressKey("c", { ctrl: true });
      await warningFrame(setup, (frame) => frame.includes("Press Ctrl-C again to exit."));
      setup.mockInput.pressKey("c", { ctrl: true });
      assert.equal(await exited, 0, "ordinary input confirmation exits positively");
    } finally {
      setup.renderer.destroy();
      await exited;
      resetTuiSecretDisplayForTests();
    }
  });
}
