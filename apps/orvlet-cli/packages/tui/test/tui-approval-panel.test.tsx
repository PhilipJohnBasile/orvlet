// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/tui-approval-panel.test.tsx
// specs/tool-approvals.md, "CLI TUI approval panel shows the whole request": the panel never asks
// for an Allow on a request the user has not been able to see in full. A long command is wrapped to
// a row budget from the terminal height; overflow is announced ("N more characters, press e") and
// paged with `e`; Allow waits until the last page has been on screen; control codes are removed.
import assert from "node:assert/strict";
import test from "node:test";
import { testRender } from "@mbears/opentui-react/test-utils";
import type { KeyEvent } from "@mbears/opentui-core";
import type { PermissionBrokerRequest, PermissionBrokerResult } from "@orvlet/contracts";
import { act, createElement } from "react";
import {
  approvalPreviewLines,
  approvalPreviewText,
  approvalScopeLabel,
  createApprovalResult,
  editReplacesEvery,
  handleApprovalKey,
} from "../src/app-approval.ts";
import { ApprovalPanel, approvalPreviewPage, wrapPreviewRow } from "../src/app-approval-panel.tsx";
import { approvalDecisions, type ApprovalPrompt } from "../src/app-model.ts";
import { approvalLines } from "../src/screen-reader.ts";

const TAIL = "&& rm -rf x";

function longCommand(): string {
  const head = "echo start";
  let command = head;
  let index = 0;
  while (command.length + TAIL.length + 1 < 400) {
    command += ` && echo step-${index}`;
    index += 1;
  }
  command = `${command.slice(0, 400 - TAIL.length - 1)} ${TAIL}`;
  assert.equal(command.length, 400);
  assert.ok(command.endsWith(TAIL));
  return command;
}

function request(input: unknown, toolName = "Bash"): PermissionBrokerRequest {
  return {
    requestId: "req-1",
    sessionId: "sess",
    toolCallId: "call-1",
    toolName,
    input,
    reason: "Run a command",
    riskLevel: "medium",
  } as unknown as PermissionBrokerRequest;
}

function prompt(input: unknown, toolName?: string) {
  const results: PermissionBrokerResult[] = [];
  const approval: ApprovalPrompt = {
    cleanup: () => undefined,
    reject: () => undefined,
    request: request(input, toolName),
    resolve: (result) => results.push(result),
    selectedDecision: "deny",
    previewLayout: {},
  };
  return { approval, results };
}

function key(name: string, extra: Partial<KeyEvent> = {}): KeyEvent {
  return { name, ctrl: false, meta: false, shift: false, sequence: name.length === 1 ? name : "", ...extra } as unknown as KeyEvent;
}

/** A frame as one line: box-drawing borders and line breaks become single spaces. */
function flatten(frame: string): string {
  return frame.replace(/[\u2500-\u257f|]/gu, " ").replace(/\s+/gu, " ");
}

/** Draws the panel for a prompt at a terminal size and returns the character frame. */
async function frameFor(approval: ApprovalPrompt, size: { width: number; height: number }): Promise<string> {
  const setup = await testRender(createElement(ApprovalPanel, { approval, contentWidth: size.width - 4 }), size);
  try {
    await act(async () => {
      await setup.renderOnce();
    });
    return setup.captureCharFrame();
  } finally {
    setup.renderer.destroy();
  }
}

/** Drives the panel and the key handler together, the way the app does. */
async function harness(input: unknown, size: { width: number; height: number }, toolName?: string) {
  const { approval, results } = prompt(input, toolName);
  let queue: ApprovalPrompt[] = [approval];
  const statuses: string[] = [];
  const press = (event: KeyEvent) => {
    const current = queue[0];
    if (!current) return;
    handleApprovalKey(
      event,
      current,
      (update) => {
        queue = typeof update === "function" ? update(queue) : update;
      },
      (status) => statuses.push(status),
    );
  };
  const first = await frameFor(approval, size);
  return {
    first,
    rerender: () => frameFor(queue[0]!, size),
    press,
    results,
    statuses,
    current: () => queue[0],
  };
}

