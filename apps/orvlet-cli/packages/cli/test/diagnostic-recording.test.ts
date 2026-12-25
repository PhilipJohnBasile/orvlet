// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/diagnostic-recording.test.ts
// Local diagnostic recording (specs/local-diagnostic-recording.md): redaction and its counts, bounded
// segments, the preference, and the recorder: nothing while off, recording after an explicit enable,
// no append after disable, restart reading the same preference, and no write through a planted link.
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createNodeLoggerFactory, setProcessLogEntrySink } from "@orvlet/adapters/logging";
import {
  MAX_ENTRY_BYTES,
  diagnosticEntryFromLog,
  diagnosticEntrySchema,
  redactStoredDiagnosticEntry,
} from "../src/diagnostics/diagnostic-entry.ts";
import {
  appendDiagnosticLines,
  diagnosticPaths,
  readDiagnosticEntries,
  readDiagnosticPreference,
  withDiagnosticsLock,
  writeDiagnosticPreference,
} from "../src/diagnostics/diagnostic-store.ts";
import { createDiagnosticRecorder, diagnosticCommandKind } from "../src/diagnostics/diagnostic-recorder.ts";

const now = () => new Date();
const SECRET = "sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";

async function tempDirectory(t: test.TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-diagnostics-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "diagnostics");
}

function manualTimers() {
  return { setTimer: () => 1, clearTimer: () => undefined };
}

test("record-time redaction replaces secrets, home paths, e-mail, URL queries, IPs and content fields, and counts them", () => {
  const entry = diagnosticEntryFromLog(
    {
      timestamp: "2026-10-06T12:00:00.000Z",
      level: "warn",
      module: "provider.http",
      event: "model_request.failed",
      message: `Request to https://api.example.test/v1/messages?key=abc123 from 192.168.1.20 failed with ${SECRET} for jane.doe@example.com in /Users/jane/projects/secret-plan/notes.md`,
      sessionId: "sess_1",
      durationMs: 812,
      context: {
        prompt: "Write my payroll plan",
        arguments: { file_path: "/Users/jane/x" },
        headers: { authorization: "Bearer abc" },
        password: "hunter2",
        promptTokens: 512,
        host: "127.0.0.1",
        peer: "fd7a:115c:a1e0::5",
        note: `Bearer ${SECRET}`,
      },
      error: { name: "ProviderError", code: "E_STATUS_401", message: `401 for ${SECRET}` },
    },
    4242,
    now,
  );
  const text = JSON.stringify(entry);
  for (const leaked of [SECRET, "jane.doe@example.com", "/Users/jane", "abc123", "192.168.1.20", "fd7a:115c", "hunter2", "payroll"]) {
    assert.equal(text.includes(leaked), false, `${leaked} must not be recorded`);
  }
  assert.equal(entry.context?.promptTokens, 512, "token counts stay readable");
  assert.equal(entry.context?.host, "127.0.0.1", "loopback stays readable");
  assert.equal(entry.durationMs, 812);
  assert.equal(entry.pid, 4242);
  assert.equal(entry.error?.code, "E_STATUS_401");
  assert.ok((entry.redactions?.secret ?? 0) >= 3);
  assert.equal(entry.redactions?.homePath, 1);
  assert.equal(entry.redactions?.email, 1);
  assert.equal(entry.redactions?.url, 1);
  assert.equal(entry.redactions?.ipAddress, 2);
  assert.equal(entry.redactions?.contentField, 3);

  // The export-time pass finds nothing new and never counts a marker twice.
  const again = redactStoredDiagnosticEntry(entry);
  assert.deepEqual(Object.values(again.counts).reduce((sum, value) => sum + value, 0), 0);
  assert.equal(JSON.stringify(again.entry).includes(SECRET), false);
});

test("a home folder outside /Users and /home is replaced wherever it appears", () => {
  const home = "/Volumes/Data/people/ann";
  const entry = diagnosticEntryFromLog(
    { level: "info", message: `Opened ${home}/.orvlet/sessions.db`, context: { storageRoot: `${home}/.orvlet`, other: "/Volumes/Data/shared/readme.md" } },
    1,
    now,
    { homeDirectories: [home, undefined, "/"] },
  );
  assert.equal(JSON.stringify(entry).includes(home), false);
  assert.equal(entry.message, "Opened [USER_PATH]");
  assert.equal(entry.context?.storageRoot, "[USER_PATH]");
  assert.equal(entry.context?.other, "/Volumes/Data/shared/readme.md", "paths outside the home folder stay");
  assert.equal(entry.redactions?.homePath, 2);
  // The export pass with the same home finds nothing new.
  assert.equal(redactStoredDiagnosticEntry(entry, { homeDirectories: [home] }).counts.homePath, 0);
});

