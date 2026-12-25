// Proves the shipped `orvlet update` command reaches the self-update handler through the
// production light-command dispatcher without starting the agent runtime or contacting a feed.
import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { runLightCommand } from "../src/light-commands.ts";

function capture() {
  let value = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      value += String(chunk);
      callback();
    },
  });
  return { stream, text: () => value };
}

test("the production light-command dispatcher reaches `orvlet update`", async () => {
  const stdout = capture();
  const stderr = capture();
  const exitCode = await runLightCommand({
    argv: ["update", "--check"],
    stdin: Readable.from([]),
    stdout: stdout.stream,
    stderr: stderr.stream,
    env: {},
    cwd: () => process.cwd(),
    version: "1.0.0",
  });

  assert.equal(exitCode, 1);
  assert.match(stdout.text(), /runs from a source checkout/u);
  assert.equal(stderr.text(), "");
});