test("a 400-character command in a short terminal announces its hidden tail and pages with e", async () => {
  const h = await harness({ command: longCommand(), description: "Run the steps" }, { width: 44, height: 18 });
  const flat = flatten(h.first);
  assert.ok(!flat.includes("rm -rf x"), `the tail does not fit this terminal:\n${h.first}`);
  assert.match(flat, /Exact command only: the whole command shown in this panel/u, h.first);
  const announced = /(\d+) more characters?, press e to view the rest/u.exec(flat);
  assert.ok(announced, `the hidden tail is announced:\n${h.first}`);
  assert.match(flat, /press e to read the rest first/u);

  // Allow is refused until the tail has been shown.
  h.press(key("up"));
  h.press(key("up"));
  assert.equal(h.current()?.selectedDecision, "allow_once");
  h.press(key("return"));
  assert.equal(h.results.length, 0);
  assert.match(h.statuses.at(-1) ?? "", /Press e to read the rest/u);

  // Page through: every frame either shows the tail or announces what is still hidden.
  let frame = flat;
  let sawTail = false;
  for (let step = 0; step < 20 && !sawTail; step += 1) {
    h.press(key("e"));
    frame = flatten(await h.rerender());
    sawTail = frame.includes("rm -rf x");
    if (!sawTail) assert.match(frame, /more characters?, press e/u, frame);
  }
  assert.ok(sawTail, "the last page shows the tail");
  assert.match(frame, /the end\. Press e to go back to the start/u);
  assert.doesNotMatch(frame, /read the rest first/u);

  h.press(key("return"));
  assert.equal(h.results.length, 1);
  assert.equal(h.results[0]!.decision, "allow");
});

test("a tall terminal shows the whole 400-character command with no pager", async () => {
  const h = await harness({ command: longCommand() }, { width: 84, height: 40 });
  assert.ok(flatten(h.first).includes("rm -rf x"), h.first);
  assert.doesNotMatch(h.first, /more characters/u);
  h.press(key("up"));
  h.press(key("up"));
  h.press(key("return"));
  assert.equal(h.results[0]?.decision, "allow");
});

test("Deny always works, and a never-drawn panel blocks Allow", () => {
  const { approval, results } = prompt({ command: longCommand() });
  const set = () => undefined;
  handleApprovalKey(key("return"), { ...approval, selectedDecision: "allow_once" }, set, () => undefined);
  assert.equal(results.length, 0, "no layout yet: Allow waits");
  handleApprovalKey(key("escape"), approval, set, () => undefined);
  assert.equal(results[0]?.decision, "deny");
});

test("escape sequences, carriage returns and bidi overrides cannot hide the tail", () => {
  const sneaky = `ls\u001b[8m hidden\u001b[0m\r${TAIL}‮\u009b2J\tend`;
  const text = approvalPreviewText(sneaky);
  assert.doesNotMatch(text, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u);
  assert.ok(text.includes("hidden"));
  assert.ok(text.includes(TAIL));
  assert.ok(text.includes("<U+202E>"));
  assert.ok(text.endsWith("    end"));
});

test("scope lines refer to the command instead of repeating it, and are cleaned", () => {
  const req = request({ command: longCommand() });
  assert.equal(
    approvalScopeLabel({ kind: "exact", text: longCommand() }, req, 80),
    "Exact command only: the whole command shown in this panel",
  );
  // A short exact command that fits on one row is still named.
  const short = request({ command: "ls -la" });
  assert.equal(approvalScopeLabel({ kind: "exact", text: "ls -la" }, short, 80), "Exact command only: ls -la");
  assert.equal(
    approvalScopeLabel({ kind: "exact", text: "make\u001b[8m x\nclean" }, req, 80),
    "Exact command only: make x clean",
  );
  assert.equal(approvalScopeLabel({ kind: "prefix", text: "git status …" }, req, 80), "Command prefix: git status …");
});

test("wrapping keeps every character and paging counts what is left", () => {
  const command = longCommand();
  const rows = wrapPreviewRow(command, 30);
  assert.equal(rows.join(""), command);
  assert.ok(rows.every((row) => row.length <= 30));
  const page = approvalPreviewPage([{ text: command, tone: "plain" }], 30, 4, 0);
  assert.ok(page.pageCount > 1);
  const shown = page.rows.map((row) => row.text).join("");
  assert.equal(page.remainingCharacters, command.length - shown.length);
  const last = approvalPreviewPage([{ text: command, tone: "plain" }], 30, 4, 99);
  assert.equal(last.page, last.pageCount - 1);
  assert.equal(last.remainingCharacters, 0);
  assert.ok(last.rows.map((row) => row.text).join("").endsWith(TAIL));
});

