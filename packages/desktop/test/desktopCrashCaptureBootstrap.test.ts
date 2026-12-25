// Run with:
//   node --import tsx --experimental-test-module-mocks --test packages/desktop/test/desktopCrashCaptureBootstrap.test.ts
// Local crash capture (specs/standalone-desktop.md, "Local crash capture"), with mocked Electron.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";

const root = await mkdtemp(join(tmpdir(), "orvlet-crash-capture-"));
let configDir = join(root, "v2");

const reporterStarts: unknown[] = [];
const setPaths: [string, string][] = [];
const appListeners = new Map<string, ((...args: unknown[]) => void)[]>();

mock.module("electron", {
  namedExports: {
    app: {
      name: "Orvlet",
      getName: () => "Orvlet",
      setPath: (name: string, value: string) => { setPaths.push([name, value]); },
      on: (event: string, listener: (...args: unknown[]) => void) => {
        appListeners.set(event, [...(appListeners.get(event) ?? []), listener]);
      },
      isReady: () => true,
      relaunch: () => undefined,
      exit: () => undefined,
    },
    crashReporter: { start: (options: unknown) => { reporterStarts.push(options); } },
    dialog: { showMessageBox: async () => ({ response: 0 }), showErrorBox: () => undefined },
  },
});
mock.module("@orvlet/services/node", {
  namedExports: { getAppConfigDir: () => configDir },
});
mock.module("../src/main/logger.js", {
  namedExports: { flushMainLogSync: () => undefined, getLogDir: () => join(root, "logs") },
});

const { startLocalCrashCapture, describeUrlSchemeForLog, CRASH_ARCHIVE_STARTUP_DELAY_MS } = await import(
  "../src/main/desktopCrashCapture.js"
);
const { archiveCrashDumps } = await import("../src/main/crashDumpArchive.js");

function recordingLogger() {
  const lines: { level: string; args: unknown[] }[] = [];
  return {
    lines,
    info: (...args: unknown[]) => { lines.push({ level: "info", args }); },
    warn: (...args: unknown[]) => { lines.push({ level: "warn", args }); },
    error: (...args: unknown[]) => { lines.push({ level: "error", args }); },
  };
}

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

const monitorLogger = recordingLogger();

test("a crash directory that cannot be created is logged and never stops startup", async () => {
  const blocker = join(root, "not-a-dir");
  // A file where the config directory should be makes mkdir fail.
  await writeFile(blocker, "file");
  configDir = join(blocker, "v2");
  const logger = recordingLogger();
  assert.equal(startLocalCrashCapture(logger), null);
  assert.ok(logger.lines.some((line) => line.level === "warn" && String(line.args[0]).includes("unavailable")));
  assert.equal(reporterStarts.length, 0);
  configDir = join(root, "v2");
});

test("startup starts the reporter local-only, once, and registers the monitor once", () => {
  const paths = startLocalCrashCapture(monitorLogger);
  assert.ok(paths);
  assert.equal(paths.stagingDir, join(configDir, "crash", "live"));
  assert.ok(existsSync(paths.stagingDir));
  assert.deepEqual(setPaths.at(-1), ["crashDumps", paths.stagingDir]);
  assert.equal(reporterStarts.length, 1);
  const options = reporterStarts[0] as Record<string, unknown>;
  assert.equal(options.uploadToServer, false);
  assert.equal(options.submitURL, undefined, "no submit URL");
  assert.ok(!existsSync(paths.archiveDir), "the archive step does not run synchronously at startup");
  assert.ok(CRASH_ARCHIVE_STARTUP_DELAY_MS > 0);

  startLocalCrashCapture(recordingLogger());
  assert.equal(reporterStarts.length, 1, "the reporter starts only once");
  for (const event of ["render-process-gone", "child-process-gone", "browser-window-created"]) {
    assert.equal(appListeners.get(event)?.length, 1, `${event} registered once`);
  }
});

test("process-gone and unresponsive log lines carry the URL scheme, never the address", () => {
  const address = "https://example.test/private/path?token=abc123";
  monitorLogger.lines.length = 0;
  appListeners.get("render-process-gone")![0]!(
    {},
    { id: 7, getType: () => "window", getURL: () => address },
    { reason: "crashed", exitCode: 11 },
  );
  const unresponsiveListeners: (() => void)[] = [];
  appListeners.get("browser-window-created")![0]!({}, {
    id: 3,
    webContents: {
      id: 8,
      getURL: () => address,
      on: (event: string, listener: () => void) => {
        if (event === "unresponsive") unresponsiveListeners.push(listener);
      },
    },
  });
  assert.equal(unresponsiveListeners.length, 1);
  unresponsiveListeners[0]!();
  assert.equal(monitorLogger.lines.length, 2);
  const logged = JSON.stringify(monitorLogger.lines);
  assert.ok(!logged.includes("example.test"), "no page address in the log");
  assert.ok(!logged.includes("abc123"));
  assert.ok(logged.includes('"urlScheme":"https:"'));
  assert.equal(monitorLogger.lines[0]!.level, "warn");
  assert.equal(describeUrlSchemeForLog(""), "none");
  assert.equal(describeUrlSchemeForLog("not a url"), "unparsed");
  assert.equal(describeUrlSchemeForLog("file:///Users/someone/project/index.html"), "file:");
});

test("archiving copies stable dumps asynchronously, keeps their time and prunes to the limit", async () => {
  const paths = {
    rootDir: join(root, "archive-case"),
    stagingDir: join(root, "archive-case", "live"),
    archiveDir: join(root, "archive-case", "archive"),
  };
  const completed = join(paths.stagingDir, "completed");
  await mkdir(completed, { recursive: true });
  const old = new Date(Date.now() - 60_000);
  for (let i = 0; i < 4; i += 1) {
    const dump = join(completed, `dump-${i}.dmp`);
    await writeFile(dump, `dump ${i}`);
    const at = new Date(old.getTime() + i * 1_000);
    await utimes(dump, at, at);
  }
  await writeFile(join(completed, "fresh.dmp"), "still being written");

  const result = await archiveCrashDumps(paths, { retention: { maxFiles: 2, maxTotalBytes: 1024 } });
  assert.equal(result.archivedFiles.length, 4);
  assert.ok(result.skippedFiles.some((file) => file.endsWith("fresh.dmp")), "a fresh dump waits");
  const archived = (await readdir(paths.archiveDir)).filter((name) => name.endsWith(".dmp")).sort();
  assert.deepEqual(archived, ["dump-2.dmp", "dump-3.dmp"], "the newest dumps are kept");
  const kept = await stat(join(paths.archiveDir, "dump-3.dmp"));
  assert.equal(Math.round(kept.mtimeMs / 1000), Math.round((old.getTime() + 3_000) / 1000));
  const metadata = JSON.parse(await readFile(join(paths.archiveDir, "dump-3.dmp.json"), "utf-8"));
  assert.equal(metadata.originalPath, join(completed, "dump-3.dmp"));
  assert.ok(!existsSync(join(paths.archiveDir, "dump-0.dmp.json")), "pruned metadata goes with its dump");
});

test("the crash capture modules contain no upload or network code", () => {
  for (const file of ["desktopCrashCapture.ts", "crashDumpArchive.ts", "appCrashCaptureBootstrap.ts", "desktopMainProcessErrors.ts"]) {
    const source = readFileSync(new URL(`../src/main/${file}`, import.meta.url), "utf-8");
    assert.doesNotMatch(source, /submitURL|uploadToServer:\s*true|from "electron"[^;]*\bnet\b|node:https?|fetch\(/, file);
  }
});
