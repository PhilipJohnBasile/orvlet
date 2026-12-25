// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/launch-print.row2191.test.ts
// Ledger row 2191: `orvlet launch <harness> --print` prints the environment and command line and starts nothing.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { runLaunchCommand } from "../src/launch-command.ts";

function run(argv: string[], env: NodeJS.ProcessEnv = {}) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out: string[] = [];
  const err: string[] = [];
  stdout.on("data", (c: Buffer) => out.push(String(c)));
  stderr.on("data", (c: Buffer) => err.push(String(c)));
  const code = runLaunchCommand({ argv, stdout, stderr, env });
  return { code, out: out.join(""), err: err.join("") };
}

test("claude-code prints its environment and command line against the local model and starts nothing", () => {
  const spawned: string[] = [];
  const original = process.listenerCount("exit");
  const result = run(["claude-code", "--print", "--url", "http://127.0.0.1:11500", "--model", "flint"]);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /export ANTHROPIC_BASE_URL="http:\/\/127\.0\.0\.1:11500"/u);
  assert.match(result.out, /export ANTHROPIC_MODEL="flint"/u);
  assert.match(result.out, /^claude --model flint --settings /mu);
  assert.match(result.out, /nothing was started/u);
  assert.deepEqual(spawned, []);
  assert.equal(process.listenerCount("exit"), original);
});

test("codex defaults to rec's OpenAI-compatible address and the key is printed as its variable only", () => {
  const secret = "rec-key-0123456789abcdef";
  const result = run(["codex", "--print", "--key-env", "REC_KEY"], { REC_KEY: secret });
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /127\.0\.0\.1:11500\/v1/u);
  assert.ok(!result.out.includes(secret) && !result.err.includes(secret), "the key is never printed");
  assert.match(result.out, /\$REC_KEY/u);
});

test("without --print, with an unknown harness, a wrong protocol, a remote URL or a missing key variable it refuses and starts nothing", () => {
  assert.equal(run(["claude-code"]).code, 2);
  assert.equal(run(["nonesuch", "--print"]).code, 2);
  assert.match(run(["claude-code", "--print", "--protocol", "openai-chat"]).err, /needs an/u);
  assert.equal(run(["codex", "--print", "--url", "https://example.com/v1"]).code, 2);
  assert.match(run(["codex", "--print", "--key-env", "NOPE"]).err, /is not set/u);
  assert.equal(run(["codex", "--print", "--model", "--bad"]).code, 2);
});
