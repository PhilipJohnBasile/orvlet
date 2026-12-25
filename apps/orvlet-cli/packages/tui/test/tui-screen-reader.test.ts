// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/tui-screen-reader.test.ts
// specs/tui-v508-terminal-additions.md, "Screen-reader mode": the linear front end over in-memory
// streams. A turn with a tool approval produces only plain lines: no escape sequences, no box
// drawing, state in words, the approval as numbered lines answered by number.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { SessionEventType, type PermissionBrokerRequest, type PermissionBrokerResult } from "@orvlet/contracts";
import { runScreenReaderTui, screenReaderText } from "../src/screen-reader.ts";
import type { TuiOptions } from "../src/types.ts";

const BOX_DRAWING = /[─-╿▀-▟⠀-⣿]/u;

function harness() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let output = "";
  stdout.on("data", (chunk) => {
    output += String(chunk);
  });
  return {
    stdin,
    stdout,
    read: () => output,
    async waitFor(text: string) {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        if (output.includes(text)) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`Never printed ${JSON.stringify(text)}:\n${output}`);
    },
  };
}

test("a written clarification reads text without a numbered menu", async () => {
  const io = harness();
  const replies: PermissionBrokerResult[] = [];
  const run = runScreenReaderTui({
    noColor: false,
    stdin: io.stdin as unknown as NodeJS.ReadStream,
    stdout: io.stdout as unknown as NodeJS.WriteStream,
    stderr: io.stdout as unknown as NodeJS.WriteStream,
    loadStartupOptions: async () => ({ initialModel: "fixture/model", initialMode: "build" }),
    submitPrompt: async (_prompt, submit) => {
      for (const question of ["What label?", "What note?"]) {
        replies.push(await submit.requestPermission!({
          requestId: question, toolCallId: "label", toolName: "AskUserQuestion",
          input: { questions: [{ question, header: "Draft", options: [], multiSelect: false, freeText: true }] },
          reason: "Draft label",
        } as unknown as PermissionBrokerRequest));
      }
      return { response: "Recorded." };
    },
  });
  await io.waitFor("Ready.");
  io.stdin.write("name this draft\r");
  await io.waitFor("What label?");
  io.stdin.write("  Client notes  \r");
  await io.waitFor("What note?");
  io.stdin.write("\r");
  await io.waitFor("Done.");
  io.stdin.write("/exit\r");
  assert.equal(await run, 0);
  assert.doesNotMatch(io.read(), /Type a number|1 to 0/);
  assert.deepEqual(replies.map(r => (r.modifiedInput as { answers: unknown }).answers), [
    { "What label?": "Client notes" }, {},
  ]);
});

test("a turn with an approval is linear plain text answered by number", async () => {
  const io = harness();
  const decisions: PermissionBrokerResult["decision"][] = [];
  const options: TuiOptions = {
    noColor: false,
    stdin: io.stdin as unknown as NodeJS.ReadStream,
    stdout: io.stdout as unknown as NodeJS.WriteStream,
    stderr: io.stdout as unknown as NodeJS.WriteStream,
    loadStartupOptions: async () => ({ initialModel: "fixture/model", initialMode: "build" }),
    submitPrompt: async (prompt, submit) => {
      submit.onEvent?.({ type: SessionEventType.ToolCallStarted, payload: { toolCallId: "c1", toolName: "Bash" } } as never);
      const answer = await submit.requestPermission!({
        requestId: "r1",
        toolCallId: "c1",
        toolName: "Bash",
        input: { command: "ls -la", description: "List the files" },
        reason: "List the files",
      } as unknown as PermissionBrokerRequest);
      decisions.push(answer.decision);
      submit.onEvent?.({ type: SessionEventType.ToolCallResult, payload: { toolCallId: "c1" } } as never);
      return { response: `| a | b |\n| - | - |\nYou said ${typeof prompt === "string" ? prompt : prompt.text}` };
    },
  };
  const run = runScreenReaderTui(options);
  await io.waitFor("Ready.");
  io.stdin.write("list files\r");
  await io.waitFor("Type a number and press Enter.");
  io.stdin.write("9\r");
  await io.waitFor("Type a number from 1 to 4.");
  io.stdin.write("1\r");
  await io.waitFor("Done.");
  io.stdin.write("/exit\r");
  assert.equal(await run, 0);
  const output = io.read();
  for (const line of [
    "Model: fixture/model. Mode: build.",
    "Working.",
    "Running tool Bash.",
    "Waiting for your approval.",
    "Approval needed for Bash: List the files",
    "Command: ls -la",
    "1. Allow once",
    "2. Always allow in this project",
    "3. Deny",
    "4. Deny and tell the agent why",
    "Allow once.",
    "Tool Bash finished.",
    "Orvlet:",
    "You said list files",
    "Done.",
    "Goodbye.",
  ]) {
    assert.ok(output.includes(line), `missing ${line}:\n${output}`);
  }
  assert.deepEqual(decisions, ["allow"]);
  assert.ok(!output.includes("\u001b"), "no escape sequences");
  assert.doesNotMatch(output, BOX_DRAWING, "no box drawing or braille spinners");
});

test("a selection is a numbered list; escape sequences in model text are removed", async () => {
  const io = harness();
  const prompts: string[] = [];
  const options: TuiOptions = {
    noColor: false,
    stdin: io.stdin as unknown as NodeJS.ReadStream,
    stdout: io.stdout as unknown as NodeJS.WriteStream,
    stderr: io.stdout as unknown as NodeJS.WriteStream,
    submitPrompt: async (prompt) => {
      const text = typeof prompt === "string" ? prompt : prompt.text;
      prompts.push(text);
      if (text === "/resume") {
        return {
          response: "Select a session to resume.",
          selection: {
            title: "Resume",
            prompt: "Choose a session.",
            emptyMessage: "None.",
            items: [
              { id: "a", primary: "First task", command: "/resume sess_a" },
              { id: "b", primary: "Second task", command: "/resume sess_b" },
            ],
          },
        };
      }
      return { response: "\u001b[31mResumed\u001b[0m." };
    },
  };
  const run = runScreenReaderTui(options);
  await io.waitFor("Ready.");
  io.stdin.write("/resume\n");
  await io.waitFor("2. Second task");
  io.stdin.write("2\n");
  await io.waitFor("Resumed.");
  io.stdin.end();
  assert.equal(await run, 0);
  assert.deepEqual(prompts, ["/resume", "/resume sess_b"]);
  assert.ok(!io.read().includes("\u001b"));
  assert.equal(screenReaderText("a\u001b]0;t\u0007b\u0007c"), "abc");
});
