import assert from "node:assert/strict";
import test from "node:test";
import {
  captureInterruptedTerminalSnapshot,
  INTERRUPTED_TERMINAL_SNAPSHOT_MAX_CHARS,
  INTERRUPTED_TERMINAL_SNAPSHOT_MAX_LINES,
  INTERRUPTED_TERMINAL_SNAPSHOT_MAX_TABS,
  type InterruptedTerminalSnapshotSource,
} from "../src/terminal/interruptedTerminalSnapshot-v153-row-1230.js";

function source(params: {
  terminalId: string;
  workspaceKey: string;
  text: string;
  createdAt?: number;
  lastInputAt?: number;
  dropped?: boolean;
  label?: string;
}): InterruptedTerminalSnapshotSource {
  return {
    terminalId: params.terminalId,
    workspaceKey: params.workspaceKey,
    createdAt: params.createdAt ?? 0,
    ...(params.lastInputAt !== undefined ? { lastInputAt: params.lastInputAt } : {}),
    ...(params.label !== undefined ? { label: params.label } : {}),
    output: { snapshot: () => ({ text: params.text, dropped: params.dropped ?? false }) },
  };
}

test("filters on exact workspace identity and redacts control-stripped terminal output", () => {
  const snapshot = captureInterruptedTerminalSnapshot(
    [
      source({
        terminalId: "local",
        workspaceKey: "local:/repo",
        text: "\u001b[31mAPI_KEY=sk_live_test_secret\u001b[0m\r\nready\r\n",
        label: "Build terminal",
      }),
      source({ terminalId: "same-path-remote", workspaceKey: "remote:workspace-9", text: "remote only\n" }),
    ],
    "local:/repo",
    123,
  );

  assert.ok(snapshot);
  assert.equal(snapshot.capturedAt, 123);
  assert.equal(snapshot.terminals.length, 1);
  assert.equal(snapshot.terminals[0]?.terminalId, "local");
  assert.equal(snapshot.terminals[0]?.label, "Build terminal");
  assert.match(snapshot.terminals[0]?.outputTail ?? "", /ready/u);
  assert.doesNotMatch(snapshot.terminals[0]?.outputTail ?? "", /sk_live_test_secret/u);
  assert.doesNotMatch(snapshot.terminals[0]?.outputTail ?? "", /\u001b/u);
});

test("bounds terminal count, line count and characters, preserving truncation evidence", () => {
  const sources = Array.from({ length: INTERRUPTED_TERMINAL_SNAPSHOT_MAX_TABS + 2 }, (_, index) =>
    source({
      terminalId: `terminal-${index}`,
      workspaceKey: "workspace-id",
      createdAt: index,
      text: `${Array.from({ length: INTERRUPTED_TERMINAL_SNAPSHOT_MAX_LINES + 3 }, (_, line) => `${line}: ${"x".repeat(300)}`).join("\n")}\n`,
      ...(index === 0 ? { dropped: true } : {}),
    }),
  );
  const snapshot = captureInterruptedTerminalSnapshot(sources, "workspace-id", 456);

  assert.ok(snapshot);
  assert.equal(snapshot.terminals.length, INTERRUPTED_TERMINAL_SNAPSHOT_MAX_TABS);
  assert.equal(snapshot.terminals[0]?.terminalId, `terminal-${INTERRUPTED_TERMINAL_SNAPSHOT_MAX_TABS + 1}`);
  const newest = snapshot.terminals[0]!;
  assert.ok(newest.outputTail.length <= INTERRUPTED_TERMINAL_SNAPSHOT_MAX_CHARS);
  assert.ok(newest.outputTail.split("\n").length <= INTERRUPTED_TERMINAL_SNAPSHOT_MAX_LINES);
  assert.doesNotMatch(newest.outputTail, /(?:^|\n)(?:0|1|2): /u);
  assert.equal(snapshot.terminals.at(-1)?.truncated, true, "the source ring reported older dropped output");
});

test("returns no receipt when no output is available or the workspace key is absent", () => {
  assert.equal(
    captureInterruptedTerminalSnapshot([source({ terminalId: "empty", workspaceKey: "id", text: "\r\n" })], "id"),
    null,
  );
  assert.equal(
    captureInterruptedTerminalSnapshot([source({ terminalId: "remote", workspaceKey: "id", text: "secret\n" })], ""),
    null,
  );
});
