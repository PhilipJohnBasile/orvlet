// Actual built CLI and retained JSONL records; all config/storage paths are disposable.
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createIsolatedHome,
  runCli,
} from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";

const fixture = await createIsolatedHome();
const configPath = join(fixture.home, ".orvlet", "cli", "config.json");
const logDir = join(fixture.home, "qualified-logs");
const env = { ...fixture.env, ORVLET_LOG_DIR: logDir };
const receipt = {
  directory: fixture.home,
  scope:
    "Built provider-free CLI; actual app-owned JSONL log records. No injected Host-factory, desktop, console-format, or packaged-release claim.",
  checks: [],
};
await writeFile(
  configPath,
  JSON.stringify({
    logging: { level: "debug" },
    plugins: { enabled: false },
    features: { mcp: false },
  }),
);
const original = await readFile(configPath);
const persist = () =>
  writeFile(join(fixture.home, "receipt.json"), JSON.stringify(receipt, null, 2));
async function readLogs(directory) {
  const files = await readdir(directory).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const contents = await Promise.all(files.map((name) => readFile(join(directory, name), "utf8")));
  return contents.flatMap((content) => content.split("\n").filter(Boolean).map(JSON.parse));
}
async function run(extra = []) {
  const result = await runCli(["exec", "/new", "--output-format", "json", ...extra], {
    env,
    cwd: fixture.workspace,
    timeoutMs: 20_000,
  });
  assert.equal(result.code, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.ok(output.sessionId);
  assert.match(output.response, /Started new session/);
  assert.doesNotMatch(result.stderr, /Runtime config resolved|Orvlet app startup started/);
  return {
    sessionId: output.sessionId,
    records: (await readLogs(logDir)).filter((entry) => entry.sessionId === output.sessionId),
  };
}
try {
  const debug = await run(["--config", 'logging.level="debug"']);
  assert.ok(
    debug.records.some(
      (entry) => entry.message === "Runtime config resolved" && entry.level === "debug",
    ),
  );
  assert.ok(
    debug.records.some(
      (entry) => entry.event === "bootstrap.app.startup.started" && entry.level === "info",
    ),
  );
  receipt.checks.push({
    check:
      "Explicit debug retains real app DEBUG and INFO records; stdout remains a single JSON result",
    sessionId: debug.sessionId,
    records: debug.records.length,
  });
  await persist();

  const error = await run(["--config", 'logging.level="error"']);
  assert.equal(
    error.records.some((entry) => ["debug", "info", "warn"].includes(entry.level)),
    false,
  );
  const restored = await run();
  assert.ok(
    restored.records.some(
      (entry) => entry.message === "Runtime config resolved" && entry.level === "debug",
    ),
  );
  const info = await run(["--config", 'logging.level="info"']);
  assert.ok(
    info.records.some(
      (entry) => entry.event === "bootstrap.app.startup.started" && entry.level === "info",
    ),
  );
  assert.equal(
    info.records.some((entry) => entry.level === "debug"),
    false,
  );
  receipt.checks.push({
    check:
      "Explicit error filters lower severities; next invocation restores saved debug; explicit info overrides saved debug",
    errorSessionId: error.sessionId,
    infoSessionId: info.sessionId,
    restoredSessionId: restored.sessionId,
  });
  await persist();

  const brokenDatabase = join(fixture.home, "directory-is-not-a-database");
  await mkdir(brokenDatabase);
  const previousSessions = new Set(
    (await readLogs(logDir)).map((entry) => entry.sessionId).filter(Boolean),
  );
  const failure = await runCli(
    [
      "exec",
      "/new",
      "--config",
      'logging.level="error"',
      "--config",
      `storage.sessionDbPath=${JSON.stringify(brokenDatabase)}`,
    ],
    { env, cwd: fixture.workspace, timeoutMs: 20_000 },
  );
  assert.equal(failure.code, 1, failure.stdout);
  const errors = (await readLogs(logDir)).filter(
    (entry) =>
      entry.event === "bootstrap.app.startup.failed" && !previousSessions.has(entry.sessionId),
  );
  assert.equal(errors.length, 1);
  assert.equal(errors[0].level, "error");
  const failedSession = (await readLogs(logDir)).filter(
    (entry) => entry.sessionId === errors[0].sessionId,
  );
  assert.ok(failedSession.every((entry) => entry.level === "error"));
  receipt.checks.push({
    check:
      "An actual isolated SQLite startup failure retains ERROR while its lower-severity app startup records are filtered",
    sessionId: errors[0].sessionId,
  });
  await persist();

  assert.deepEqual(await readFile(configPath), original);
  const noConfig = await createIsolatedHome();
  try {
    const defaultLogDir = join(noConfig.home, "default-logs");
    const result = await runCli(["exec", "/new", "--output-format", "json"], {
      env: { ...noConfig.env, ORVLET_LOG_DIR: defaultLogDir, ORVLET_RUNTIME_ENV: "development" },
      cwd: noConfig.workspace,
      timeoutMs: 20_000,
    });
    assert.equal(result.code, 0, result.stderr);
    const sessionId = JSON.parse(result.stdout).sessionId;
    const records = (await readLogs(defaultLogDir)).filter(
      (entry) => entry.sessionId === sessionId,
    );
    assert.ok(
      records.some(
        (entry) => entry.event === "bootstrap.app.startup.started" && entry.level === "info",
      ),
    );
    assert.equal(
      records.some((entry) => entry.level === "debug"),
      false,
    );
    receipt.checks.push({
      check:
        "No-config invocation uses declared info default even in development; other owners' early logs are not conflated with app records",
      sessionId,
    });
  } finally {
    await noConfig.cleanup();
  }
  const explicitCompact = await runCli(["exec", "/new", "--output-format", "json", "--config", "features.compact=false"], {
    env,
    cwd: fixture.workspace,
    timeoutMs: 20_000,
  });
  assert.equal(explicitCompact.code, 0, explicitCompact.stderr);
  assert.match(JSON.parse(explicitCompact.stdout).response, /Started new session/);
  assert.deepEqual(await readFile(configPath), original);
  receipt.checks.push(
    "User config remains byte-identical; supported features.compact=false is accepted; all CLI children exited",
  );
  receipt.status = "passed";
} catch (error) {
  receipt.status = "failed";
  receipt.error = error instanceof Error ? error.stack : String(error);
  throw error;
} finally {
  await persist();
  console.log(JSON.stringify(receipt, null, 2));
}
