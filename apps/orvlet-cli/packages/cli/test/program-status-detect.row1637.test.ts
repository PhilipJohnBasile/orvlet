// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/program-status-detect.row1637.test.ts
// specs/program-status-osc7501.md (ledger row 1637): the CLI's one-time OSC 7501 decision. The
// override decides outright; otherwise a terminal (fake TTY streams here) must answer the support
// query before device attributes. tmux, screen and non-terminals never qualify. Raw mode is restored.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { detectProgramStatusSupport, programStatusPreference } from "../src/program-status-detect.ts";

function terminal(answer: ((query: string) => string | null) | null) {
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; isRaw: boolean; setRawMode(mode: boolean): void };
  stdin.isTTY = true;
  stdin.isRaw = false;
  const rawModes: boolean[] = [];
  stdin.setRawMode = (mode: boolean) => {
    rawModes.push(mode);
    stdin.isRaw = mode;
  };
  const stdout = new PassThrough() as PassThrough & { isTTY: boolean };
  stdout.isTTY = true;
  const queries: string[] = [];
  stdout.on("data", (chunk: Buffer) => {
    const query = chunk.toString("latin1");
    queries.push(query);
    const reply = answer?.(query);
    if (reply) setImmediate(() => stdin.write(reply));
  });
  return { stdin, stdout, rawModes, queries };
}

test("ORVLET_PROGRAM_STATUS decides without asking; tmux, screen, dumb and pipes never qualify", async () => {
  assert.equal(programStatusPreference({ ORVLET_PROGRAM_STATUS: "1" }, false), true);
  assert.equal(programStatusPreference({ ORVLET_PROGRAM_STATUS: "0" }, true), false);
  assert.equal(programStatusPreference({ TMUX: "/tmp/tmux" }, true), false);
  assert.equal(programStatusPreference({ STY: "1.pts" }, true), false);
  assert.equal(programStatusPreference({ TERM: "dumb" }, true), false);
  assert.equal(programStatusPreference({}, false), false);
  assert.equal(programStatusPreference({}, true), undefined);
  const t = terminal(() => "\u001b]7501;?\u001b\\");
  assert.equal(await detectProgramStatusSupport({ ...t, env: { ORVLET_PROGRAM_STATUS: "0" } }), false);
  assert.deepEqual(t.queries, [], "the override never queries the terminal");
});

test("a 7501 answer before device attributes means supported; the query is exact", async () => {
  const t = terminal(() => "\u001b]7501;?:states=idle,working,done,blocked,error\u001b\\\u001b[?62;22c");
  assert.equal(await detectProgramStatusSupport({ ...t, env: {} }), true);
  assert.deepEqual(t.queries, ["\u001b]7501;?\u001b\\\u001b[c"]);
  assert.deepEqual(t.rawModes, [true, false], "raw mode is restored");
});

test("device attributes first, or no answer within the bound, means unsupported", async () => {
  const da = terminal(() => "\u001b[?1;2c");
  assert.equal(await detectProgramStatusSupport({ ...da, env: {} }), false);
  const silent = terminal(null);
  const started = Date.now();
  assert.equal(await detectProgramStatusSupport({ ...silent, env: {}, timeoutMs: 120 }), false);
  assert.ok(Date.now() - started < 1_000);
  assert.deepEqual(silent.rawModes, [true, false]);
});
