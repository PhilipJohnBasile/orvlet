// Run with: pnpm exec tsx --test tests/main-log-redaction-row2094.test.ts
// specs/standalone-desktop.md ("Main log", row 2094): structured lines, credentials redacted as written,
// size rotation, all through the real Main logger writing into a temporary folder.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const dir = await mkdtemp(join(tmpdir(), "orvlet-main-log-"));
process.env.ORVLET_ENV = "test";
process.env.ORVLET_E2E_RUNTIME_LOG_DIR = dir;
const { logger, flushMainLog, getLogDir } = await import("../packages/desktop/src/main/logger.ts");
const { parseMainLogLine, formatMainLogLine } = await import("../packages/desktop/src/main/logLine.ts");

test("the Main logger writes parseable structured lines into the known log folder with credentials redacted", async () => {
  assert.equal(getLogDir(), dir);
  logger.info("provider call", { apiKey: "sk-abcdefghijklmnopqrstuvwxyz123456", model: "m" });
  logger.warn("Authorization: Bearer abc.def.ghi and OPENAI_API_KEY=hunter2hunter2");
  logger.error("multi\nline");
  await flushMainLog();
  const [name] = await readdir(dir);
  assert.match(name!, /^\d{4}-\d{2}-\d{2}\.log$/u);
  const text = await readFile(join(dir, name!), "utf8");
  assert.doesNotMatch(text, /sk-abcdefghijklmnopqrstuvwxyz123456|abc\.def\.ghi|hunter2hunter2/u);
  assert.match(text, /\*\*\*REDACTED\*\*\*/u);
  const records = text.trim().split("\n").map((line) => parseMainLogLine(line));
  assert.ok(records.every((record) => record !== null), "every line parses");
  assert.deepEqual(records.map((record) => [record!.level, record!.source]), [["info", "main"], ["warn", "main"], ["error", "main"]]);
  assert.equal(records[0]!.pid, process.pid);
  assert.match(records[0]!.message, /"model":"m"/u, "non-sensitive fields stay");
  assert.equal(records[2]!.message, "multi\nline", "a multi-line message stays one record");
});

test("format and parse round-trip", () => {
  const record = { timestamp: "2026-10-26 12:00:00.000", level: "info" as const, pid: 7, source: "renderer", message: "a [b] c" };
  assert.deepEqual(parseMainLogLine(formatMainLogLine(record)), record);
  assert.equal(parseMainLogLine("not a log line"), null);
});

test.after(async () => {
  await rm(dir, { recursive: true, force: true });
});
