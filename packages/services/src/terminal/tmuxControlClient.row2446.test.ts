// Run with: pnpm exec tsx --test packages/services/src/terminal/tmuxControlClient.row2446.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  TMUX_CONTROL_MAX_LINE,
  TmuxControlClient,
  TmuxControlState,
  decodeTmuxOutput,
  sanitizePaneText,
  type TmuxControlProcess,
} from "./tmuxControlClient.js";

const LAYOUT = "6b8b,100x30,0,0{50x30,0,0,0,49x30,51,0,1}";
const HOSTILE_LAYOUT = "6b8b,100x30,0,0{50x30,0,0,0,49x30,51,0,1,0x30,0,0,99,2000x30,0,0,98}";

test("real control-mode lines build two panes and keep per-pane text", () => {
  const state = new TmuxControlState();
  state.feed("%begin 1 2 0\r\n%end 1 2 0\r\n%session-changed $0 fixture\r\n");
  state.feed(`%layout-change @0 ${LAYOUT} ${LAYOUT} *\r\n`);
  state.feed("%output %1 hello\\015\\012world\r\n");
  const snapshot = state.snapshot;
  assert.equal(snapshot.sessionName, "fixture");
  assert.equal(snapshot.activeWindowId, "0");
  assert.deepEqual(snapshot.windows[0]!.panes.map((pane) => pane.id), [0, 1]);
  assert.equal(snapshot.windows[0]!.panes[1]!.text, "hello\nworld");
  assert.equal(snapshot.windows[0]!.degraded.length, 0);
});

test("a zero-sized and an oversized pane degrade alone; the valid panes stay", () => {
  const state = new TmuxControlState();
  state.feed(`%layout-change @0 ${LAYOUT} ${LAYOUT} *\n`);
  state.feed(`%layout-change @0 ${HOSTILE_LAYOUT} ${HOSTILE_LAYOUT} *\n`);
  const window = state.snapshot.windows[0]!;
  assert.deepEqual(window.panes.map((pane) => pane.id), [0, 1], "the two real panes are still drawn");
  assert.deepEqual(window.degraded, [
    { id: 99, reason: "zero-sized pane" },
    { id: 98, reason: "oversized pane" },
  ]);
  assert.match(state.snapshot.note ?? "", /2 panes could not be drawn/u);
});

test("an unreadable layout keeps the panes already known instead of blanking the window", () => {
  const state = new TmuxControlState();
  state.feed(`%layout-change @0 ${LAYOUT} ${LAYOUT} *\n`);
  state.feed("%layout-change @0 nonsense {[()]}\n");
  assert.deepEqual(state.snapshot.windows[0]!.panes.map((pane) => pane.id), [0, 1]);
  assert.ok(state.snapshot.windows[0]!.degraded.length > 0);
});

test("hostile pane output is plain text, bounded, and never closes a window", () => {
  const state = new TmuxControlState();
  state.feed(`%layout-change @0 ${LAYOUT} ${LAYOUT} *\n`);
  state.feed("%output %0 \u001b]0;owned\u0007\u001b[31mred\u001b[0m\\033[2J\n");
  state.feed(`%output %0 ${"x".repeat(10_000)}\n`);
  const text = state.snapshot.windows[0]!.panes[0]!.text;
  assert.ok(!text.includes("\u001b"));
  assert.ok(!text.includes("\u0007"));
  assert.ok(text.length <= 4_000);
  assert.equal(state.snapshot.windows.length, 1);
  assert.equal(state.snapshot.windows[0]!.panes.length, 2);
});

test("an over-long line is dropped without swallowing the next valid line", () => {
  const state = new TmuxControlState();
  state.feed(`%layout-change @0 ${"9".repeat(TMUX_CONTROL_MAX_LINE + 1)}\n`);
  state.feed(`%layout-change @0 ${LAYOUT} ${LAYOUT} *\n`);
  assert.deepEqual(state.snapshot.windows[0]!.panes.map((pane) => pane.id), [0, 1]);
});

test("closing one window leaves the other window and its panes", () => {
  const state = new TmuxControlState();
  state.feed(`%layout-change @0 ${LAYOUT} ${LAYOUT} *\n`);
  state.feed(`%layout-change @1 ${LAYOUT} ${LAYOUT}\n`);
  state.feed("%window-close @0\n");
  assert.deepEqual(state.snapshot.windows.map((window) => window.id), ["1"]);
  assert.equal(state.snapshot.windows[0]!.panes.length, 2);
});

test("the client spawns tmux -CC and survives a child that exits", () => {
  const spawned: { file: string; args: string[] }[] = [];
  let onData: ((data: string) => void) | null = null;
  let onExit: ((event: { exitCode: number }) => void) | null = null;
  const fake = (file: string, args: string[]): TmuxControlProcess => {
    spawned.push({ file, args });
    return {
      onData: (listener) => ((onData = listener), { dispose: () => undefined }),
      onExit: (listener) => ((onExit = listener), { dispose: () => undefined }),
      write: () => undefined,
      kill: () => undefined,
    };
  };
  const client = new TmuxControlClient({
    spawn: fake,
    binary: "/opt/tmux",
    sessionName: "fixture",
    cwd: "/tmp",
  });
  const seen: boolean[] = [];
  client.onChange((snapshot) => seen.push(snapshot.ended));
  client.start();
  assert.equal(spawned[0]!.file, "/opt/tmux");
  assert.deepEqual(spawned[0]!.args, ["-CC", "attach-session", "-t", "fixture"]);
  onData!(`%layout-change @0 ${HOSTILE_LAYOUT} ${HOSTILE_LAYOUT} *\n`);
  assert.equal(client.state.snapshot.windows[0]!.degraded.length, 2);
  onExit!({ exitCode: 0 });
  assert.equal(client.state.snapshot.ended, true);
  assert.deepEqual(seen, [false, true]);
  client.close();
});

test("tmux octal output and sanitising are explicit", () => {
  assert.equal(decodeTmuxOutput("a\\012b\\011c"), "a\nb\tc");
  assert.equal(sanitizePaneText("ok\u001b[31mred\u0007"), "ok[31mred");
});
