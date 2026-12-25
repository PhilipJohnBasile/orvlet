import assert from "node:assert/strict";
import test from "node:test";
import { PassThrough } from "node:stream";
import { runLightCommand } from "../src/light-commands.js";
import { isLightCommandInvocation } from "../src/mcp-serve/invocation.js";

function output() {
  const stream = new PassThrough();
  let value = "";
  stream.on("data", (chunk) => { value += chunk.toString(); });
  return { stream, value: () => value };
}

test("row 3289: top-level task-folder dispatch reaches its help entrypoint", async () => {
  const stdout = output();
  const stderr = output();
  const code = await runLightCommand({
    argv: ["task-folder", "--help"], stdin: new PassThrough(), stdout: stdout.stream, stderr: stderr.stream,
    env: {}, cwd: () => process.cwd(), version: "test",
  });
  assert.equal(code, 0);
  assert.match(stdout.value(), /Task folder actions: list \| create \| attach \| restore \| rewind/u);
  assert.equal(stderr.value(), "");
});

test("row 3289: the CLI entry routes `orvlet task-folder` to the light commands, not the agent runtime", () => {
  assert.equal(isLightCommandInvocation(["task-folder", "list", "{}"]), true);
});
