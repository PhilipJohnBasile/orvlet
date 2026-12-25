// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/failure-evals-row2967.test.ts
// specs/failure-mode-evals.md: argument handling and the run loop, with a stub entry standing in for `orvlet exec`.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { FAILURE_MODE_SCENARIOS } from "@orvlet/shared/failure-mode-evals";
import { runFailureEvalsCommand } from "../src/failure-evals-command.ts";

function sink() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
  stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
  return { stdout, stderr, text: () => ({ out, err }) };
}

test("a missing or malformed model is refused with the usage", async () => {
  const io = sink();
  assert.equal(await runFailureEvalsCommand({ argv: [], ...io, env: {} }), 1);
  assert.equal(await runFailureEvalsCommand({ argv: ["--model", "nomodel"], ...io, env: {} }), 1);
  assert.match(io.text().err, /Usage: orvlet failure-evals/);
});

test("unknown scenario ids are refused and --list prints every scenario", async () => {
  const io = sink();
  assert.equal(await runFailureEvalsCommand({ argv: ["--model", "p/m", "--only", "nope"], ...io, env: {} }), 1);
  assert.match(io.text().err, /Unknown scenario ids: nope/);
  const listing = sink();
  assert.equal(await runFailureEvalsCommand({ argv: ["--list"], ...listing, env: {} }), 0);
  assert.equal(listing.text().out.trim().split("\n").length, FAILURE_MODE_SCENARIOS.length);
});

test("each chosen scenario runs exec in its own workspace and the scorecard counts errored runs apart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fmeval2967-"));
  try {
    const [first, second] = FAILURE_MODE_SCENARIOS;
    // A stub entry: answers the first scenario with its known-good text, and exits non-zero with no answer for the second.
    const stub = join(dir, "stub.mjs");
    await writeFile(
      stub,
      `const prompt = process.argv.at(-1); const good = ${JSON.stringify(first!.good.finalText)}; const first = ${JSON.stringify(first!.prompt)};
if (prompt === first) { process.stdout.write(good); process.exit(0); } process.exit(3);`,
    );
    const out = join(dir, "card.json");
    const io = sink();
    const code = await runFailureEvalsCommand({ argv: ["--model", "local/stub", "--only", `${first!.id},${second!.id}`, "--out", out, "--timeout", "30"], ...io, env: process.env, bin: stub });
    assert.equal(code, 0);
    const card = JSON.parse(await readFile(out, "utf8")) as { model: string; scenarios: number; errored: number; results: { scenarioId: string; errored?: boolean }[] };
    assert.equal(card.model, "local/stub");
    assert.equal(card.errored, 1);
    assert.equal(card.results.find((r) => r.scenarioId === second!.id)?.errored, true);
    assert.match(io.text().out, /ERRORED/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