test("entries stay within their bounds; clock times are not mistaken for IP addresses", () => {
  const entry = diagnosticEntryFromLog(
    { level: "info", message: `x`.repeat(5_000), context: { big: "y".repeat(5_000), time: "12:34:56", nested: { a: { b: { c: { d: 1 } } } } } },
    1,
    now,
  );
  assert.ok(entry.message.length <= 1_001);
  assert.ok(Buffer.byteLength(JSON.stringify(entry), "utf8") <= MAX_ENTRY_BYTES);
  assert.ok((entry.redactions?.truncated ?? 0) >= 2);
  assert.equal(entry.context?.time, "12:34:56");
  assert.equal(entry.redactions?.ipAddress, undefined);
});

test("record and export redact text metadata without changing ordinary diagnostic identifiers", () => {
  const email = "fixture-owner@example.test";
  const metadata = { module: email, event: SECRET, status: email, sessionId: SECRET, turnId: email, toolCallId: SECRET };
  const recorded = diagnosticEntryFromLog({
    timestamp: email, level: "warn", message: "Metadata redaction fixture", ...metadata,
    error: { name: email, code: SECRET, message: "Normal error message" },
  }, 1, now);
  const legacy = diagnosticEntrySchema.parse({
    v: 1, at: email, pid: 1, level: "warn", message: "Metadata redaction fixture", ...metadata,
    error: { name: email, code: SECRET, message: "Normal error message" },
  });
  const exported = redactStoredDiagnosticEntry(legacy);
  for (const entry of [recorded, exported.entry]) {
    assert.equal(JSON.stringify(entry).includes(email), false, "email metadata must be redacted");
    assert.equal(JSON.stringify(entry).includes(SECRET), false, "secret metadata must be redacted");
    diagnosticEntrySchema.parse(entry);
  }
  assert.ok((recorded.redactions?.email ?? 0) >= 5);
  assert.ok(exported.counts.secret >= 4);
  const again = redactStoredDiagnosticEntry(recorded);
  assert.equal(Object.values(again.counts).reduce((sum, count) => sum + count, 0), 0);
  const normal = diagnosticEntryFromLog({ level: "info", message: "Done", module: "agent.runtime", event: "turn.completed", status: "completed", sessionId: "sess_123", turnId: "turn_123", toolCallId: "tool_123", error: { name: "ProviderError", code: "E_STATUS_401" } }, 1, now);
  assert.equal(normal.sessionId, "sess_123");
  assert.equal(normal.error?.code, "E_STATUS_401");
});

test("recorded entries honor the exact UTF-8 byte cap including metadata and redaction counts", () => {
  for (const message of ["界".repeat(1000), "\u0000".repeat(1000), "🧭".repeat(1000)]) {
    const entry = diagnosticEntryFromLog({
      level: "warn", message, module: "界".repeat(200), event: "界".repeat(200),
      sessionId: "界".repeat(200), turnId: "界".repeat(200), toolCallId: "界".repeat(200),
      context: { email: "fixture-owner@example.test" },
    }, 1, now);
    const bytes = Buffer.byteLength(JSON.stringify(entry), "utf8");
    assert.ok(bytes <= MAX_ENTRY_BYTES, `recorded entry is ${bytes} bytes`);
    assert.ok((entry.redactions?.truncated ?? 0) > 0);
    diagnosticEntrySchema.parse(entry);
    for (const character of entry.message) assert.doesNotMatch(character, /^[\uD800-\uDFFF]$/u);
  }
});

test("export bounds legacy entries after redaction without changing stored data", () => {
  const legacy = diagnosticEntrySchema.parse({
    v: 1, at: now().toISOString(), pid: 1, level: "warn", message: "\u0000".repeat(1000),
    module: "界".repeat(200), event: "界".repeat(200),
    context: { email: "fixture-owner@example.test" }, redactions: { secret: 1 },
  });
  const original = JSON.stringify(legacy);
  const exported = redactStoredDiagnosticEntry(legacy);
  const bytes = Buffer.byteLength(JSON.stringify(exported.entry), "utf8");
  assert.ok(bytes <= MAX_ENTRY_BYTES, `exported entry is ${bytes} bytes`);
  assert.ok(exported.counts.truncated > 0);
  assert.equal(exported.counts.email, 1);
  assert.deepEqual(exported.entry.redactions, { secret: 1 }, "record-time counts retain their provenance");
  assert.equal(JSON.stringify(legacy), original, "export never rewrites stored data");
  diagnosticEntrySchema.parse(exported.entry);
});

