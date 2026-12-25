// Run with: pnpm exec tsx --test packages/services/test/sessionTranscriptExport.row2440.test.ts
// Row 2440: the raw transcript named by "Copy as Markdown" is the session's events with secrets removed.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { redactTranscriptValue, writeRedactedTranscript } from "../src/orvlet-agent/sessionTranscriptExport.ts";

test("row 2440: secret-named keys and token-shaped strings are removed from every event", () => {
  const out = redactTranscriptValue({ a: { apiKey: "sk-abc123456789012345678901", headers: { Authorization: "Bearer abcdefghijklmnopqrstuvwxyz0123" } }, note: "use sk-ant-api03-abcdefghijklmnopqrstuvwx now", list: [{ password: "hunter2" }, "plain"] }) as Record<string, unknown>;
  const text = JSON.stringify(out);
  assert.ok(!text.includes("sk-abc1234"), text);
  assert.ok(!text.includes("hunter2"), text);
  assert.ok(!text.includes("abcdefghijklmnopqrstuvwxyz0123"), text);
  assert.ok(text.includes("plain"));
});

test("row 2440: the file is written owner-only under the given folder with redacted events", async () => {
  const dir = await mkdtemp(join(tmpdir(), "row2440-"));
  try {
    const result = await writeRedactedTranscript({ outDir: join(dir, "transcripts"), sessionId: "s/../1", events: [{ seq: 1, text: "hello", token: "abcdefghijklmnop" }, { seq: 2 }], now: new Date("2026-11-01T00:00:00Z") });
    assert.equal(result.events, 2);
    assert.ok(result.path.startsWith(join(dir, "transcripts")));
    assert.match(result.path, /session-s_{4}1-2026-11-01T00-00-00-000Z\.json$/u);
    const doc = JSON.parse(await readFile(result.path, "utf8"));
    assert.deepEqual([doc.kind, doc.redacted, doc.sessionId, doc.events.length], ["orvlet-session-transcript", true, "s/../1", 2]);
    assert.equal(doc.events[0].token, "[REDACTED]");
    assert.equal((await stat(result.path)).mode & 0o777, 0o600);
    assert.deepEqual((await readdir(join(dir, "transcripts"))).length, 1, "no temp file left");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
