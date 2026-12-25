// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/tui-startup-typeahead.test.ts
// specs/tui.md, "Typing while the TUI starts": keys typed on the startup screen become the first
// draft, and a draft queued with Enter is submitted once when the runtime is ready. The real
// renderer lifecycle (runTuiWithRenderer) runs in OpenTUI's test renderer; no terminal is needed.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { createTestRenderer } from "@mbears/opentui-core/testing";
import { applyTuiStartupKey, EMPTY_TUI_STARTUP_DRAFT } from "../src/app-startup.tsx";
import { runTuiWithRenderer } from "../src/tui.tsx";
import type { TuiOptions, TuiStartupOptions } from "../src/types.ts";

const key = (name: string, mods: Partial<{ ctrl: boolean; shift: boolean; sequence: string }> = {}) => ({
  name,
  ctrl: false,
  meta: false,
  shift: false,
  ...mods,
});
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Setup = Awaited<ReturnType<typeof createTestRenderer>>;

/**
 * The lifecycle renders through a plain React root (no act environment), so React commits on its
 * own scheduler: yield to it between renders instead of polling synchronously.
 */
async function waitFrame(setup: Setup, predicate: (frame: string) => boolean, attempts = 300): Promise<string> {
  let frame = "";
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await sleep(10);
    await setup.renderOnce();
    frame = setup.captureCharFrame();
    if (predicate(frame)) return frame;
  }
  throw new Error(`Timed out waiting for the frame. Last frame:\n${frame}`);
}

test("the startup draft: typing, Backspace, Ctrl+U, new lines, queueing and unqueueing", () => {
  let draft = EMPTY_TUI_STARTUP_DRAFT;
  for (const char of "fix it") draft = applyTuiStartupKey(draft, key(char === " " ? "space" : char, { sequence: char }));
  assert.deepEqual(draft, { text: "fix it", queued: false });
  draft = applyTuiStartupKey(draft, key("backspace"));
  assert.equal(draft.text, "fix i");
  draft = applyTuiStartupKey(draft, key("return", { shift: true }));
  assert.equal(draft.text, "fix i\n");
  draft = applyTuiStartupKey(draft, key("return"));
  assert.equal(draft.queued, true);
  // Typing is ignored while queued; Backspace unqueues without deleting.
  assert.equal(applyTuiStartupKey(draft, key("x", { sequence: "x" })), draft);
  draft = applyTuiStartupKey(draft, key("backspace"));
  assert.deepEqual(draft, { text: "fix i\n", queued: false });
  assert.deepEqual(applyTuiStartupKey(draft, key("u", { ctrl: true })), EMPTY_TUI_STARTUP_DRAFT);
  // Enter on an empty draft queues nothing; arrows and control keys are ignored.
  assert.equal(applyTuiStartupKey(EMPTY_TUI_STARTUP_DRAFT, key("return")).queued, false);
  assert.equal(applyTuiStartupKey(draft, key("up", { sequence: "\u001b[A" })), draft);
  assert.equal(applyTuiStartupKey(draft, key("a", { ctrl: true })), draft);
});

async function startWithTypeahead(
  input: (setup: Awaited<ReturnType<typeof createTestRenderer>>) => Promise<void>,
  dimensions = { width: 90, height: 28 },
) {
  const setup = await createTestRenderer({ ...dimensions, exitOnCtrlC: false });
  const submitted: string[] = [];
  let ready: (value: TuiStartupOptions) => void = () => undefined;
  const startup = new Promise<TuiStartupOptions>((resolve) => {
    ready = resolve;
  });
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  const options: TuiOptions = {
    noColor: true,
    stderr: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    stdout: stream,
    workspaceDirectory: "/work/project",
    loadStartupOptions: () => startup,
    submitPrompt: async (prompt) => {
      submitted.push(typeof prompt === "string" ? prompt : prompt.text);
      return { response: "Answered the queued prompt." };
    },
  };
  const exited = runTuiWithRenderer(options, setup.renderer);
  await waitFrame(setup, (frame) => frame.includes("You can start typing"));
  // Passive effects (the keyboard subscription) run after the first commit.
  await sleep(100);
  try {
    await input(setup);
  } catch (error) {
    setup.renderer.destroy();
    throw error;
  }
  return { setup, submitted, exited, ready: () => ready({ initialMode: "build", initialModel: "fixture/model" }) };
}

test("a prompt queued while starting is submitted once the app is ready", { timeout: 30_000 }, async () => {
  const run = await startWithTypeahead(async (setup) => {
    await setup.mockInput.typeText("explain the build");
    await waitFrame(setup, (frame) => frame.includes("> explain the build"));
    setup.mockInput.pressEnter();
    await waitFrame(setup, (frame) => frame.includes("Queued: sends when Orvlet is ready"));
  });
  try {
    assert.deepEqual(run.submitted, [], "nothing is sent before the runtime is ready");
    run.ready();
    await waitFrame(run.setup, (frame) => frame.includes("Answered the queued prompt."));
    assert.deepEqual(run.submitted, ["explain the build"]);
    await sleep(100);
    assert.equal(run.submitted.length, 1, "submitted exactly once");
  } finally {
    run.setup.renderer.destroy();
  }
  assert.equal(await run.exited, 0);
});

