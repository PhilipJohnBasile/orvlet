// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/diagnostic-recording-command.test.ts
// `orvlet diagnostics` (specs/local-diagnostic-recording.md): status, enable, disable, show, export
// and clear on a disposable home; the export file, its redaction counts and its mode.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { runDiagnosticsCommand, parseRecordingSize } from "../src/diagnostics-command.ts";
import { diagnosticEntryFromLog } from "../src/diagnostics/diagnostic-entry.ts";
import { appendDiagnosticLines, diagnosticPaths, resolveDiagnosticsDirectory } from "../src/diagnostics/diagnostic-store.ts";
import { isLightCommandInvocation } from "../src/mcp-serve/invocation.ts";

const SECRET = "sk-proj-ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210";

function capture() {
  let value = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      value += chunk.toString();
      callback();
    },
  });
  return { stream, text: () => value };
}

async function home(t: test.TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-diagnostics-cmd-"));
  const previousHome = process.env.HOME;
  // The command reads the user configuration under HOME; keep it inside the disposable folder.
  process.env.HOME = directory;
  t.after(async () => {
    process.env.HOME = previousHome;
    await rm(directory, { recursive: true, force: true });
  });
  const env = { HOME: directory, ORVLET_STORAGE_DIR: join(directory, ".orvlet") };
  return { directory, env };
}

async function run(env: NodeJS.ProcessEnv, cwd: string, ...argv: string[]) {
  const stdout = capture();
  const stderr = capture();
  const stdin = Object.assign(new PassThrough(), { isTTY: false });
  const code = await runDiagnosticsCommand({ argv, stdin, stdout: stdout.stream, stderr: stderr.stream, env, cwd, version: "9.9.9-test" });
  return { code, out: stdout.text(), err: stderr.text() };
}

test("diagnostics is a light command and parses sizes within its bounds", () => {
  assert.equal(isLightCommandInvocation(["diagnostics", "status"]), true);
  assert.equal(parseRecordingSize("256K"), 256 * 1024);
  assert.equal(parseRecordingSize("4M"), 4 * 1024 * 1024);
  assert.equal(parseRecordingSize("2MiB"), 2 * 1024 * 1024);
  assert.equal(parseRecordingSize("100K"), null);
  assert.equal(parseRecordingSize("64M"), null);
  assert.equal(parseRecordingSize("lots"), null);
});

test("status is off by default; enable, disable and size changes are explicit and persisted", async (t) => {
  const { directory, env } = await home(t);
  const folder = resolveDiagnosticsDirectory(env);
  assert.equal(folder, join(directory, ".orvlet", "cli", "diagnostics"));

  let result = await run(env, directory, "status", "--json");
  assert.equal(result.code, 0);
  const initial = JSON.parse(result.out);
  assert.equal(initial.enabled, false);
  assert.equal(initial.preference, "default");
  assert.equal(initial.entries, 0);
  await assert.rejects(stat(folder), "status creates nothing");

  result = await run(env, directory, "enable", "--max-size", "lots");
  assert.equal(result.code, 1);
  await assert.rejects(stat(join(folder, "preference.json")), "an invalid size changes nothing");

  result = await run(env, directory, "enable");
  assert.equal(result.code, 0);
  assert.match(result.out, /Local diagnostic recording is on/u);
  assert.match(result.out, /Nothing is uploaded/u);
  const saved = JSON.parse(await readFile(join(folder, "preference.json"), "utf8"));
  assert.equal(saved.enabled, true);
  assert.equal(saved.maxBytes, 2 * 1024 * 1024);
  assert.equal((await stat(join(folder, "preference.json"))).mode & 0o777, 0o600);

  result = await run(env, directory, "enable");
  assert.match(result.out, /already on/u);
  assert.equal(JSON.parse(await readFile(join(folder, "preference.json"), "utf8")).changedAt, saved.changedAt, "the recording window is unchanged");

  result = await run(env, directory, "enable", "--max-size", "4M");
  assert.equal(JSON.parse(await readFile(join(folder, "preference.json"), "utf8")).maxBytes, 4 * 1024 * 1024);

  result = await run(env, directory, "disable");
  assert.equal(result.code, 0);
  assert.match(result.out, /Local diagnostic recording is off\. Nothing more is recorded\./u);
  result = await run(env, directory, "status");
  assert.match(result.out, /Local diagnostic recording: off since /u);
});

