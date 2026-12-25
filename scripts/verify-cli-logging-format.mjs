// Actual provider-free CLI in disposable profiles; structured stderr is scoped to app-owned logs.
import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createIsolatedHome,
  runCli,
} from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";

const fixture = await createIsolatedHome();
const configPath = join(fixture.home, ".orvlet", "cli", "config.json");
const logDir = join(fixture.home, "logs");
const env = { ...fixture.env, ORVLET_LOG_DIR: logDir, ORVLET_LOG_CONSOLE: "1" };
const receipt = {
  directory: fixture.home,
  scope:
    "Built provider-free CLI; actual app-owned console format and durable JSONL. Earlier independent logger output is not claimed to share the selected format. No desktop or packaged-release claim.",
  checks: [],
};
const startupEvent = "bootstrap.app.startup.started";
const jsonLines = (text) =>
  text.split("\n").flatMap((line) => {
    try {
      const value = JSON.parse(line);
      return value && typeof value === "object" ? [value] : [];
    } catch {
      return [];
    }
  });
const persist = () =>
  writeFile(join(fixture.home, "receipt.json"), JSON.stringify(receipt, null, 2));
async function logs(directory) {
  const names = await readdir(directory);
  assert.ok(names.every((name) => name.endsWith(".jsonl")));
  const contents = await Promise.all(names.map((name) => readFile(join(directory, name), "utf8")));
  return contents.flatMap((content) => content.split("\n").filter(Boolean).map(JSON.parse));
}
let runNumber = 0;
async function run(extra = [], runEnv = env, directory = fixture.workspace) {
  const result = await runCli(["exec", "/new", "--output-format", "json", ...extra], {
    env: runEnv,
    cwd: directory,
    timeoutMs: 20_000,
  });
  await writeFile(join(fixture.home, `run-${++runNumber}.json`), JSON.stringify(result, null, 2));
  assert.equal(result.code, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.ok(output.sessionId);
  assert.match(output.response, /Started new session/);
  return { ...result, sessionId: output.sessionId };
}
try {
  await writeFile(
    configPath,
    JSON.stringify({
      logging: { level: "info", format: "json" },
      plugins: { enabled: false },
      features: { mcp: false },
    }),
  );
  const original = await readFile(configPath);
  const json = await run();
  const appRecords = jsonLines(json.stderr).filter((entry) => entry.sessionId === json.sessionId);
  const startup = appRecords.find((entry) => entry.event === startupEvent);
  assert.ok(startup, "saved JSON must render a real app startup record on stderr");
  assert.ok(
    (await logs(logDir)).some((entry) => JSON.stringify(entry) === JSON.stringify(startup)),
    "JSON console must reuse the exact durable record",
  );
  assert.ok(!json.stderr.includes(`event=${startupEvent}`));
  receipt.checks.push({
    check:
      "Saved JSON emits actual app records on stderr, matching durable JSONL; result stdout is one JSON document",
    sessionId: json.sessionId,
    appRecords: appRecords.length,
  });
  await persist();

  const text = await run(["--config", 'logging.format="text"']);
  assert.ok(text.stderr.includes(`event=${startupEvent} Orvlet app startup started`));
  assert.equal(
    jsonLines(text.stderr).filter((entry) => entry.sessionId === text.sessionId).length,
    0,
  );
  const restored = await run();
  assert.ok(
    jsonLines(restored.stderr).some(
      (entry) => entry.sessionId === restored.sessionId && entry.event === startupEvent,
    ),
  );
  assert.deepEqual(await readFile(configPath), original);
  receipt.checks.push({
    check:
      "Explicit text changes the app console; a fresh invocation restores saved JSON without file changes",
    textSessionId: text.sessionId,
    restoredSessionId: restored.sessionId,
  });
  await persist();

  const silent = await run(["--config", 'logging.format="json"'], {
    ...env,
    ORVLET_LOG_CONSOLE: "0",
  });
  assert.equal(
    jsonLines(silent.stderr).filter((entry) => entry.sessionId === silent.sessionId).length,
    0,
  );
  assert.ok(!silent.stderr.includes(startupEvent));
  assert.ok(!silent.stderr.includes("Orvlet app startup started"));
  assert.ok(
    (await logs(logDir)).some(
      (entry) => entry.sessionId === silent.sessionId && entry.event === startupEvent,
    ),
  );
  receipt.checks.push({
    check:
      "Selecting JSON never enables console; actual records remain in JSONL files and stdout remains result-only",
    sessionId: silent.sessionId,
  });
  await persist();

  const defaultHome = await createIsolatedHome();
  try {
    const defaultEnv = {
      ...defaultHome.env,
      ORVLET_LOG_DIR: join(defaultHome.home, "logs"),
      ORVLET_LOG_CONSOLE: "1",
    };
    const defaultText = await run([], defaultEnv, defaultHome.workspace);
    assert.ok(defaultText.stderr.includes(`event=${startupEvent} Orvlet app startup started`));
    const explicitJson = await run(
      ["--config", 'logging.format="json"'],
      defaultEnv,
      defaultHome.workspace,
    );
    assert.ok(
      jsonLines(explicitJson.stderr).some(
        (entry) => entry.sessionId === explicitJson.sessionId && entry.event === startupEvent,
      ),
    );
    const defaultAgain = await run([], defaultEnv, defaultHome.workspace);
    assert.ok(defaultAgain.stderr.includes(`event=${startupEvent} Orvlet app startup started`));
    assert.ok(
      (await logs(defaultEnv.ORVLET_LOG_DIR)).some(
        (entry) => entry.sessionId === defaultAgain.sessionId,
      ),
    );
    receipt.checks.push(
      "No-config default stays text; explicit JSON changes it only for that invocation; next invocation restores text",
    );
  } finally {
    await defaultHome.cleanup();
  }
  await persist();

  const invalid = await runCli(["exec", "/new", "--config", 'logging.format="PRIVATE_INVALID"'], {
    env,
    cwd: fixture.workspace,
    timeoutMs: 20_000,
  });
  assert.equal(invalid.code, 1);
  assert.doesNotMatch(invalid.stderr, /PRIVATE_INVALID/);
  assert.ok(!invalid.stderr.includes(startupEvent));
  const help = await runCli(["--help"], {
    env: fixture.env,
    cwd: fixture.workspace,
    timeoutMs: 20_000,
  });
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /logging\.format: text\/json for an already enabled app console sink/);
  assert.match(help.stdout, /files stay JSONL/);
  assert.deepEqual(await readFile(configPath), original);
  receipt.checks.push(
    "Invalid format refuses before app startup without exposing the value; real CLI help states console-only scope and unchanged JSONL; all children exited",
  );
  receipt.status = "passed";
} catch (error) {
  receipt.status = "failed";
  receipt.error = String(error.stack ?? error);
  process.exitCode = 1;
} finally {
  await persist();
  console.log(JSON.stringify(receipt, null, 2));
}
