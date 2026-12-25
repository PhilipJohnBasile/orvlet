// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/terminalProgramStatus.row1637.test.ts
// specs/program-status-osc7501.md (ledger row 1637): a terminal pane's xterm consumes OSC 7501 and
// answers the support query as terminal-generated input, in order with device attributes.
import assert from "node:assert/strict";
import test from "node:test";
import xtermHeadless from "@xterm/headless";
import { registerTerminalProgramStatusHandler } from "../src/terminal/terminalProgramStatus.ts";

const { Terminal } = xtermHeadless as unknown as typeof import("@xterm/headless");

test("the support query is answered before device attributes; reports are consumed, not drawn", async () => {
  const term = new Terminal({ allowProposedApi: true, cols: 40, rows: 4 });
  const sent: string[] = [];
  term.onData((data) => sent.push(data));
  const handler = registerTerminalProgramStatusHandler(term.parser, (data) => term.input(data, false));
  await new Promise<void>((resolve) => term.write("\u001b]7501;?\u001b\\\u001b[c", resolve));
  assert.equal(sent[0], "\u001b]7501;?\u001b\\");
  // eslint-disable-next-line no-control-regex -- A device attributes reply is an escape sequence.
  assert.match(sent[1] ?? "", /^\u001b\[\?[0-9;]*c$/u, "device attributes come after");
  await new Promise<void>((resolve) => term.write("A\u001b]7501;state=working:app=orvlet\u001b\\B", resolve));
  assert.equal(term.buffer.active.getLine(0)?.translateToString(true), "AB");
  assert.equal(sent.length, 2, "a report is not answered");
  handler.dispose();
  term.dispose();
});
