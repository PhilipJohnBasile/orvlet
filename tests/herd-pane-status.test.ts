// Herd pane status (specs/herd.md, "Status"): foreground program detection, terminal titles and
// the tracker's working → done → idle lifecycle.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  foregroundCommand,
  parseProcStatTpgid,
} from "../packages/services/src/herd/adapters/foregroundProcess.ts";
import {
  PaneStatusTracker,
  type OrvletPaneSnapshot,
} from "../packages/services/src/herd/app/paneStatusTracker.ts";
import { lastOscProgress, lastOscTitle } from "../packages/services/src/herd/domain/paneScreen.ts";
import { renderVisibleScreen } from "../packages/services/src/herd/adapters/virtualScreen.ts";
import { terminalTextToLines } from "../packages/services/src/terminal/terminalOutputBuffer.ts";

test("the controlling terminal's foreground group comes from /proc stat, spaces in names included", () => {
  assert.equal(parseProcStatTpgid("4242 (my prog) S 1 4242 4242 34816 5000 4194304 0"), 5000);
  assert.equal(parseProcStatTpgid("4242 (bash) S 1 4242 4242 0 -1 4194304"), null);
});

test("the last OSC 0/2 title is kept", () => {
  assert.equal(
    lastOscTitle("\u001b]0;first\u0007text\u001b]2;⠐ Claude Code\u001b\\more"),
    "⠐ Claude Code",
  );
  assert.equal(lastOscTitle("no title"), "");
});

test("the last OSC 9;4 progress report is kept for the progress rules", () => {
  assert.equal(lastOscProgress("\u001b]9;4;1;-1\u0007work\u001b]9;4;3\u001b\\"), "4;3");
  assert.equal(
    lastOscProgress("\u001b]9;a notification\u0007"),
    "",
    "OSC 9 without 4 is a notification",
  );
});

test("Letta's progress-blocked rule fires from OSC 9;4;3", async () => {
  const pane: OrvletPaneSnapshot = {
    terminalId: "9",
    workspaceKey: "/w",
    cwd: "/w",
    pid: 100,
    raw: "\u001b]9;4;3\u0007> \r\n",
    cols: 80,
    rows: 10,
  };
  const tracker = new PaneStatusTracker({
    listPanes: () => [pane],
    visibleLines: terminalTextToLines,
    renderScreen: renderVisibleScreen,
    foregroundCommand: async () => "letta",
    setInterval: () => ({ cancel: () => undefined }),
  });
  assert.deepEqual(
    (await tracker.sample()).map((view) => [view.agent, view.status]),
    [["letta", "blocked"]],
  );
});

test("the screen is the redrawn screen, not the raw stream", async () => {
  const lines = await renderVisibleScreen(
    "working esc to interrupt\r\n\u001b[1A\u001b[2Kdone\r\n",
    40,
    5,
  );
  assert.deepEqual(lines.filter(Boolean), ["done"]);
});

test("the tracker classifies Claude Code from its screen, latches done and clears it when viewed", async () => {
  const pane: OrvletPaneSnapshot = {
    terminalId: "1",
    workspaceKey: "/w",
    cwd: "/w",
    pid: 100,
    raw: "",
    cols: 80,
    rows: 10,
  };
  let command: string | null = "claude";
  const tracker = new PaneStatusTracker({
    listPanes: () => [pane],
    visibleLines: terminalTextToLines,
    renderScreen: renderVisibleScreen,
    foregroundCommand: async () => command,
    setInterval: () => ({ cancel: () => undefined }),
  });
  pane.raw = "\u001b]0;⠐ Claude Code\u0007> fix it\r\n✻ Thinking… (3s · esc to interrupt)\r\n";
  assert.deepEqual(
    (await tracker.sample()).map((view) => [view.agent, view.status]),
    [["claude", "working"]],
  );
  // The agent redraws in place: cursor up, erase the spinner line, then print the result.
  pane.raw += "\u001b]0;Claude Code\u0007\u001b[1A\u001b[2KDone.\r\n> \r\n";
  assert.equal((await tracker.sample())[0]?.status, "done");
  assert.equal((await tracker.sample())[0]?.status, "done", "done stays until viewed");
  tracker.acknowledge("1");
  assert.equal(tracker.current()[0]?.status, "idle");
  command = "bash";
  assert.deepEqual(
    (await tracker.sample()).map((view) => [view.agent, view.status]),
    [[null, "unknown"]],
  );
});