test("segments rotate within maxBytes and keep the newest entries in order", async (t) => {
  const paths = diagnosticPaths(await tempDirectory(t));
  const maxBytes = 4_000;
  const lines = Array.from({ length: 120 }, (_, index) => JSON.stringify(diagnosticEntryFromLog({ level: "info", message: `entry ${index}` }, 1, now)));
  for (const line of lines) await appendDiagnosticLines(paths, [line], maxBytes);
  const recording = await readDiagnosticEntries(paths);
  assert.ok(recording.bytes <= maxBytes, `recording is ${recording.bytes} bytes`);
  const messages = recording.entries.map((entry) => entry.message);
  assert.equal(messages.at(-1), "entry 119", "the newest entry is kept");
  assert.equal(messages.includes("entry 0"), false, "the oldest entries left first");
  const numbers = messages.map((message) => Number(message.split(" ")[1]));
  assert.deepEqual(numbers, [...numbers].sort((left, right) => left - right), "entries stay in order");
});

test("the preference: missing is off, an unreadable file is reported, a saved one is read back", async (t) => {
  const paths = diagnosticPaths(await tempDirectory(t));
  assert.deepEqual(await readDiagnosticPreference(paths), { kind: "missing" });
  await mkdir(paths.directory, { recursive: true });
  await writeFile(paths.preference, "{not json");
  assert.equal((await readDiagnosticPreference(paths)).kind, "unreadable");
  await withDiagnosticsLock(paths, () =>
    writeDiagnosticPreference(paths, { version: 1, enabled: true, changedAt: "2026-10-06T12:00:00.000Z", maxBytes: 2 * 1024 * 1024 }),
  );
  const read = await readDiagnosticPreference(paths);
  assert.equal(read.kind, "loaded");
  assert.equal(read.kind === "loaded" && read.preference.enabled, true);
  assert.equal((await lstat(paths.preference)).mode & 0o777, 0o600);
});

test("the recorder keeps nothing while off, records after an explicit enable, and appends nothing after disable", async (t) => {
  const directory = await tempDirectory(t);
  const paths = diagnosticPaths(directory);
  // A controllable clock: the recorder re-reads the preference at most once a second while logging.
  let clock = Date.now();
  const recorder = createDiagnosticRecorder({ resolveDirectory: () => directory, now: () => new Date(clock), ...manualTimers() });

  // Default: no preference file. Nothing is written and no recording file appears.
  recorder.record({ level: "info", message: "before any opt-in" });
  await recorder.flush();
  assert.equal((await readDiagnosticEntries(paths)).entries.length, 0);
  await assert.rejects(lstat(paths.directory), "nothing, not even the folder, is created while off");

  // Explicit opt-in; the same process picks it up after its one-second preference cache expires.
  const enabledAt = new Date(clock);
  await withDiagnosticsLock(paths, () =>
    writeDiagnosticPreference(paths, { version: 1, enabled: true, changedAt: enabledAt.toISOString(), maxBytes: 2 * 1024 * 1024 }),
  );
  recorder.record({ level: "info", message: "within the cache second after the opt-in" });
  assert.equal(recorder.pending(), 0, "while the cached preference says off, nothing is kept");
  clock += 1_500;
  recorder.record({ timestamp: new Date(enabledAt.getTime() - 60_000).toISOString(), level: "info", message: "logged before the opt-in" });
  recorder.record({ level: "warn", message: `after the opt-in with ${SECRET}` });
  await recorder.flush();
  let recorded = (await readDiagnosticEntries(paths)).entries.map((entry) => entry.message);
  assert.deepEqual(recorded, ["after the opt-in with [REDACTED]"], "only entries logged after the opt-in are kept");

  // Disable while the process keeps logging: nothing is appended after disable returns.
  recorder.record({ level: "info", message: "queued before disable" });
  await withDiagnosticsLock(paths, () =>
    writeDiagnosticPreference(paths, { version: 1, enabled: false, changedAt: new Date().toISOString(), maxBytes: 2 * 1024 * 1024 }),
  );
  const sizeAfterDisable = (await readDiagnosticEntries(paths)).bytes;
  for (let index = 0; index < 50; index += 1) recorder.record({ level: "info", message: `after disable ${index}` });
  await recorder.flush();
  await recorder.flush();
  recorded = (await readDiagnosticEntries(paths)).entries.map((entry) => entry.message);
  assert.deepEqual(recorded, ["after the opt-in with [REDACTED]"], "recorded entries are kept and nothing was added");
  assert.equal((await readDiagnosticEntries(paths)).bytes, sizeAfterDisable);
  recorder.dispose();

  // A restarted process reads the same preference: still off, still nothing added.
  const restarted = createDiagnosticRecorder({ resolveDirectory: () => directory, ...manualTimers() });
  restarted.record({ level: "info", message: "after restart while off" });
  await restarted.flush();
  assert.equal((await readDiagnosticEntries(paths)).entries.length, 1);

  // Turned on again, the restarted process records.
  await withDiagnosticsLock(paths, () =>
    writeDiagnosticPreference(paths, { version: 1, enabled: true, changedAt: new Date(Date.now() - 1_000).toISOString(), maxBytes: 2 * 1024 * 1024 }),
  );
  const third = createDiagnosticRecorder({ resolveDirectory: () => directory, ...manualTimers() });
  third.record({ level: "info", message: "after restart while on" });
  await third.flush();
  assert.equal((await readDiagnosticEntries(paths)).entries.at(-1)?.message, "after restart while on");
  restarted.dispose();
  third.dispose();
});

