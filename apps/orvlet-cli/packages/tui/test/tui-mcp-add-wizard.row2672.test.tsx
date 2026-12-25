// Run with: pnpm --filter @orvlet/tui exec tsx --test test/tui-mcp-add-wizard.row2672.test.tsx
// specs/headless-cli.md "MCP setup wizard": the real TUI renderer, real keystrokes through the question panel.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createTestRenderer } from "@mbears/opentui-core/testing";
import { planMcpAdd, splitCommandLine } from "../src/app-mcp-add-wizard.js";
import { runTuiWithRenderer } from "../src/tui.js";
import type { TuiOptions } from "../src/types.js";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Types like a person: one key at a time, letting the panel re-render between keys. */
async function typeSlowly(setup: Awaited<ReturnType<typeof createTestRenderer>>, text: string): Promise<void> {
  for (const char of text) {
    await setup.mockInput.typeText(char);
    await wait(25);
    await setup.renderOnce();
  }
}
async function frameWhen(setup: Awaited<ReturnType<typeof createTestRenderer>>, matches: (frame: string) => boolean): Promise<string> {
  let frame = "";
  for (let attempt = 0; attempt < 300; attempt += 1) {
    await wait(10);
    await setup.renderOnce();
    frame = setup.captureCharFrame();
    if (matches(frame)) return frame;
  }
  throw new Error(`Timed out waiting for the frame:\n${frame}`);
}

test("answers become `orvlet mcp add` arguments; bad names and cancels add nothing", () => {
  const base = { "How does the MCP server run?": "Command", "What should the server be called?": "notes", "What is its address or command?": `node "my server.js" --flag`, "Where should it be saved?": "Project" };
  assert.deepEqual(planMcpAdd(base), { ok: true, argv: ["add", "notes", "--scope", "project", "--", "node", "my server.js", "--flag"], summary: `notes (project): node "my server.js" --flag` });
  assert.deepEqual(planMcpAdd({ ...base, "How does the MCP server run?": "Web address", "What is its address or command?": "https://example.com/mcp", "Where should it be saved?": "User" }).ok, true);
  assert.equal(planMcpAdd({ ...base, "What should the server be called?": "bad name!" }).ok, false);
  assert.equal(planMcpAdd({ ...base, "What is its address or command?": "Cancel" }).ok, false);
  assert.deepEqual(splitCommandLine(`a 'b c' "d e" f`), ["a", "b c", "d e", "f"]);
});

test("/mcp-add walks the real question panel and runs the add with the typed answers", { timeout: 60_000 }, async () => {
  const setup = await createTestRenderer({ width: 120, height: 36, exitOnCtrlC: false });
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  const calls: string[][] = [];
  const submitted: string[] = [];
  const options: TuiOptions = {
    noColor: true, stderr: stream, stdout: stream, stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    workspaceDirectory: "/fixture/mcp-add", initialMode: "build", initialModel: "fixture/model", initialResult: { response: "" },
    submitPrompt: async (prompt) => { submitted.push(typeof prompt === "string" ? prompt : prompt.text); return { response: "unexpected" }; },
    addMcpServer: async (argv) => { calls.push([...argv]); return { ok: true, message: "Added “notes” to the fixture config." }; },
  };
  const exited = runTuiWithRenderer(options, setup.renderer);
  try {
    await frameWhen(setup, (frame) => frame.includes("Type a prompt"));
    await setup.mockInput.typeText("/mcp-add");
    await frameWhen(setup, (frame) => frame.includes("/mcp-add"));
    setup.mockInput.pressEnter();
    await frameWhen(setup, (frame) => frame.includes("How does the MCP server run?"));
    setup.mockInput.pressEnter(); // Command
    await frameWhen(setup, (frame) => frame.includes("What should the server be called?"));
    await setup.mockInput.typeText("o");
    await frameWhen(setup, (frame) => frame.includes("Type custom answer"));
    await typeSlowly(setup, "notes");
    await frameWhen(setup, (frame) => frame.includes("notes"));
    setup.mockInput.pressEnter(); // accept the typed text
    await frameWhen(setup, (frame) => frame.includes("Other - notes"));
    setup.mockInput.pressEnter(); // next question
    await frameWhen(setup, (frame) => frame.includes("What is its address or command?"));
    await setup.mockInput.typeText("o");
    await frameWhen(setup, (frame) => frame.includes("Type custom answer"));
    await typeSlowly(setup, "node server.js --stdio");
    await frameWhen(setup, (frame) => frame.includes("node server.js --stdio"));
    setup.mockInput.pressEnter();
    await frameWhen(setup, (frame) => frame.includes("Other - node server.js --stdio"));
    setup.mockInput.pressEnter();
    await frameWhen(setup, (frame) => frame.includes("Where should it be saved?"));
    setup.mockInput.pressEnter(); // User
    await frameWhen(setup, (frame) => /review/iu.test(frame));
    setup.mockInput.pressEnter(); // submit the review
    await frameWhen(setup, (frame) => frame.includes("Added “notes”"));
    assert.deepEqual(calls, [["add", "notes", "--scope", "user", "--", "node", "server.js", "--stdio"]]);
    assert.deepEqual(submitted, [], "the wizard never reaches the model");
  } finally {
    setup.renderer.destroy();
    await exited.catch(() => undefined);
  }
});

test("a short multi-line paste stays in the prompt as lines and Enter submits it as one message", { timeout: 30_000 }, async () => {
  const setup = await createTestRenderer({ width: 120, height: 36, exitOnCtrlC: false });
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  const submitted: string[] = [];
  const options: TuiOptions = {
    noColor: true, stderr: stream, stdout: stream, stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    workspaceDirectory: "/fixture/paste", initialMode: "build", initialModel: "fixture/model", initialResult: { response: "" },
    submitPrompt: async (prompt) => { submitted.push(typeof prompt === "string" ? prompt : prompt.text); return { response: "Received." }; },
  };
  const exited = runTuiWithRenderer(options, setup.renderer);
  try {
    await frameWhen(setup, (frame) => frame.includes("Type a prompt"));
    await setup.mockInput.pasteBracketedText("first line\nsecond line\nthird line");
    await frameWhen(setup, (frame) => frame.includes("first line") && frame.includes("third line"));
    setup.mockInput.pressEnter();
    await frameWhen(setup, () => submitted.length > 0);
    assert.deepEqual(submitted, ["first line\nsecond line\nthird line"]);
  } finally {
    setup.renderer.destroy();
    await exited.catch(() => undefined);
  }
});
