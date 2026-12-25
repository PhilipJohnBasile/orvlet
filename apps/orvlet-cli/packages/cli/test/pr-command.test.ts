import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { isLightCommandInvocation } from "../src/mcp-serve/invocation.js";
import { runPrCommand } from "../src/pr-command.js";
import { runLightCommand } from "../src/light-commands.js";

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

test("pr command: recognized as light command", () => {
  assert.equal(isLightCommandInvocation(["pr", "12"]), true);
  assert.equal(isLightCommandInvocation(["pr", "checkout", "12"]), true);
});

test("pr command: prints help on --help", async () => {
  const stdout = capture();
  const stderr = capture();
  const exitCode = await runPrCommand({
    argv: ["--help"],
    stdout: stdout.stream,
    stderr: stderr.stream,
    env: process.env,
    cwd: () => process.cwd(),
  });

  assert.equal(exitCode, 0);
  assert.match(stdout.text(), /Usage: orvlet pr/);
});

test("pr command: reports error when PR argument is missing", async () => {
  const stdout = capture();
  const stderr = capture();
  const exitCode = await runPrCommand({
    argv: ["checkout"],
    stdout: stdout.stream,
    stderr: stderr.stream,
    env: process.env,
    cwd: () => process.cwd(),
  });

  assert.equal(exitCode, 1);
  assert.match(stderr.text(), /Missing pull request number or URL/);
});

test("runLightCommand handles pr invocation", async () => {
  const stdout = capture();
  const stderr = capture();
  const exitCode = await runLightCommand({
    argv: ["pr", "--help"],
    stdin: new Readable({ read() {} }),
    stdout: stdout.stream,
    stderr: stderr.stream,
    env: process.env,
    cwd: () => process.cwd(),
    version: "1.0.0",
  });

  assert.equal(exitCode, 0);
  assert.match(stdout.text(), /Usage: orvlet pr/);
});
