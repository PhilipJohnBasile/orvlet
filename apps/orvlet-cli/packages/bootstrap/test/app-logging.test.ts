import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { DefaultRuntimeConfig, LogLevel, type LoggerFactory } from "@orvlet/contracts";
import { resolveAppLoggerFactory } from "../src/app/app-logging.ts";

const levels = ["debug", "info", "warn", "error"] as const;
async function records(directory: string): Promise<Array<{ message: string; level: string }>> {
  const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const files = await Promise.all(names.map((name) => readFile(join(directory, name), "utf8")));
  return files.flatMap((file) =>
    file
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  );
}

test("app-owned factory filters actual JSONL records at every merged severity including child loggers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-logging-level-"));
  try {
    for (const [index, level] of levels.entries()) {
      const logDir = join(directory, level);
      const factory = resolveAppLoggerFactory(
        { env: { ORVLET_LOG_DIR: logDir } },
        { level, format: "text" },
      );
      const logger = factory.createLogger("fixture").child({ module: "child" });
      logger.debug("debug");
      logger.info("info");
      logger.warn("warn");
      logger.error("error");
      const stored = await records(logDir);
      assert.deepEqual(
        stored.map((record) => record.message),
        levels.slice(index),
      );
      assert.deepEqual(
        stored.map((record) => record.level),
        levels.slice(index),
      );
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an injected factory retains identity and receives no reads, writes or level mutation", () => {
  let mutations = 0;
  const injected = new Proxy({} as LoggerFactory, {
    get() {
      mutations++;
      throw Error("borrowed factory must be untouched");
    },
  });
  for (const level of levels)
    for (const format of ["text", "json"] as const)
      assert.equal(
        resolveAppLoggerFactory({ loggerFactory: injected }, { level, format }),
        injected,
      );
  assert.equal(mutations, 0);
});

test("declared default info applies in development and later app factories do not inherit an override", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-logging-default-"));
  try {
    const env = { ORVLET_RUNTIME_ENV: "development", ORVLET_LOG_DIR: directory };
    const first = resolveAppLoggerFactory({ env }, { level: "error", format: "text" });
    first.createLogger("first").info("hidden-first");
    const config = createConfig({ skipUserConfig: true, workingDirectory: directory, env: {} });
    assert.equal(config.config.logging.level, DefaultRuntimeConfig.logging.level);
    const next = resolveAppLoggerFactory({ env }, config.config.logging);
    next.createLogger("next").debug("hidden-default-debug");
    next.withContext({ module: "next" }).info("retained-default-info");
    assert.deepEqual(
      (await records(directory)).map((record) => record.message),
      ["retained-default-info"],
    );
    // A caller-owned later change retains the existing LoggerFactory API.
    next.setLevel(LogLevel.Warn);
    next.createLogger("next").info("hidden-after-owner-change");
    assert.equal((await records(directory)).length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("app-owned format maps to the enabled console without changing file records", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-app-log-format-"));
  let output = "";
  const stderr = t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
    output += chunk.toString();
    return true;
  });
  try {
    const env = { ORVLET_LOG_DIR: directory, ORVLET_LOG_CONSOLE: "1" };
    resolveAppLoggerFactory({ env }, { level: "info", format: "json" })
      .createLogger("app")
      .info("json fixture", { secret: "PRIVATE" });
    const record = JSON.parse(output);
    assert.equal(record.context.secret, "[Redacted]");
    assert.deepEqual(await records(directory), [record]);
    output = "";
    resolveAppLoggerFactory({ env }, { level: "info", format: "text" })
      .createLogger("app")
      .info("text fixture");
    assert.equal(output, "info [app] text fixture\n");
    assert.equal(DefaultRuntimeConfig.logging.format, "text");
  } finally {
    stderr.mock.restore();
    await rm(directory, { recursive: true, force: true });
  }
});