test("wrapping a long single line stays linear and still keeps every character", () => {
  // A minified line with no spaces and one with spaces: the old re-slicing walk was quadratic here.
  for (const line of ["a".repeat(400_000), "word ".repeat(80_000)]) {
    const started = Date.now();
    const rows = wrapPreviewRow(line, 80);
    const elapsed = Date.now() - started;
    assert.equal(rows.join(""), line);
    assert.ok(rows.every((row) => [...row].length <= 80));
    assert.ok(elapsed < 5_000, `wrapping took ${elapsed} ms`);
  }
  // A break after a space never falls back past the row start.
  assert.deepEqual(wrapPreviewRow("ab cd efgh", 4), ["ab ", "cd ", "efgh"]);
  assert.deepEqual(wrapPreviewRow(" abcdef", 3), [" ab", "cde", "f"]);
});

test("replace_all is read like the Edit tool reads it", () => {
  for (const value of [true, 1, "true", "1", "yes", "y", "on", " YES ", "On"]) {
    assert.equal(editReplacesEvery(value), true, `${JSON.stringify(value)} replaces every occurrence`);
  }
  for (const value of [undefined, false, 0, "false", "0", "no", "n", "off", 2, "maybe", null]) {
    assert.equal(editReplacesEvery(value), false, `${JSON.stringify(value)} replaces one occurrence`);
  }
  for (const replace_all of [1, "yes"]) {
    const lines = approvalPreviewLines(
      request({ file_path: "/work/a.ts", old_string: "x", new_string: "y", replace_all }, "Edit"),
    );
    assert.ok(
      lines.some((line) => line.tone === "meta" && /every occurrence/u.test(line.text)),
      `replace_all ${JSON.stringify(replace_all)} is shown as every occurrence`,
    );
  }
});

test("screen-reader mode prints the whole cleaned preview", () => {
  const command = `${"x".repeat(600)} \u001b[8m${TAIL}`;
  const lines = approvalLines(request({ command }));
  const commandLine = lines.find((line) => line.startsWith("Command: "));
  assert.equal(commandLine, `Command: ${"x".repeat(600)} ${TAIL}`);
});

const EDIT_INPUT = {
  file_path: "/work/src/config.ts",
  old_string: "const retries = 1;\nconst timeout = 5;",
  new_string: "const retries = 3;",
  replace_all: false,
};

test("an Edit approval shows the path and the removed and added lines, not JSON", async () => {
  const h = await harness(EDIT_INPUT, { width: 84, height: 40 }, "Edit");
  assert.match(h.first, /Edit \/work\/src\/config\.ts/u);
  assert.match(h.first, /- const retries = 1;/u);
  assert.match(h.first, /- const timeout = 5;/u);
  assert.match(h.first, /\+ const retries = 3;/u);
  assert.doesNotMatch(h.first, /[{}]/u, "no JSON braces");
  assert.doesNotMatch(h.first, /old_string|file_path/u);
});

test("Write and MultiEdit previews are built from the request input only", () => {
  const write = approvalPreviewLines(request({ file_path: "/w/a.txt", content: "one\ntwo" }, "Write"));
  assert.deepEqual(write, [
    { text: "Write /w/a.txt (new contents, 2 lines)", tone: "meta" },
    { text: "one", tone: "addition" },
    { text: "two", tone: "addition" },
  ]);
  const multi = approvalPreviewLines(
    request(
      {
        file_path: "/w/b.txt",
        edits: [
          { old_string: "a", new_string: "b" },
          { old_string: "c", new_string: "d", replace_all: "true" },
        ],
      },
      "MultiEdit",
    ),
  );
  assert.deepEqual(multi.map((line) => `${line.tone}:${line.text}`), [
    "meta:Edit /w/b.txt (2 changes)",
    "meta:Change 1 of 2",
    "deletion:a",
    "addition:b",
    "meta:Change 2 of 2 (every occurrence)",
    "deletion:c",
    "addition:d",
  ]);
  // Another tool with the same fields keeps the generic preview.
  assert.equal(approvalPreviewLines(request({ file_path: "/w/a", content: "x" }, "Upload"))[0]?.tone, "plain");
});

