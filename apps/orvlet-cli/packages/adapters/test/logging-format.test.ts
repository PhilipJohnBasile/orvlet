import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { LogLevel } from "@orvlet/contracts";
import { createNodeLoggerFactory } from "../src/logging/index.ts";

async function fileRecords(directory: string) {
  const names = await readdir(directory);
  assert.ok(names.every((name) => /^orvlet-.*\.jsonl$/.test(name)));
  return (await Promise.all(names.map((name) => readFile(join(directory, name), "utf8")))).flatMap(
    (content) =>
      content
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
  );
}
function sink() {
  let output = "";
  return {
    stream: new Writable({
      write(chunk, _encoding, callback) {
        output += chunk.toString();
        callback();
      },
    }),
    text: () => output,
  };
}

test("JSON console reuses redacted file records and child format without changing level filtering", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-log-format-"));
  const output = sink();
  try {
    const factory = createNodeLoggerFactory({
      logDir: directory,
      minLevel: LogLevel.Info,
      console: { stream: output.stream },
      consoleFormat: "json",
    });
    const logger = factory
      .createLogger("format")
      .child({ module: "child", sessionId: "isolated", apiKey: "PRIVATE_KEY" });
    const error = Object.assign(new Error("ordinary error"), {
      context: { token: "PRIVATE_TOKEN", detail: "safe" },
    });
    logger.debug("filtered");
    logger.error("multiline\nmessage", error, {
      event: "fixture.failure",
      nested: { password: "PRIVATE_PASSWORD" },
    });
    factory.withContext({ module: "context" }).info("second");
    const lines = output.text().trim().split("\n");
    assert.equal(lines.length, 2, "newlines inside a message stay escaped");
    const consoleRecords = lines.map((line) => JSON.parse(line));
    assert.deepEqual(consoleRecords, await fileRecords(directory));
    assert.equal(consoleRecords[0].module, "child");
    assert.equal(consoleRecords[0].sessionId, "isolated");
    assert.equal(consoleRecords[0].error.stack, undefined);
    assert.equal(consoleRecords[0].context.apiKey, "[Redacted]");
    assert.equal(consoleRecords[0].context.nested.password, "[Redacted]");
    assert.equal(consoleRecords[0].error.context.token, "[Redacted]");
    assert.doesNotMatch(output.text(), /PRIVATE_|filtered/);
  } finally {
    output.stream.destroy();
    await rm(directory, { recursive: true, force: true });
  }
});

test("omitted and explicit text formats retain readable lines while files stay JSONL", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-log-text-"));
  const output = sink();
  try {
    for (const consoleFormat of [undefined, "text"] as const) {
      createNodeLoggerFactory({
        logDir: directory,
        minLevel: LogLevel.Info,
        console: { stream: output.stream },
        consoleFormat,
      })
        .createLogger("format")
        .child({ module: "child" })
        .info("ordinary message", { event: "fixture.info", secret: "PRIVATE" });
    }
    assert.equal(output.text(), "info [child] event=fixture.info ordinary message\n".repeat(2));
    const records = await fileRecords(directory);
    assert.equal(records.length, 2);
    assert.equal(records[0].context.secret, "[Redacted]");
  } finally {
    output.stream.destroy();
    await rm(directory, { recursive: true, force: true });
  }
});

test("format selection alone never enables console or mutates another factory", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-log-silent-"));
  const output = sink();
  let writes = 0;
  const stderr = t.mock.method(process.stderr, "write", () => {
    writes++;
    return true;
  });
  try {
    createNodeLoggerFactory({ logDir: directory, env: {}, consoleFormat: "json" })
      .createLogger("silent")
      .info("file only");
    assert.equal(writes, 0);
    createNodeLoggerFactory({ logDir: directory, console: { stream: output.stream } })
      .createLogger("default")
      .info("text remains");
    assert.equal(output.text(), "info [default] text remains\n");
    assert.equal((await fileRecords(directory)).length, 2);
  } finally {
    stderr.mock.restore();
    output.stream.destroy();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an injected redactor and stack policy are applied identically to JSON console and file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-log-redactor-"));
  const output = sink();
  try {
    const factory = createNodeLoggerFactory({
      logDir: directory,
      console: { stream: output.stream },
      consoleFormat: "json",
      includeErrorStack: true,
      redactor: { redact: (value) => (value === undefined ? undefined : "CUSTOM_REDACTED") },
    });
    factory
      .createLogger("custom")
      .error("safe", new Error("private error"), { custom: "private context" });
    const record = JSON.parse(output.text());
    assert.equal(record.context, "CUSTOM_REDACTED");
    assert.equal(record.error, "CUSTOM_REDACTED");
    assert.deepEqual(await fileRecords(directory), [record]);
  } finally {
    output.stream.destroy();
    await rm(directory, { recursive: true, force: true });
  }
});
