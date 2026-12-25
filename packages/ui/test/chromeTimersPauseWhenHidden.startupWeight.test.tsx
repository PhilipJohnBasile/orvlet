import "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { useBackgroundTicker } from "../src/hooks/useBackgroundActivity.js";
import { useDeveloperToolsVisibility } from "../src/hooks/useDeveloperToolsVisibility.js";
import { TaskRowStatusLabel, taskStatusClockCount } from "../src/sidebar-tasks/TaskRowStatusLabel.js";
import { TASK_STATUS_CLOCK_STALE_MS } from "../src/lib/taskRowStatus.js";

let visibility: DocumentVisibilityState = "visible";
Object.defineProperty(document, "visibilityState", {
  configurable: true,
  get: () => visibility,
});

function setVisibility(next: DocumentVisibilityState) {
  visibility = next;
  document.dispatchEvent(new Event("visibilitychange"));
}

async function mount(element: React.ReactElement) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(element));
  return {
    container,
    rerender: (next: React.ReactElement) => act(async () => root.render(next)),
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

test("the shared ticker does not fire while the document is hidden and catches up on resume", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  let ticks = 0;
  function Probe() {
    useBackgroundTicker(() => {
      ticks += 1;
    }, 1_000);
    return null;
  }
  const view = await mount(<Probe />);
  try {
    assert.equal(ticks, 0, "no leading call by default");
    await act(async () => mock.timers.tick(3_000));
    assert.equal(ticks, 3);

    await act(async () => setVisibility("hidden"));
    await act(async () => mock.timers.tick(10_000));
    assert.equal(ticks, 3, "no tick while hidden");

    await act(async () => setVisibility("visible"));
    assert.equal(ticks, 4, "one catch-up call on resume");
    await act(async () => mock.timers.tick(1_000));
    assert.equal(ticks, 5);
  } finally {
    await view.unmount();
    mock.timers.reset();
    visibility = "visible";
  }
});

test("a null interval stops the ticker; leading calls once at start", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  let ticks = 0;
  function Probe({ interval }: { interval: number | null }) {
    useBackgroundTicker(() => {
      ticks += 1;
    }, interval, { leading: true });
    return null;
  }
  const view = await mount(<Probe interval={null} />);
  try {
    await act(async () => mock.timers.tick(5_000));
    assert.equal(ticks, 0);
    await view.rerender(<Probe interval={1_000} />);
    assert.equal(ticks, 1, "leading call");
    await act(async () => mock.timers.tick(2_000));
    assert.equal(ticks, 3);
  } finally {
    await view.unmount();
    mock.timers.reset();
  }
});

test("task row status clocks are dropped after the last row unmounts", async () => {
  const before = taskStatusClockCount();
  mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  try {
    const first = await mount(<TaskRowStatusLabel statusKey="ws|task-1" kind="working" label="Working" />);
    const second = await mount(<TaskRowStatusLabel statusKey="ws|task-1" kind="working" label="Working" />);
    assert.equal(taskStatusClockCount(), before + 1);
    await first.unmount();
    await act(async () => mock.timers.tick(TASK_STATUS_CLOCK_STALE_MS));
    assert.equal(taskStatusClockCount(), before + 1, "kept while another row still shows it");

    await second.unmount();
    assert.equal(taskStatusClockCount(), before + 1, "kept through a quick remount window");
    await act(async () => mock.timers.tick(TASK_STATUS_CLOCK_STALE_MS));
    assert.equal(taskStatusClockCount(), before, "dropped once stale");
  } finally {
    mock.timers.reset();
  }
});

test("a quick remount keeps the task's status clock", async () => {
  const before = taskStatusClockCount();
  mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  try {
    const row = await mount(<TaskRowStatusLabel statusKey="ws|task-2" kind="working" label="Working" />);
    await row.unmount();
    const again = await mount(<TaskRowStatusLabel statusKey="ws|task-2" kind="working" label="Working" />);
    await act(async () => mock.timers.tick(TASK_STATUS_CLOCK_STALE_MS * 2));
    assert.equal(taskStatusClockCount(), before + 1);
    await again.unmount();
    await act(async () => mock.timers.tick(TASK_STATUS_CLOCK_STALE_MS));
    assert.equal(taskStatusClockCount(), before);
  } finally {
    mock.timers.reset();
  }
});

test("developer tools visibility has no poll and picks up a same-window write on the next pointer press", async () => {
  window.localStorage.removeItem("orvlet:developer-tools:enabled");
  const intervalSpy = mock.method(window, "setInterval");
  const globalIntervalSpy = mock.method(globalThis, "setInterval");
  let enabled = false;
  function Probe() {
    enabled = useDeveloperToolsVisibility();
    return null;
  }
  const view = await mount(<Probe />);
  try {
    assert.equal(enabled, false);
    assert.equal(intervalSpy.mock.callCount(), 0);
    assert.equal(globalIntervalSpy.mock.callCount(), 0);
    window.localStorage.setItem("orvlet:developer-tools:enabled", "1");
    await act(async () => {
      window.dispatchEvent(new window.Event("pointerdown"));
    });
    assert.equal(enabled, true);
  } finally {
    await view.unmount();
    intervalSpy.mock.restore();
    globalIntervalSpy.mock.restore();
    window.localStorage.removeItem("orvlet:developer-tools:enabled");
  }
});