test("an unqueued startup draft lands in the prompt editor without being sent", { timeout: 30_000 }, async () => {
  const run = await startWithTypeahead(async (setup) => {
    await setup.mockInput.typeText("draft only");
    await waitFrame(setup, (frame) => frame.includes("> draft only"));
  });
  try {
    run.ready();
    const frame = await waitFrame(
      run.setup,
      (text) => text.includes("draft only") && !text.includes("You can start typing") && !text.includes("> draft only"),
    );
    assert.match(frame, /draft only/u);
    await sleep(100);
    assert.deepEqual(run.submitted, []);
    // The editor keeps the text: sending it now submits it.
    run.setup.mockInput.pressEnter();
    await waitFrame(run.setup, () => run.submitted.length === 1);
    assert.deepEqual(run.submitted, ["draft only"]);
  } finally {
    run.setup.renderer.destroy();
  }
  await run.exited;
});


test("startup keyboard ownership ends before app draft clearing and ordinary exit", { timeout: 30_000 }, async () => {
  const run = await startWithTypeahead(async (setup) => {
    await setup.mockInput.typeText("draft retained");
    await waitFrame(setup, (frame) => frame.includes("> draft retained"));
  }, { width: 160, height: 40 });
  let closed = false;
  let observedExitCode: number | undefined;
  void run.exited.then((code) => { closed = true; observedExitCode = code; });
  try {
    run.ready();
    await waitFrame(
      run.setup,
      (frame) => frame.includes("Status") && frame.includes("draft retained") && !frame.includes("You can start typing") && !frame.includes("> draft retained"),
    );
    await sleep(100);
    assert.deepEqual(run.submitted, [], "handoff preserves an unqueued draft without submitting it");
    run.setup.mockInput.pressKey("c", { ctrl: true });
    await sleep(100);
    assert.equal(closed, false, `the startup Ctrl-C handler must no longer own app input; observed exit ${observedExitCode}`);
    await waitFrame(run.setup, (frame) => frame.includes("Status") && frame.includes("Type a prompt") && !frame.includes("draft retained"));
    assert.deepEqual(run.submitted, [], "clearing the handed draft must not submit it");
    run.setup.mockInput.pressKey("c", { ctrl: true });
    await waitFrame(run.setup, (frame) => frame.includes("Press Ctrl-C again to exit."));
    assert.equal(closed, false, "the first empty-draft press only prompts");
    run.setup.mockInput.pressKey("c", { ctrl: true });
    assert.equal(await run.exited, 0, "the normal app confirmation exits positively");
  } finally {
    run.setup.renderer.destroy();
  }
});

test("closing before startup completes retains the original status130", { timeout: 30_000 }, async () => {
  const run = await startWithTypeahead(async () => {});
  try {
    run.setup.mockInput.pressKey("c", { ctrl: true });
    assert.equal(await run.exited, 130);
    assert.deepEqual(run.submitted, []);
  } finally {
    run.setup.renderer.destroy();
  }
});


for (const scenario of [
  { name: "narrow terminal", dimensions: { width: 90, height: 28 }, hideSidebar: false },
  { name: "explicitly hidden wide sidebar", dimensions: { width: 160, height: 40 }, hideSidebar: true },
]) {
  test(`exit confirmation stays visible in the composer with ${scenario.name}`, { timeout: 30_000 }, async () => {
    const run = await startWithTypeahead(async (setup) => {
      await setup.mockInput.typeText("draft retained");
      await waitFrame(setup, (frame) => frame.includes("> draft retained"));
    }, scenario.dimensions);
    let closed = false;
    let observedExitCode: number | undefined;
    void run.exited.then((code) => { closed = true; observedExitCode = code; });
    try {
      run.ready();
      await waitFrame(
        run.setup,
        (frame) => frame.includes("draft retained") && !frame.includes("You can start typing") && !frame.includes("> draft retained"),
      );
      await sleep(100);
      if (scenario.hideSidebar) {
        run.setup.mockInput.pressKey("x", { ctrl: true });
        await waitFrame(run.setup, (frame) => frame.includes("Press B for sidebar"));
        run.setup.mockInput.pressKey("b");
        await waitFrame(run.setup, (frame) => !frame.includes("Status") && frame.includes("draft retained"));
      }
      run.setup.mockInput.pressKey("c", { ctrl: true });
      await sleep(100);
      assert.equal(closed, false, `clearing the draft cannot exit; observed ${observedExitCode}`);
      const cleared = await waitFrame(
        run.setup,
        (frame) => frame.includes("Type a prompt") && !frame.includes("draft retained") && !frame.includes("Status"),
      );
      assert.ok(!cleared.includes("Press Ctrl-C again to exit."), "draft clearing does not arm visible confirmation");
      assert.deepEqual(run.submitted, [], "draft clearing must not submit a prompt");
      run.setup.mockInput.pressKey("c", { ctrl: true });
      const confirmation = await waitFrame(run.setup, (frame) => frame.includes("Press Ctrl-C again to exit."));
      assert.ok(!confirmation.includes("Status"), "confirmation is visible while the sidebar remains hidden");
      assert.equal(closed, false, "the first empty-draft press only prompts");
      run.setup.mockInput.pressKey("c", { ctrl: true });
      assert.equal(await run.exited, 0, "the second ordinary press exits positively");
      assert.deepEqual(run.submitted, [], "exit confirmation must not submit a prompt");
    } finally {
      run.setup.renderer.destroy();
    }
  });
}
