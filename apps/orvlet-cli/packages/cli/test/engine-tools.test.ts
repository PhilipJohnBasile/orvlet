// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/engine-tools.test.ts
// `orvlet engine profile-coreml|bandwidth-reference` (specs/coreml-compute-plan-profiler.md,
// "Command-line entry"): the CLI finds the engine like `orvlet engine up`, runs its one-shot command
// with the options unchanged, and passes output and exit status through. A fake engine script stands
// in for the binary; the real binary's runs are recorded in the row 1184 and 1110 receipts.
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { runEngineCommand } from "../src/engine-logs/command.js";
import { splitEngineOption } from "../src/engine-tools/command.js";

async function fakeEngine(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-engine-tools-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "orvlet-engine");
  await writeFile(path, `#!/bin/sh
for arg in "$@"; do printf 'arg:%s\\n' "$arg"; done
echo "to stderr" >&2
case "$*" in *--fail*) exit 3 ;; esac
case "$*" in *--crash*) kill -SEGV $$ ;; esac
exit 0
`);
  await chmod(path, 0o700);
  return path;
}

async function run(argv: string[], env: NodeJS.ProcessEnv = {}) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
  stderr.on("data", (chunk: Buffer) => { err += chunk.toString(); });
  const code = await runEngineCommand({ argv, stdout, stderr, env, defaultEngineCandidates: ["/nonexistent/orvlet-engine"] });
  return { code, out, err };
}

test("profile-coreml runs the engine's command with the options unchanged", async (t) => {
  const engine = await fakeEngine(t);
  const result = await run(["profile-coreml", "--engine", engine, "--model", "/m/a.mlmodelc", "--input", "/m/in.json", "--runs", "5"]);
  assert.equal(result.code, 0);
  assert.equal(result.out, ["profile-coreml", "--model", "/m/a.mlmodelc", "--input", "/m/in.json", "--runs", "5"].map((arg) => `arg:${arg}\n`).join(""));
  assert.match(result.err, /to stderr/u, "the engine's standard error is passed through");
});

test("the exit status, --engine=PATH and $ORVLET_ENGINE_EXECUTABLE are honoured", async (t) => {
  const engine = await fakeEngine(t);
  const failed = await run(["profile-coreml", `--engine=${engine}`, "--fail"]);
  assert.equal(failed.code, 3, "a failing engine command fails the CLI command");
  const fromEnv = await run(["bandwidth-reference"], { ORVLET_ENGINE_EXECUTABLE: engine });
  assert.equal(fromEnv.code, 0);
  assert.equal(fromEnv.out, "arg:bandwidth-reference\n");
});

test("an engine that dies on a signal is reported, not silent", async (t) => {
  const engine = await fakeEngine(t);
  const crashed = await run(["profile-coreml", "--engine", engine, "--crash"]);
  assert.equal(crashed.code, 1);
  assert.match(crashed.err, /The Orvlet Engine profile-coreml process ended on SIGSEGV without a result; the model or input was not qualified\./u);
});

test("a missing engine and a bad --engine option are reported without running anything", async () => {
  const missing = await run(["bandwidth-reference"]);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /No Orvlet Engine executable found\. Looked at:\n {2}\/nonexistent\/orvlet-engine/u);
  assert.deepEqual(splitEngineOption(["--engine"]), { error: "--engine needs a path." });
  assert.deepEqual(splitEngineOption(["--engine", "/a", "--engine", "/b"]), { error: "--engine is given more than once." });
  assert.deepEqual(splitEngineOption(["--model", "/m", "--engine=/e"]), { engine: "/e", rest: ["--model", "/m"] });
  const twice = await run(["profile-coreml", "--engine", "/a", "--engine", "/b"]);
  assert.equal(twice.code, 2);
});

test("the engine help lists the one-shot tools", async () => {
  const help = await run(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.out, /Engine tools \(no daemon needed\):\n {2}profile-coreml \[--engine PATH\] --model M --input JSON/u);
  assert.match(help.out, /bandwidth-reference \[--engine PATH\]/u);
});
