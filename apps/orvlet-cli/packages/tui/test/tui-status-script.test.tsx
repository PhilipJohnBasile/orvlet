import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  TuiStatusLineScript,
  TuiStatusLineScriptInput,
  TuiStatusLineScriptResult,
  TuiStatusLineScriptRunner,
} from "@orvlet/contracts";
import { testRender } from "@mbears/opentui-react/test-utils";
import React, { act } from "react";
import { InputComposerStatus } from "../src/app-input-status.tsx";
import { useTuiStatusScript } from "../src/app-status-script.ts";
import { EMPTY_TUI_SESSION_COST } from "../src/app-session-cost.ts";
import { applyTuiPreferenceChanges, resolveTuiPreferences } from "../src/app-preferences.ts";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const metadata: TuiStatusLineScriptInput = {
  version: 1,
  workspaceDirectory: "/fixture",
  model: "builtin-model",
  effort: "medium",
  busy: false,
  approvalsWaiting: 0,
};
async function harness(runner?: TuiStatusLineScriptRunner) {
  let update!: React.Dispatch<
    React.SetStateAction<{
      argv: TuiStatusLineScript;
      input: TuiStatusLineScriptInput;
      ownerRevision?: number;
    }>
  >;
  function View() {
    const [state, setState] = React.useState<{
      argv: TuiStatusLineScript;
      input: TuiStatusLineScriptInput;
      ownerRevision?: number;
    }>({ argv: null, input: metadata });
    update = setState;
    const display = useTuiStatusScript(runner, state.argv, state.input, state.ownerRevision);
    return React.createElement(InputComposerStatus, {
      model: state.input.model,
      thoughtLevel: "medium",
      contentWidth: 70,
      statusLine: ["model"],
      statusLineData: { model: state.input.model, effort: "medium", cost: EMPTY_TUI_SESSION_COST },
      statusScript: display,
    });
  }
  const setup = await testRender(React.createElement(View), { width: 70, height: 3 });
  return {
    ...setup,
    update: async (argv: TuiStatusLineScript, input = metadata, ownerRevision = 0) => {
      await act(async () => update({ argv, input, ownerRevision }));
      await act(async () => delay(140));
    },
  };
}

test("disabled means no invocation; changed metadata supersedes; stale reply and unmount cannot update the status", async () => {
  const calls: Array<{
    input: TuiStatusLineScriptInput;
    signal: AbortSignal;
    resolve: (value: TuiStatusLineScriptResult) => void;
  }> = [];
  const setup = await harness(
    (_argv, input, signal) => new Promise((resolve) => calls.push({ input, signal, resolve })),
  );
  const argv: TuiStatusLineScript = ["explicit-script"];
  try {
    await delay(150);
    assert.equal(calls.length, 0);
    await setup.waitForFrame((text) => text.includes("builtin-model"));
    await setup.update(argv);
    await setup.waitFor(() => calls.length === 1);
    await setup.update(argv, { ...metadata, model: "updated-model" });
    assert.equal(calls[0]!.signal.aborted, true);
    await setup.waitFor(() => calls.length === 2);
    await act(async () =>
      calls[1]!.resolve({ status: "ok", text: "CURRENT STATUS " + String.fromCodePoint(0x754c).repeat(100) }),
    );
    const frame = await setup.waitForFrame((text) => text.includes("CURRENT STATUS"));
    assert.ok(frame.length < 300, "long script output stays in the bounded status row");
    await act(async () => calls[0]!.resolve({ status: "ok", text: "STALE STATUS" }));
    await delay(100);
    assert.doesNotMatch(
      await setup.waitForFrame((text) => text.includes("CURRENT STATUS")),
      /STALE/u,
    );
    await setup.update(argv, { ...metadata, model: "updated-model" }, 1);
    await setup.waitFor(() => calls.length === 3);
    assert.doesNotMatch(
      await setup.waitForFrame((text) => text.includes("updated-model")),
      /CURRENT STATUS/u,
    );
    await act(async () => setup.renderer.destroy());
    assert.equal(calls[2]!.signal.aborted, true);
    calls[2]!.resolve({ status: "ok", text: "AFTER UNMOUNT" });
  } finally {
    await act(async () => setup.renderer.destroy());
  }
});

test("failure visibly preserves built-in status and suspends retries until explicit reconfiguration; disabling cancels", async () => {
  let count = 0;
  let lastSignal: AbortSignal | undefined;
  let release: ((value: TuiStatusLineScriptResult) => void) | undefined;
  const setup = await harness(async (_argv, _input, signal) => {
    ++count;
    lastSignal = signal;
    if (count === 1) return { status: "error", reason: "timed out" };
    return new Promise((resolve) => {
      release = resolve;
    });
  });
  const argv: TuiStatusLineScript = ["explicit-script"];
  try {
    await setup.update(argv);
    const failed = await setup.waitForFrame((text) => text.includes("suspended"));
    assert.match(failed, /timed out/u);
    assert.match(failed, /builtin-model/u);
    await setup.update(argv, { ...metadata, busy: true });
    await delay(200);
    assert.equal(count, 1);
    await setup.update([...argv]);
    await setup.waitFor(() => count === 2);
    await setup.update(null);
    assert.equal(lastSignal?.aborted, true);
    release?.({ status: "ok", text: "DISABLED LATE RESULT" });
    const normal = await setup.waitForFrame(
      (text) => text.includes("builtin-model") && !text.includes("suspended"),
    );
    assert.doesNotMatch(normal, /DISABLED/u);
  } finally {
    await act(async () => setup.renderer.destroy());
  }
});

test("unavailable host reports fallback and a blank successful script hides only the custom status row", async () => {
  const unavailable = await harness();
  try {
    await unavailable.update(["explicit-script"]);
    await unavailable.waitForFrame(
      (text) => text.includes("unavailable") && text.includes("builtin-model"),
    );
  } finally {
    await act(async () => unavailable.renderer.destroy());
  }
  const broken = await harness(() => {
    throw new Error("private failure details");
  });
  try {
    await broken.update(["explicit-script"]);
    const failure = await broken.waitForFrame(
      (text) => text.includes("command failed") && text.includes("builtin-model"),
    );
    assert.doesNotMatch(failure, /private failure/u);
  } finally {
    await act(async () => broken.renderer.destroy());
  }
  const blank = await harness(async () => ({ status: "ok", text: "" }));
  try {
    await blank.update(["explicit-script"]);
    await blank.waitForFrame((text) => !text.includes("builtin-model"));
  } finally {
    await act(async () => blank.renderer.destroy());
  }
  const preferences = resolveTuiPreferences({
    statusLineScript: ["Node", "Mixed Case", ""],
  }).preferences;
  assert.deepEqual(preferences.statusLineScript, ["Node", "Mixed Case", ""]);
  assert.equal(
    applyTuiPreferenceChanges(preferences, { statusLineScript: null }).statusLineScript,
    null,
  );
});
