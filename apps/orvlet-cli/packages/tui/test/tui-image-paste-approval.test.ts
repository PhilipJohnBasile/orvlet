// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/tui-image-paste-approval.test.ts
// The rendered TUI (OpenTUI's test renderer, no terminal): Ctrl+V attaches the clipboard image to the
// draft as an `[image #1]` placeholder and the image is sent with the prompt; a tool approval the turn
// asks for is shown in the approval panel with Deny preselected, and choosing with the arrow keys and
// Enter answers it (Allow once, then the default Deny for the next one; Escape also denies). The system clipboard is the external
// boundary: the test's reader returns a PNG.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { testRender } from "@mbears/opentui-react/test-utils";
import React, { act } from "react";
import type { PermissionBrokerRequest, PermissionBrokerResult } from "@orvlet/contracts";
import { TuiApp } from "../src/app.tsx";
import type { TuiOptions, TuiPromptInput } from "../src/types.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Lets the app's asynchronous state updates (the turn, the approval queue) render. */
const settle = () => act(async () => sleep(150));

/** Renders until the frame satisfies the predicate (state set outside key handling needs a render). */
async function frameWhere(setup: Awaited<ReturnType<typeof testRender>>, predicate: (frame: string) => boolean): Promise<string> {
  let frame = "";
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await settle();
    await setup.renderOnce();
    frame = setup.captureCharFrame();
    if (predicate(frame)) return frame;
  }
  throw new Error(`frame never matched:\n${frame}`);
}
// A 1×1 transparent PNG.
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function request(toolName: string, command: string): PermissionBrokerRequest {
  return {
    requestId: `req-${command}`,
    sessionId: "sess_tui",
    toolCallId: `call-${command}`,
    toolName,
    input: { command, description: `Run ${command}` },
    reason: `Run ${command}`,
    riskLevel: "medium",
  } as unknown as PermissionBrokerRequest;
}

test("Ctrl+V attaches a clipboard image and approvals are answered from the panel", async () => {
  const prompts: TuiPromptInput[] = [];
  const decisions: PermissionBrokerResult["decision"][] = [];
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  const options: TuiOptions = {
    noColor: true,
    stderr: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    stdout: stream,
    initialMode: "build",
    initialModel: "fixture/model-a",
    terminalEnv: {},
    readClipboardImage: async () => ({
      dataUrl: `data:image/png;base64,${PNG_BASE64}`,
      mediaType: "image/png",
      sizeBytes: Buffer.from(PNG_BASE64, "base64").length,
    }),
    submitPrompt: async (prompt, submitOptions) => {
      prompts.push(prompt);
      // The turn asks for two approvals, one after the other.
      for (const command of ["ls", "rm -rf build"]) {
        const answer = await submitOptions.requestPermission!(request("Bash", command));
        decisions.push(answer.decision);
      }
      return { response: `Approvals: ${decisions.join(", ")}` };
    },
  };
  const setup = await testRender(
    React.createElement(TuiApp, {
      options,
      onExit: () => undefined,
      copySelection: async () => ({ status: "empty" }) as never,
      hasCopyableSelection: () => false,
    }),
    { width: 110, height: 34 },
  );
  try {
    await setup.waitForFrame((text) => text.includes("Type a prompt"), { maxPasses: 400 });
    await act(async () => setup.mockInput.typeText("What is in this picture? "));
    await act(async () => setup.mockInput.pressKey("v", { ctrl: true }));
    await setup.waitForFrame((text) => text.includes("[image #1]"), { maxPasses: 400 });
    await act(async () => setup.mockInput.pressEnter());

    // First approval: the panel names the tool and command; the safe default is Deny, so move up to
    // Allow once and confirm.
    const first = await frameWhere(setup, (text) => text.includes("Approval required: Bash") && text.includes("Exact command only: ls"));
    assert.match(first, /> Deny/u);
    await act(async () => setup.mockInput.pressArrow("up"));
    await act(async () => setup.mockInput.pressArrow("up"));
    await frameWhere(setup, (text) => /> Allow once/u.test(text));
    await act(async () => setup.mockInput.pressEnter());
    // Second approval: Enter on the default denies.
    await frameWhere(setup, (text) => text.includes("Exact command only: rm -rf build"));
    await act(async () => setup.mockInput.pressEnter());
    const done = await frameWhere(setup, (text) => text.includes("Approvals:"));
    assert.deepEqual(decisions, ["allow", "deny"], done);

    assert.equal(prompts.length, 1);
    const sent = prompts[0]!;
    assert.equal(typeof sent, "object");
    const input = sent as Exclude<TuiPromptInput, string>;
    assert.match(input.text, /What is in this picture\?/u);
    assert.equal(input.attachments?.length, 1);
    // The pasted image is sent as an image attachment carrying the clipboard's data URL.
    assert.deepEqual(input.attachments![0], { type: "image", path: "[image #1]", content: `data:image/png;base64,${PNG_BASE64}` });
  } finally {
    setup.renderer.destroy();
  }
});

test("Escape denies a pending approval; no clipboard image leaves the draft unchanged", async () => {
  const decisions: string[] = [];
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  const options: TuiOptions = {
    noColor: true,
    stderr: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    stdout: stream,
    initialModel: "fixture/model-a",
    terminalEnv: {},
    readClipboardImage: async () => null,
    submitPrompt: async (_prompt, submitOptions) => {
      const answer = await submitOptions.requestPermission!(request("Bash", "make deploy"));
      decisions.push(answer.decision);
      return { response: `Answered ${answer.decision}.` };
    },
  };
  const setup = await testRender(
    React.createElement(TuiApp, {
      options,
      onExit: () => undefined,
      copySelection: async () => ({ status: "empty" }) as never,
      hasCopyableSelection: () => false,
    }),
    { width: 110, height: 34 },
  );
  try {
    await setup.waitForFrame((text) => text.includes("Type a prompt"), { maxPasses: 400 });
    await act(async () => setup.mockInput.typeText("deploy it"));
    await act(async () => setup.mockInput.pressKey("v", { ctrl: true }));
    const draft = await frameWhere(setup, (text) => text.includes("deploy it"));
    assert.doesNotMatch(draft, /\[image #/u, "nothing is attached when the clipboard has no image");
    await act(async () => setup.mockInput.pressEnter());
    await frameWhere(setup, (text) => text.includes("make deploy") && text.includes("Allow once"));
    await act(async () => setup.mockInput.pressEscape());
    await frameWhere(setup, (text) => text.includes("Answered deny."));
    assert.deepEqual(decisions, ["deny"]);
  } finally {
    setup.renderer.destroy();
  }
});
