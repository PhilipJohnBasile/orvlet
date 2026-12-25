// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/tui-suspend.row1917.test.ts
// Row 1917: Ctrl+Z suspends the terminal UI to the shell and `fg` restores it. This file proves the
// sequencing with a fake renderer and fake process; cli/test/tui-suspend-pty.row1917.test.ts proves it
// with the real renderer in a real job-control shell.
import assert from "node:assert/strict";
import { test } from "node:test";
import { keyMatchesAction, resolveTuiKeymap } from "../src/app-keymap.ts";
import { createTuiSuspend, type TuiSuspendEnvironment } from "../src/tui-suspend.ts";

function harness(overrides: Partial<TuiSuspendEnvironment> = {}) {
  const log: string[] = [];
  let continueListener: (() => void) | undefined;
  let destroyed = false;
  const renderer = { suspend: () => log.push("renderer.suspend"), resume: () => log.push("renderer.resume") };
  const env: TuiSuspendEnvironment = {
    platform: "darwin",
    pid: 4242,
    kill: (pid, signal) => void log.push(`kill ${pid} ${signal}`),
    onContinue: (listener) => {
      continueListener = listener;
      log.push("listen SIGCONT");
      return () => {
        continueListener = undefined;
        log.push("unlisten SIGCONT");
      };
    },
    isDestroyed: () => destroyed,
    ...overrides,
  };
  return {
    log,
    suspend: createTuiSuspend(renderer, env),
    cont: () => continueListener?.(),
    destroy: () => {
      destroyed = true;
    },
  };
}

test("Ctrl+Z is the default suspend key and can be rebound", () => {
  const { keymap } = resolveTuiKeymap(undefined);
  assert.ok(keyMatchesAction(keymap, "suspend", { name: "z", ctrl: true, meta: false, shift: false }));
  const custom = resolveTuiKeymap({ suspend: ["ctrl+o"] });
  assert.ok(keyMatchesAction(custom.keymap, "suspend", { name: "o", ctrl: true, meta: false, shift: false }));
  assert.ok(!keyMatchesAction(custom.keymap, "suspend", { name: "z", ctrl: true, meta: false, shift: false }));
});

test("the screen is released before the process stops and repainted after SIGCONT", () => {
  const { log, suspend, cont } = harness();
  assert.equal(suspend(), true);
  assert.deepEqual(log, ["listen SIGCONT", "renderer.suspend", "kill 4242 SIGTSTP"]);
  cont();
  assert.deepEqual(log.slice(3), ["unlisten SIGCONT", "renderer.resume"]);
});

test("a second Ctrl+Z while suspended does nothing, and the UI can be suspended again after fg", () => {
  const { log, suspend, cont } = harness();
  assert.equal(suspend(), true);
  assert.equal(suspend(), false);
  assert.equal(log.filter((entry) => entry.startsWith("kill")).length, 1);
  cont();
  assert.equal(suspend(), true);
  assert.equal(log.filter((entry) => entry.startsWith("kill")).length, 2);
});

test("an unsupported platform or a failed signal leaves the screen as it was", () => {
  const windows = harness({ platform: "win32" });
  assert.equal(windows.suspend(), false);
  assert.deepEqual(windows.log, []);
  const failing = harness({
    kill: () => {
      throw new Error("EPERM");
    },
  });
  assert.equal(failing.suspend(), false);
  assert.deepEqual(failing.log, ["listen SIGCONT", "renderer.suspend", "unlisten SIGCONT", "renderer.resume"]);
});

test("a UI that was closed while stopped is not repainted", () => {
  const { log, suspend, cont, destroy } = harness();
  suspend();
  destroy();
  cont();
  assert.ok(!log.includes("renderer.resume"));
});
