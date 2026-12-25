// Synthetic Node/jsdom benchmark: no Electron rendering, PTY or model. Run with tsx and UI tsconfig.
import { JSDOM } from "jsdom";
const dom = new JSDOM("<!doctype html><html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.window.document, self: dom.window });
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { ScrollbackBudget, terminalBufferBytes } from "../src/terminal/scrollbackBudget.js";
const { Terminal } = await import("@xterm/xterm");
const chunk = `${"x".repeat(1999)}\r\n`;
const utf8 = new TextEncoder();
const rounds = [];
for (let round = 0; round < 4; round += 1) {
  for (const enabled of (round % 2 ? [true, false] : [false, true])) {
    const term = new Terminal({ cols: 2000, rows: 24, scrollback: 5000, allowProposedApi: true });
    const budget = enabled ? new ScrollbackBudget(term) : undefined;
    const preload = chunk.repeat(4200);
    term.write(preload); budget?.note(preload);
    await new Promise<void>((resolve) => term.write("", resolve));
    await new Promise((resolve) => setTimeout(resolve, 60));
    let scans = 0;
    const normal = term.buffer.normal;
    const original = normal.getLine.bind(normal);
    normal.getLine = (index) => { scans += 1; return original(index); };
    let queuedInputBytes = 0;
    let queuedPeakBytes = 0;
    const started = performance.now();
    // Sustained 2 KB chunks in 100-write batches, with no 32 ms idle until completion.
    for (let batch = 0; batch < 40; batch += 1) {
      for (let index = 0; index < 100; index += 1) {
        queuedInputBytes += utf8.encode(chunk).length;
        queuedPeakBytes = Math.max(queuedPeakBytes, queuedInputBytes);
        term.write(chunk, () => { queuedInputBytes -= utf8.encode(chunk).length; });
        budget?.note(chunk);
      }
      await new Promise<void>((resolve) => term.write("", resolve));
    }
    const parsedMs = performance.now() - started;
    await new Promise((resolve) => setTimeout(resolve, 80));
    const settledMs = performance.now() - started;
    const measurementLineReads = scans;
    const retainedBytes = terminalBufferBytes(term.buffer.normal) + terminalBufferBytes(term.buffer.alternate);
    assert.equal(queuedInputBytes, 0);
    if (enabled) {
      assert.ok(retainedBytes <= 8 * 1024 * 1024, `${retainedBytes} retained bytes`);
      assert.ok(measurementLineReads < 100_000, `${measurementLineReads} line reads: per-chunk rescanning regression`);
    }
    rounds.push({ round, enabled, cols: 2000, rows: 24, preloadInputBytes: utf8.encode(preload).length,
      sustainedInputBytes: 4000 * utf8.encode(chunk).length, chunks: 4000, batchChunks: 100,
      parsedMs, settledMs, measurementLineReads, retainedBytes, queuedPeakBytes, queuedAtEndBytes: queuedInputBytes });
    budget?.dispose(); term.dispose();
  }
}
console.log(JSON.stringify({ environment: { node: process.version, platform: process.platform, arch: process.arch },
  qualification: "synthetic Node/jsdom public xterm; wall time includes parsing and budget; settled time includes fixed 80 ms wait; queued bytes track admitted callbacks, not raw-history or heap", rounds }, null, 2));

dom.window.close();