test("screen-reader mode reads an edit as words", () => {
  const lines = approvalLines(request(EDIT_INPUT, "Edit"));
  assert.ok(lines.includes("Edit /work/src/config.ts"));
  assert.ok(lines.includes("Removed: const retries = 1;"));
  assert.ok(lines.includes("Removed: const timeout = 5;"));
  assert.ok(lines.includes("Added: const retries = 3;"));
  assert.ok(!lines.some((line) => line.includes("{")));
});

test("there are four decisions; the fourth takes a reason that the denial carries", async () => {
  assert.deepEqual(approvalDecisions, ["allow_once", "allow_project", "deny", "deny_with_reason"]);
  const h = await harness({ command: "make deploy" }, { width: 84, height: 30 });
  assert.match(h.first, /Deny and tell the agent why/u);
  assert.match(h.first, /Up\/Down choose, Enter confirms, Esc denies/u);

  h.press(key("down"));
  assert.equal(h.current()?.selectedDecision, "deny_with_reason");
  h.press(key("return"));
  assert.deepEqual(h.current()?.denyReason, { buffer: "" }, "Enter opens the text entry");
  assert.equal(h.results.length, 0);
  const entry = await h.rerender();
  assert.match(entry, /Reason: _/u);
  assert.match(entry, /Esc goes back/u);
  assert.doesNotMatch(entry, /Allow once/u);

  // Esc from the entry returns to the choices without deciding.
  h.press(key("x"));
  h.press(key("escape"));
  assert.equal(h.current()?.denyReason, undefined);
  assert.equal(h.current()?.selectedDecision, "deny_with_reason");
  assert.equal(h.results.length, 0);

  // Enter on an empty reason only asks for one; typed text is sent with the denial.
  h.press(key("return"));
  h.press(key("return"));
  assert.equal(h.results.length, 0);
  assert.match(h.statuses.at(-1) ?? "", /Type a reason/u);
  for (const char of "use staging") h.press(char === " " ? key("space") : key(char));
  h.press(key("backspace"));
  h.press(key("g"));
  assert.equal(h.current()?.denyReason?.buffer, "use staging");
  h.press(key("return"));
  assert.equal(h.results.length, 1);
  assert.equal(h.results[0]!.decision, "deny");
  assert.equal(h.results[0]!.reason, "use staging");
  assert.equal(h.current(), undefined, "the approval left the queue");
});

test("createApprovalResult keeps the generic reason for plain Deny", () => {
  const plain = createApprovalResult(request({ command: "ls" }), "deny");
  assert.equal(plain.decision, "deny");
  assert.equal(plain.reason, "Denied in TUI");
  const withReason = createApprovalResult(request({ command: "ls" }), "deny_with_reason", "  not now ");
  assert.equal(withReason.reason, "not now");
});

test("screen-reader mode: 4 asks for a reason, an empty line goes back, text is sent", async () => {
  const { PassThrough } = await import("node:stream");
  const { runScreenReaderTui } = await import("../src/screen-reader.ts");
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let output = "";
  stdout.on("data", (chunk) => {
    output += String(chunk);
  });
  const waitFor = async (text: string, count = 1) => {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      if (output.split(text).length - 1 >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Never printed ${JSON.stringify(text)}:\n${output}`);
  };
  const results: PermissionBrokerResult[] = [];
  const run = runScreenReaderTui({
    noColor: true,
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    stderr: stdout as unknown as NodeJS.WriteStream,
    submitPrompt: async (_prompt, submit) => {
      results.push(await submit.requestPermission!(request({ command: "make deploy" })));
      return { response: "ok" };
    },
  } as never);
  await waitFor("Ready.");
  stdin.write("go\r");
  await waitFor("4. Deny and tell the agent why");
  stdin.write("4\r");
  await waitFor("press Enter alone to go back");
  stdin.write("\r");
  await waitFor("4. Deny and tell the agent why", 2);
  stdin.write("4\r");
  await waitFor("press Enter alone to go back", 2);
  stdin.write("wrong branch\r");
  await waitFor("Done.");
  stdin.write("/exit\r");
  assert.equal(await run, 0);
  assert.equal(results.length, 1);
  assert.equal(results[0]!.decision, "deny");
  assert.equal(results[0]!.reason, "wrong branch");
});