test("export writes the chosen file with redaction counts; it refuses an existing file without --force", async (t) => {
  const { directory, env } = await home(t);
  const paths = diagnosticPaths(resolveDiagnosticsDirectory(env));
  await run(env, directory, "enable");
  const entries = [
    diagnosticEntryFromLog({ level: "error", module: "provider", message: `401 with ${SECRET} for ann@example.com`, context: { prompt: "my private prompt" } }, 7, () => new Date()),
    diagnosticEntryFromLog({ level: "info", event: "tool.completed", message: "Read finished", durationMs: 4 }, 7, () => new Date()),
  ];
  await appendDiagnosticLines(paths, entries.map((entry) => JSON.stringify(entry)), 2 * 1024 * 1024);

  let result = await run(env, directory, "export");
  assert.equal(result.code, 1, "export needs --output");

  const target = join(directory, "diagnostics-export.json");
  result = await run(env, directory, "export", "--output", "diagnostics-export.json");
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /Exported 2 diagnostic entries to .*diagnostics-export\.json\. Nothing was uploaded\./u);
  assert.match(result.out, /Redacted: 1 secrets, 0 home folder paths, 1 e-mail addresses, 0 URL queries, 0 IP addresses, 1 content fields, 0 shortened values\./u);
  const text = await readFile(target, "utf8");
  assert.equal(text.includes(SECRET), false);
  assert.equal(text.includes("ann@example.com"), false);
  assert.equal(text.includes("my private prompt"), false);
  const exported = JSON.parse(text);
  assert.equal(exported.format, "orvlet-diagnostics");
  assert.equal(exported.cliVersion, "9.9.9-test");
  assert.equal(exported.entries.length, 2);
  assert.deepEqual(exported.redactions, { secret: 1, homePath: 0, email: 1, url: 0, ipAddress: 0, contentField: 1, truncated: 0 });
  assert.equal((await stat(target)).mode & 0o777, 0o600);

  await writeFile(target, "keep me");
  result = await run(env, directory, "export", "--output", target);
  assert.equal(result.code, 1);
  assert.match(result.err, /already exists\. Pass --force/u);
  assert.equal(await readFile(target, "utf8"), "keep me");
  result = await run(env, directory, "export", "--output", target, "--force");
  assert.equal(result.code, 0);
  result = await run(env, directory, "export", "--output", join(directory, "missing-folder", "x.json"));
  assert.equal(result.code, 1);
  result = await run(env, directory, "export", "--output", directory);
  assert.equal(result.code, 1, "a folder is refused");

  result = await run(env, directory, "show", "--limit", "1");
  assert.match(result.out, /tool\.completed/u);
  assert.equal(result.out.includes("401"), false, "show prints the newest entries only");
});

test("disable keeps the recorded entries; clear needs a confirmation and keeps the preference", async (t) => {
  const { directory, env } = await home(t);
  const paths = diagnosticPaths(resolveDiagnosticsDirectory(env));
  await run(env, directory, "enable");
  await appendDiagnosticLines(paths, [JSON.stringify(diagnosticEntryFromLog({ level: "info", message: "kept" }, 1, () => new Date()))], 2 * 1024 * 1024);
  let result = await run(env, directory, "disable");
  assert.match(result.out, /1 recorded entries are kept/u);
  result = await run(env, directory, "clear");
  assert.equal(result.code, 1);
  assert.match(result.err, /Pass --yes/u);
  result = await run(env, directory, "show", "--json");
  assert.equal(JSON.parse(result.out).length, 1);
  result = await run(env, directory, "clear", "--yes");
  assert.equal(result.code, 0);
  assert.match(result.out, /Deleted 1 recorded diagnostic entries\. Recording is unchanged\./u);
  result = await run(env, directory, "status", "--json");
  const status = JSON.parse(result.out);
  assert.equal(status.entries, 0);
  assert.equal(status.preference, "saved");
  assert.equal(status.enabled, false);
  result = await run(env, directory, "frobnicate");
  assert.equal(result.code, 1);
});
