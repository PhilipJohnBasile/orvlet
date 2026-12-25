// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/trace-command.row3204.test.ts
// Row 3204: `orvlet trace summary` reads the OTLP/JSON file Export… saves and prints per-span counts,
// durations and failures; a bad file is reported, not guessed at.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { Writable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runTraceCommand } from "../src/trace-command.js";

const REAL_EXPORT = fileURLToPath(new URL("../../../../../packages/ui/test/fixtures/task-run-trace-export.json", import.meta.url));

function sink() {
  let text = "";
  return { stream: new Writable({ write(chunk, _e, done) { text += String(chunk); done(); } }), text: () => text };
}
async function run(argv: string[]) {
  const out = sink();
  const err = sink();
  const code = await runTraceCommand({ argv, stdout: out.stream, stderr: err.stream });
  return { code, out: out.text(), err: err.text() };
}

test("summarizes the export format the exporter writes: counts, durations, wall time, slowest first", async () => {
  const result = await run(["summary", REAL_EXPORT]);
  assert.equal(result.code, 0, result.out + result.err);
  assert.match(result.out, /Spans: 3 in 1 trace; failures: 0; wall time: 2\.00 s/u);
  assert.match(result.out, /Orvlet task turn\s+1\s+0\s+2\.00 s/u);
  assert.match(result.out, /Orvlet tool Edit\s+1\s+0\s+300 ms/u);
  assert.ok(result.out.indexOf("Slowest spans:") > result.out.indexOf("Orvlet task turn"));
  const json = JSON.parse((await run(["summary", REAL_EXPORT, "--json"])).out);
  assert.equal(json.spanCount, 3);
  assert.equal(json.spans[0].name, "Orvlet task turn");
});

test("failures are counted from error status and failed tool status", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-trace-"));
  try {
    const file = join(dir, "run.json");
    const span = (name: string, start: number, ms: number, extra: object) => ({
      traceId: "a".repeat(32), spanId: "b".repeat(16), name,
      startTimeUnixNano: String(BigInt(start) * 1_000_000_000n), endTimeUnixNano: String(BigInt(start) * 1_000_000_000n + BigInt(ms) * 1_000_000n),
      ...extra,
    });
    await writeFile(file, JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [
      span("Orvlet tool Bash", 1, 5000, { status: { code: 2 } }),
      span("Orvlet tool Bash", 7, 100, { status: { code: 1 }, attributes: [{ key: "orvlet.tool.status", value: { stringValue: "failed" } }] }),
      span("Orvlet tool Read", 8, 20, { status: { code: 1 } }),
    ] }] }] }));
    const result = await run(["summary", file]);
    assert.equal(result.code, 0);
    assert.match(result.out, /failures: 2/u);
    assert.match(result.out, /Orvlet tool Bash\s+2\s+2\s+5\.10 s/u);
    assert.match(result.out, /5\.00 s\s+Orvlet tool Bash\s+\(failed\)/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a missing, non-JSON or non-OTLP file is a problem with exit 1; usage errors exit 1", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-trace-"));
  try {
    const notJson = join(dir, "x.json");
    await writeFile(notJson, "nope");
    const other = join(dir, "y.json");
    await writeFile(other, JSON.stringify({ hello: 1 }));
    for (const file of [notJson, other, join(dir, "missing.json")]) {
      const result = await run(["summary", file]);
      assert.equal(result.code, 1, file);
      assert.match(result.out, /Problem: /u);
    }
    assert.equal((await run([])).code, 1);
    assert.equal((await run(["summary"])).code, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
