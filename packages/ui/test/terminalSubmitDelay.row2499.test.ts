// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/terminalSubmitDelay.row2499.test.ts
// Row 2499: a pasted multi-line block is submitted after a short delay so a CLI agent does not lose the Return.
import assert from "node:assert/strict";
import test from "node:test";
import { MULTILINE_SUBMIT_DELAY_MS, sendTextToTerminal, type TerminalInstanceEntry } from "../src/terminal/terminalInstanceRegistry.js";

function fakeEntry(bracketed: boolean) {
  const inputs: Array<{ at: number; data: string }> = [];
  const start = Date.now();
  const entry = {
    term: { modes: { bracketedPasteMode: bracketed }, input: (data: string) => inputs.push({ at: Date.now() - start, data }) },
    focus: () => undefined,
  } as unknown as TerminalInstanceEntry;
  return { entry, inputs };
}

test("a one-line command is submitted at once", () => {
  const { entry, inputs } = fakeEntry(true);
  assert.deepEqual(sendTextToTerminal(entry, "ls -la", { run: true }), { ok: true });
  assert.deepEqual(inputs.map((input) => input.data), ["\u001b[200~ls -la\u001b[201~", "\r"]);
});

test("a multi-line paste is followed by Return only after the delay", async () => {
  const { entry, inputs } = fakeEntry(true);
  assert.deepEqual(sendTextToTerminal(entry, "line one\nline two", { run: true }), { ok: true });
  assert.equal(inputs.length, 1, "only the paste is written now");
  assert.ok(inputs[0]!.data.includes("line one"));
  await new Promise((resolve) => setTimeout(resolve, MULTILINE_SUBMIT_DELAY_MS + 80));
  assert.equal(inputs.length, 2);
  assert.equal(inputs[1]!.data, "\r");
  assert.ok(inputs[1]!.at >= MULTILINE_SUBMIT_DELAY_MS - 10, `Return came after ${inputs[1]!.at} ms`);
});

test("the caller can ask for no delay or another one, and nothing is submitted without run", async () => {
  const none = fakeEntry(true);
  sendTextToTerminal(none.entry, "a\nb", { run: true, submitDelayMs: 0 });
  assert.equal(none.inputs.length, 2);
  const typed = fakeEntry(true);
  sendTextToTerminal(typed.entry, "a\nb");
  await new Promise((resolve) => setTimeout(resolve, MULTILINE_SUBMIT_DELAY_MS + 50));
  assert.equal(typed.inputs.length, 1, "no Return unless run");
});
