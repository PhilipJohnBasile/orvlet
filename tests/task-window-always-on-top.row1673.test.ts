// Run with: pnpm exec tsx --test tests/task-window-always-on-top.row1673.test.ts
// Row 1673 (specs/desktop-windows.md, "Always on top"): the descriptor carries the flag through
// restore, patches stay strict, the native flag is applied without focusing, and the Window menu
// item is enabled only for a focused task window.
import assert from "node:assert/strict";
import test from "node:test";
import {
  appSettingsPatchSchema,
  appSettingsSchema,
  DesktopCommandIds,
  desktopMenuMessageIds,
  getDesktopMenuMessage,
  recoverTaskWindowDescriptors,
  taskWindowDescriptorSchema,
  type TaskWindowDescriptor,
} from "../packages/shared/src/index.ts";
import { createTaskWindowRestoreCoordinator } from "../packages/desktop/src/main/desktopTaskWindowRestore.ts";
import {
  applyTaskWindowAlwaysOnTop,
  TASK_WINDOW_ALWAYS_ON_TOP_DEFAULT_ACCELERATOR,
  TASK_WINDOW_ALWAYS_ON_TOP_LEVEL,
  taskWindowAlwaysOnTopMenuState,
} from "../packages/desktop/src/main/desktopTaskWindowAlwaysOnTop.ts";

const base: TaskWindowDescriptor = {
  kind: "local",
  taskId: "task-1",
  workspacePath: "/projects/app",
  bounds: { width: 960, height: 760, x: 40, y: 40, maximized: false },
};

test("an always-on-top descriptor round-trips through settings and restore; other values are dropped", () => {
  const floating = { ...base, alwaysOnTop: true as const };
  assert.deepEqual(taskWindowDescriptorSchema.parse(floating), floating);
  const stored = appSettingsSchema.parse({ desktopTaskWindows: [floating, { ...base, taskId: "task-2" }] });
  assert.equal(stored.desktopTaskWindows?.[0]?.alwaysOnTop, true);
  assert.equal(stored.desktopTaskWindows?.[1]?.alwaysOnTop, undefined);
  // A malformed flag invalidates only its own descriptor on read; a patch is refused outright.
  const recovered = recoverTaskWindowDescriptors([{ ...base, taskId: "bad", alwaysOnTop: "yes" }, floating]);
  assert.deepEqual(recovered.map((item) => item.taskId), ["task-1"]);
  assert.equal(appSettingsPatchSchema.safeParse({ desktopTaskWindows: [{ ...base, alwaysOnTop: false }] }).success, false);
  assert.equal(appSettingsPatchSchema.safeParse({ desktopTaskWindows: [floating] }).success, true);
});

test("restoration hands the stored flag to the opener", async () => {
  const opened: TaskWindowDescriptor[] = [];
  const owner = { token: {}, workspacePaths: new Set([base.workspacePath]) };
  const coordinator = createTaskWindowRestoreCoordinator({
    initial: [{ ...base, alwaysOnTop: true }],
    persist: async () => {},
    owner: () => owner,
    lookup: async () => "available",
    open: (_id, target) => {
      opened.push(target);
      return true;
    },
    onPersistenceError() {},
  });
  coordinator.ready(1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(opened.length, 1);
  assert.equal(opened[0]?.alwaysOnTop, true);
});

function windowDouble() {
  const calls: string[] = [];
  let onTop = false;
  let destroyed = false;
  return {
    calls,
    destroy: () => {
      destroyed = true;
    },
    win: {
      isDestroyed: () => destroyed,
      isAlwaysOnTop: () => onTop,
      setAlwaysOnTop(flag: boolean, level?: string) {
        calls.push(`setAlwaysOnTop:${flag}:${level ?? ""}`);
        onTop = flag;
      },
      // Present so a regression that focuses or shows the window would be recorded.
      focus: () => calls.push("focus"),
      show: () => calls.push("show"),
      moveTop: () => calls.push("moveTop"),
    },
  };
}

test("applying the flag uses the floating level and never focuses, shows or raises the window", () => {
  const double = windowDouble();
  assert.equal(applyTaskWindowAlwaysOnTop(double.win, true), true);
  assert.equal(applyTaskWindowAlwaysOnTop(double.win, false), false);
  assert.deepEqual(double.calls, [`setAlwaysOnTop:true:${TASK_WINDOW_ALWAYS_ON_TOP_LEVEL}`, "setAlwaysOnTop:false:"]);
  double.destroy();
  assert.equal(applyTaskWindowAlwaysOnTop(double.win, true), false);
  assert.equal(double.calls.length, 2);
});

test("the Window menu item is enabled only for a focused task window and mirrors its state", () => {
  assert.deepEqual(taskWindowAlwaysOnTopMenuState({ focusedIsTaskWindow: false, focusedAlwaysOnTop: true }), {
    enabled: false,
    checked: false,
  });
  assert.deepEqual(taskWindowAlwaysOnTopMenuState({ focusedIsTaskWindow: true, focusedAlwaysOnTop: true }), {
    enabled: true,
    checked: true,
  });
  assert.equal(getDesktopMenuMessage("en-US", desktopMenuMessageIds.windowAlwaysOnTop), "Always on Top");
  assert.equal(DesktopCommandIds.ToggleTaskWindowAlwaysOnTop, "toggleTaskWindowAlwaysOnTop");
  assert.equal(TASK_WINDOW_ALWAYS_ON_TOP_DEFAULT_ACCELERATOR, "CmdOrCtrl+Alt+T");
});