test("live local and hosted notification events are bounded, typed and never replayed from scrollback", async () => {
  const now = { value: 1_000 };
  const panes: OrvletPaneSnapshot[] = [
    {
      terminalId: "local",
      workspaceKey: "/w",
      cwd: "/w",
      pid: 100,
      raw: `local:${"\u001b]9;Orvlet: approval needed.\u0007"}`,
      cols: 80,
      rows: 10,
    },
    {
      terminalId: "hosted",
      workspaceKey: "/w",
      cwd: "/w",
      pid: 101,
      raw: `hosted:${"\u001b]777;notify;Orvlet;Orvlet: the turn finished.\u0007"}`,
      cols: 80,
      rows: 10,
    },
  ];
  const screens = new Map<string, string[]>([
    ["local", []],
    ["hosted", []],
  ]);
  const listeners = new Map<string, (data: string) => void>();
  const disposed = new Set<string>();
  const tracker = new PaneStatusTracker({
    listPanes: () => panes,
    onDynamicData: (terminalId, listener) => {
      listeners.set(terminalId, listener);
      return {
        dispose: () => {
          listeners.delete(terminalId);
          disposed.add(terminalId);
        },
      };
    },
    visibleLines: terminalTextToLines,
    renderScreen: async (raw) => screens.get(raw.startsWith("hosted:") ? "hosted" : "local") ?? [],
    foregroundCommand: async () => "claude",
    setInterval: () => ({ cancel: () => undefined }),
    now: () => now.value,
  });

  const stop = tracker.watch(() => undefined);
  for (let attempt = 0; attempt < 100 && tracker.current().length !== 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.deepEqual(
    tracker.current().map((pane) => pane.status),
    ["idle", "idle"],
    "historic OSC bytes are not replayed",
  );
  assert.equal(listeners.size, 2, "local and hosted panes use the same live terminal data port");

  const emit = (terminalId: string, data: string) => {
    const pane = panes.find((entry) => entry.terminalId === terminalId);
    assert.ok(pane);
    pane.raw += data;
    listeners.get(terminalId)?.(data);
  };

  emit("local", "\u001b]9;Orvlet: approval needed.\u0007");
  emit("hosted", "\u001b]777;notify;Orvlet;Orvlet: the turn finished.\u0007");
  await tracker.sample();
  assert.deepEqual(
    tracker.current().map((pane) => pane.status),
    ["blocked", "done"],
  );
  await tracker.sample();
  assert.equal(
    tracker.current()[1]?.status,
    "done",
    "finished notification stays latched while its screen is idle",
  );

  screens.set("hosted", ["✻ Thinking… (3s · esc to interrupt)"]);
  emit("hosted", "\u001b[0m");
  await tracker.sample();
  assert.equal(
    tracker.current()[1]?.status,
    "working",
    "later working screen evidence clears a stale done latch",
  );

  screens.set("hosted", []);
  emit("hosted", "\u001b]9;Orvlet: the turn finished.\u0007");
  await tracker.sample();
  assert.equal(tracker.current()[1]?.status, "done");
  tracker.acknowledge("hosted");
  assert.equal(tracker.current()[1]?.status, "idle", "view acknowledgement clears done");

  now.value += 30_001;
  screens.set("local", ["✻ Thinking… (3s · esc to interrupt)"]);
  await tracker.sample();
  assert.equal(
    tracker.current()[0]?.status,
    "working",
    "expired blocked notification cannot override current work",
  );

  screens.set("local", []);
  emit("local", "\u001b]9;Orvlet: the turn finished.\u0007");
  tracker.report("local", { source: "test", agent: "claude", state: "unknown", at: now.value });
  await tracker.sample();
  assert.equal(
    tracker.current()[0]?.status,
    "unknown",
    "a fresh explicit report has priority over a done notification",
  );
  tracker.release("local", "test");
  await tracker.sample();
  assert.equal(
    tracker.current()[0]?.status,
    "idle",
    "a notification superseded by a report is not replayed later",
  );

  panes.splice(0, 1);
  await tracker.sample();
  assert.ok(disposed.has("local"), "pane removal disposes its live data listener");
  stop();
  assert.ok(disposed.has("hosted"), "ending the watch disposes remaining live data listeners");
});

test("disposed data callbacks cannot update a later watch or a replacement pane", async () => {
  const pane: OrvletPaneSnapshot = {
    terminalId: "local",
    workspaceKey: "/w",
    cwd: "/w",
    pid: 100,
    raw: "",
    cols: 80,
    rows: 10,
  };
  let panes = [pane];
  const callbacks: Array<(data: string) => void> = [];
  const approval = "\u001b]9;Orvlet: approval needed.\u0007";
  const tracker = new PaneStatusTracker({
    listPanes: () => panes,
    onDynamicData: (_id, callback) => {
      callbacks.push(callback);
      // A port may already have queued a final callback when unsubscribe starts.
      return { dispose: () => callback(approval) };
    },
    visibleLines: terminalTextToLines,
    renderScreen: async () => [],
    foregroundCommand: async () => "claude",
    setInterval: () => ({ cancel: () => undefined }),
  });
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  const firstStop = tracker.watch(() => undefined);
  await settle();
  const stale = callbacks[0]!;
  firstStop();
  stale(approval);
  const secondStop = tracker.watch(() => undefined);
  await settle();
  assert.equal(tracker.current()[0]?.status, "idle");
  stale(approval);
  await tracker.sample();
  assert.equal(tracker.current()[0]?.status, "idle", "old watch callbacks stay fenced");

  const removed = callbacks[1]!;
  panes = [];
  await tracker.sample();
  removed(approval);
  panes = [pane];
  await tracker.sample();
  assert.equal(tracker.current()[0]?.status, "idle", "removed pane callbacks stay fenced");
  callbacks[2]!(approval);
  await tracker.sample();
  assert.equal(tracker.current()[0]?.status, "blocked", "the current listener still receives data");
  secondStop();
});

test("concurrent samples await the same fresh classification result", async () => {
  const pane: OrvletPaneSnapshot = {
    terminalId: "sample",
    workspaceKey: "/w",
    cwd: "/w",
    pid: 100,
    raw: "",
    cols: 80,
    rows: 10,
  };
  let markRenderStarted!: () => void;
  let finishRender!: (lines: string[]) => void;
  const renderStarted = new Promise<void>((resolve) => (markRenderStarted = resolve));
  const renderGate = new Promise<string[]>((resolve) => (finishRender = resolve));
  const tracker = new PaneStatusTracker({
    listPanes: () => [pane],
    visibleLines: terminalTextToLines,
    renderScreen: async () => {
      markRenderStarted();
      return renderGate;
    },
    foregroundCommand: async () => "claude",
    setInterval: () => ({ cancel: () => undefined }),
  });

  const first = tracker.sample();
  await renderStarted;
  const second = tracker.sample();
  let secondSettled = false;
  void second.then(() => (secondSettled = true));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(secondSettled, false, "a concurrent caller waits for the in-flight render");

  finishRender(["✻ Thinking… (3s · esc to interrupt)"]);
  const [firstViews, secondViews] = await Promise.all([first, second]);
  assert.strictEqual(secondViews, firstViews, "both callers receive the same fresh result");
  assert.equal(secondViews[0]?.status, "working");
});

test("an asynchronous classification retries a replaced terminal owner", async () => {
  const oldPane: OrvletPaneSnapshot = {
    terminalId: "same-id",
    workspaceKey: "/old",
    cwd: "/old",
    pid: 100,
    raw: "old-owner",
    cols: 80,
    rows: 10,
  };
  let panes = [oldPane];
  let markOldRenderStarted!: () => void;
  let finishOldRender!: (lines: string[]) => void;
  const oldRenderStarted = new Promise<void>((resolve) => (markOldRenderStarted = resolve));
  const oldRenderGate = new Promise<string[]>((resolve) => (finishOldRender = resolve));
  const tracker = new PaneStatusTracker({
    listPanes: () => panes,
    visibleLines: terminalTextToLines,
    renderScreen: async (_raw) => oldRenderGate,
    foregroundCommand: async (pid) => {
      if (pid === 100) {
        markOldRenderStarted();
        return "claude";
      }
      return "bash";
    },
    setInterval: () => ({ cancel: () => undefined }),
  });

  const sampling = tracker.sample();
  await oldRenderStarted;
  panes = [
    {
      ...oldPane,
      workspaceKey: "/replacement",
      cwd: "/replacement",
      pid: 200,
      raw: "replacement-owner",
    },
  ];
  finishOldRender(["✻ Thinking… (3s · esc to interrupt)"]);

  const views = await sampling;
  assert.deepEqual(
    views.map((view) => [view.workspaceKey, view.agent, view.status]),
    [["/replacement", null, "unknown"]],
  );
  assert.deepEqual(tracker.current(), views);
});

test("an asynchronous classification cannot republish a removed pane", async () => {
  const pane: OrvletPaneSnapshot = {
    terminalId: "removed",
    workspaceKey: "/w",
    cwd: "/w",
    pid: 100,
    raw: "old-owner",
    cols: 80,
    rows: 10,
  };
  let panes = [pane];
  let markRenderStarted!: () => void;
  let finishRender!: (lines: string[]) => void;
  const renderStarted = new Promise<void>((resolve) => (markRenderStarted = resolve));
  const renderGate = new Promise<string[]>((resolve) => (finishRender = resolve));
  const tracker = new PaneStatusTracker({
    listPanes: () => panes,
    visibleLines: terminalTextToLines,
    renderScreen: async () => {
      markRenderStarted();
      return renderGate;
    },
    foregroundCommand: async () => "claude",
    setInterval: () => ({ cancel: () => undefined }),
  });

  const sampling = tracker.sample();
  await renderStarted;
  panes = [];
  finishRender(["✻ Thinking… (3s · esc to interrupt)"]);

  assert.deepEqual(await sampling, []);
  assert.deepEqual(tracker.current(), []);
});

test(
  "a program named claude in the foreground of a real terminal is detected",
  { skip: process.platform !== "linux" },
  async (t) => {
    const folder = await mkdtemp(join(tmpdir(), "orvlet-herd-fg-"));
    t.after(() => rm(folder, { recursive: true, force: true }));
    await symlink("/bin/sleep", join(folder, "claude"));
    // Python's pty gives the shell a controlling terminal; the shell runs `claude 5` as its foreground job.
    const child = spawn(
      "python3",
      [
        "-c",
        "import pty,sys; pty.spawn(['bash','--norc','-i','-c',sys.argv[1]])",
        `${join(folder, "claude")} 5`,
      ],
      {
        stdio: "ignore",
      },
    );
    t.after(() => child.kill("SIGKILL"));
    const { readFile } = await import("node:fs/promises");
    let bash: number | null = null;
    for (let attempt = 0; attempt < 50 && !bash; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const children = await readFile(
        `/proc/${child.pid}/task/${child.pid}/children`,
        "utf8",
      ).catch(() => "");
      bash = Number(children.trim().split(" ")[0]) || null;
    }
    assert.ok(bash, "the shell started");
    let command: string | null = null;
    for (let attempt = 0; attempt < 50 && command !== "claude"; attempt += 1) {
      command = await foregroundCommand(bash!);
      if (command !== "claude") await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(command, "claude");
  },
);
