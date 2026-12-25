// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/elevated-terminal-input-row1904.test.ts
// Row 1904 (specs/approval-controls.md, "Input to elevated commands"): typing into a terminal that
// was started outside the command sandbox asks first in every mode except Turbo.
import assert from "node:assert/strict";
import test from "node:test";
import type { ExecutionPort, InteractiveTerminalOutput, InteractiveTerminalPort } from "@orvlet/contracts";
import { terminalInputTracker } from "../src/tool/terminal-input-tracker.ts";
import { createTerminalToolEntries } from "../src/tool/handlers/terminal.ts";
import type { ToolEntry, ToolExecutionContext } from "../src/tool/types.ts";
import { elevatedTerminalInputReason } from "../src/tool/executor/approval-controls.ts";
import { executor, withLayout } from "./support-perms2-harness.ts";

const [startEntry] = createTerminalToolEntries() as [ToolEntry];

function startContext(sessionId: string): ToolExecutionContext {
  const output: InteractiveTerminalOutput = {
    terminalId: "term_sudo_0123456789ab",
    status: "running",
    output: "password: ",
    omittedBytes: 0,
    droppedBytes: 0,
    timedOut: false,
    startedAt: new Date(),
    command: "sudo -s",
    outputPath: "/tmp/term.log",
  };
  const port = {
    run: async () => {
      throw new Error("unused");
    },
    startTerminal: async () => output,
    writeTerminal: async () => output,
    readTerminal: async () => output,
    closeTerminal: async () => output,
    stopInteractiveTerminals: async () => 0,
  } as unknown as ExecutionPort & InteractiveTerminalPort;
  return {
    toolCallId: "c1",
    traceId: "t" as never,
    abortSignal: new AbortController().signal,
    executionPort: port,
    workingDirectory: "/tmp",
    workspaceRoot: "/tmp",
    sessionId: sessionId as never,
  };
}

test("a terminal started with dangerouslyDisableSandbox is tracked as elevated; a sandboxed one is not", async () => {
  await startEntry.handler({ command: "sudo -s", dangerouslyDisableSandbox: true, wait_for: "x" }, startContext("session"));
  assert.equal(terminalInputTracker.get("session", "term_sudo_0123456789ab")?.elevated, true);
  assert.match(
    elevatedTerminalInputReason("session", "TerminalWrite", { terminal_id: "term_sudo_0123456789ab", input: "ls" }) ?? "",
    /outside the command sandbox/u,
  );
  await startEntry.handler({ command: "sudo -s", wait_for: "x" }, startContext("session2"));
  assert.equal(terminalInputTracker.get("session2", "term_sudo_0123456789ab")?.elevated, undefined);
  assert.equal(elevatedTerminalInputReason("session2", "TerminalWrite", { terminal_id: "term_sudo_0123456789ab" }), undefined);
  assert.equal(elevatedTerminalInputReason("session", "Bash", { terminal_id: "term_sudo_0123456789ab" }), undefined);
});

test("input to an elevated terminal asks in Full access and with an allow rule; Turbo and sandboxed terminals keep their meaning", async () => {
  await withLayout(async (layout) => {
    terminalInputTracker.recordStart("session", "term_root_aaaaaaaaaaaa", "sudo -s", true);
    terminalInputTracker.recordStart("session", "term_node_bbbbbbbbbbbb", "node", false);
    const input = { terminal_id: "term_root_aaaaaaaaaaaa", input: "id" };
    const yolo = executor(layout, { mode: "yolo", answer: () => ({ decision: "deny", reason: "no" }) });
    await yolo.run("TerminalWrite", input);
    assert.equal(yolo.requests.length, 1, "Full access still asks");
    assert.match(yolo.requests[0]!.reason, /Elevated input/u);
    assert.equal(yolo.requests[0]!.optionsPolicy, "no-always-allow");
    const allowed = executor(layout, {
      mode: "build",
      rules: { version: 1, allow: [{ toolName: "TerminalWrite", ruleContent: "sudo" }] },
      answer: () => ({ decision: "deny", reason: "no" }),
    });
    await allowed.run("TerminalWrite", input);
    assert.equal(allowed.requests.length, 1, "an allow rule does not cover it");
    const plain = executor(layout, { mode: "yolo", answer: () => ({ decision: "deny", reason: "no" }) });
    await plain.run("TerminalWrite", { terminal_id: "term_node_bbbbbbbbbbbb", input: "1" });
    assert.equal(plain.requests.length, 0, "a sandboxed terminal follows the mode");
    const turbo = executor(layout, { mode: "turbo", answer: () => ({ decision: "deny", reason: "no" }) });
    await turbo.run("TerminalWrite", input);
    assert.equal(turbo.requests.length, 0);
    // Approving once lets the input through; the next input asks again.
    const once = executor(layout, { mode: "yolo" });
    await once.run("TerminalWrite", input);
    await once.run("TerminalWrite", input);
    assert.equal(once.requests.length, 2);
  });
});