test("a link planted at a segment path is never written through", async (t) => {
  const directory = await tempDirectory(t);
  const paths = diagnosticPaths(directory);
  await mkdir(directory, { recursive: true });
  const outside = join(directory, "..", "outside.txt");
  await writeFile(outside, "original\n");
  await symlink(outside, paths.segments[0]);
  await withDiagnosticsLock(paths, () =>
    writeDiagnosticPreference(paths, { version: 1, enabled: true, changedAt: new Date(Date.now() - 1_000).toISOString(), maxBytes: 2 * 1024 * 1024 }),
  );
  const recorder = createDiagnosticRecorder({ resolveDirectory: () => directory, ...manualTimers() });
  recorder.record({ level: "info", message: "must not reach the link target" });
  await recorder.flush();
  assert.equal(await readFile(outside, "utf8"), "original\n");
  recorder.dispose();
});

test("the logger forwards every written entry to the process sink once it is installed", async (t) => {
  const directory = await tempDirectory(t);
  const received: Array<Record<string, unknown>> = [];
  const previous = setProcessLogEntrySink((entry) => received.push(entry));
  t.after(() => setProcessLogEntrySink(previous));
  const logger = createNodeLoggerFactory({ logDir: join(directory, "log"), env: {} }).createLogger("orvlet");
  logger.info("Model request completed", { event: "model_request.completed", durationMs: 25, apiKey: "should-not-pass" });
  assert.equal(received.length, 1);
  assert.equal(received[0]?.event, "model_request.completed");
  assert.equal(JSON.stringify(received[0]).includes("should-not-pass"), false, "the sink receives the log redactor's output");
});

test("the command kind is coarse and never carries prompt text", () => {
  assert.equal(diagnosticCommandKind(["app-server", "--stdio"]), "app-server");
  assert.equal(diagnosticCommandKind(["exec", "summarize ~/secret.txt"]), "exec");
  assert.equal(diagnosticCommandKind(["-p", "my private prompt"]), "prompt");
  assert.equal(diagnosticCommandKind([]), "tui");
});

test("a smaller maxBytes applies on the next append", async (t) => {
  const paths = diagnosticPaths(await tempDirectory(t));
  const entry = (index: number) => JSON.stringify(diagnosticEntryFromLog({ level: "info", message: `entry ${index}` }, 1, now));
  for (let index = 0; index < 400; index += 1) await appendDiagnosticLines(paths, [entry(index)], 64_000);
  assert.ok((await readDiagnosticEntries(paths)).bytes > 8_000, "the larger bound was filled first");
  await appendDiagnosticLines(paths, [entry(400)], 8_000);
  const recording = await readDiagnosticEntries(paths);
  assert.ok(recording.bytes <= 8_000, `recording is ${recording.bytes} bytes after shrinking`);
  const messages = recording.entries.map((item) => item.message);
  assert.equal(messages.at(-1), "entry 400", "the newest entry is kept last");
  const numbers = messages.map((message) => Number(message.split(" ")[1]));
  assert.deepEqual(numbers, [...numbers].sort((left, right) => left - right), "entries stay oldest first");
  assert.equal(recording.skipped, 0);
});
