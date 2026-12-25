// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/fast-path.test.ts
// The bundle-banner fast path (specs/cli-startup-performance.md) answers exactly what the full
// command router answers, and declines every other invocation.
import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { runCliFastPath } from "../src/fast-path.ts";
import { runLightCommand } from "../src/light-commands.ts";
import { run } from "../src/run.ts";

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

function fast(argv: string[]) {
  const stdout = capture();
  const stderr = capture();
  const exitCode = runCliFastPath(argv, stdout.stream, stderr.stream);
  return { exitCode, stdout: stdout.text(), stderr: stderr.text() };
}

test("--version, -v, --help and -h match the full command router", async () => {
  for (const argv of [["--version"], ["-v"], ["--help"], ["-h"]]) {
    const stdout = capture();
    const stderr = capture();
    const exitCode = await run(
      { argv, stdin: Readable.from([]), stdout: stdout.stream as never, stderr: stderr.stream as never },
      { env: { ...process.env } },
    );
    assert.deepEqual(fast(argv), { exitCode, stdout: stdout.text(), stderr: stderr.text() }, argv.join(" "));
    assert.equal(exitCode, 0);
  }
});

test("completion answers match the light command for valid and invalid shells", async () => {
  for (const argv of [["completion", "zsh"], ["completion", "bash"], ["completion", "fish"], ["completion"], ["completion", "--help"], ["completion", "tcsh"], ["completion", "zsh", "extra"]]) {
    const stdout = capture();
    const stderr = capture();
    const exitCode = await runLightCommand({
      argv,
      stdin: Readable.from([]),
      stdout: stdout.stream,
      stderr: stderr.stream,
      env: {},
      cwd: () => process.cwd(),
      version: "test",
    });
    assert.deepEqual(fast(argv), { exitCode, stdout: stdout.text(), stderr: stderr.text() }, argv.join(" "));
  }
});

test("every other invocation runs the full CLI", () => {
  for (const argv of [[], ["--version", "--json"], ["--help", "exec"], ["exec", "--help"], ["doctor"], ["app-server"], ["--licenses"], ["-p", "hi"], ["help"]]) {
    assert.deepEqual(fast(argv), { exitCode: undefined, stdout: "", stderr: "" }, argv.join(" "));
  }
});
