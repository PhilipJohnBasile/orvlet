// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/doctor-analyse.row1632.test.ts
// `orvlet doctor --analyse` (specs/doctor-repairs.md, CLI): the built CLI in an isolated home with a
// scripted model on 127.0.0.1. A broken default model gets catalog proposals from the model's reply,
// a command in the reply is refused, nothing on disk changes, and a healthy setup asks no model.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { createIsolatedHome, runCli, startFakeModel } from "./headless-harness.ts";

const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const cleanup of cleanups) await cleanup();
});

const sha = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");

test("a broken default model: the model's catalog proposal is offered, a command is refused, nothing changes", async () => {
  const reply = JSON.stringify({
    proposals: [
      { repair: "choose-default-model", target: "fixture/fixture-model", reason: "The default model is gone; fixture-model is available." },
      { repair: "rm -rf ~/.orvlet", reason: "Start over." },
      { repair: "enable-default-model", target: "fixture/gone-model", reason: "Turn it on." },
    ],
  });
  const model = await startFakeModel([{ text: reply }], { respondToAll: true });
  const home = await createIsolatedHome(model.port);
  cleanups.push(async () => {
    await model.close();
    await home.cleanup();
  });
  const configPath = join(home.home, ".orvlet", "v2", "provider_config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.config.defaultModelSelection = { providerId: "fixture", modelId: "gone-model" };
  await writeFile(configPath, JSON.stringify(config));
  const before = await sha(configPath);

  const run = await runCli(["doctor", "--analyse", "--model", "fixture/fixture-model", "--cwd", home.workspace], {
    env: home.env,
    cwd: home.workspace,
    timeoutMs: 120_000,
  });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Default model/u, "the doctor report is printed first");
  assert.match(run.stdout, /Analysis by fixture\/fixture-model \(\d+ repairs? could apply\):/u);
  assert.match(run.stdout, /1\. Choose another default model \[choose-default-model fixture\/fixture-model\]/u);
  assert.match(run.stdout, /Model's reason: The default model is gone; fixture-model is available\./u);
  assert.match(run.stdout, /Refused: rm -rf ~\/\.orvlet: Not in the repair catalog/u);
  assert.match(run.stdout, /Refused: enable-default-model \(fixture\/gone-model\): This repair does not apply/u);
  assert.match(run.stdout, /Nothing was changed\./u);
  assert.equal(await sha(configPath), before, "analysis changed no setting");
  const prompts = model.requests.map((body) => JSON.stringify(body)).filter((body) => body.includes("Repairs that can be applied"));
  assert.equal(prompts.length, 1, "exactly one analysis request reached the model");
  assert.match(prompts[0]!, /clear-default-model/u);

  const json = await runCli(["doctor", "--analyse", "--json", "--cwd", home.workspace], {
    env: home.env,
    cwd: home.workspace,
    timeoutMs: 120_000,
  });
  assert.equal(json.code, 0, json.stderr);
  const parsed = JSON.parse(json.stdout) as { analysis: { proposals: unknown[]; refused: unknown[]; eligible: number } };
  assert.ok(parsed.analysis.eligible >= 2);
});

test("a healthy setup: no repair is eligible and no model is asked", async () => {
  const model = await startFakeModel([{ text: "{}" }], { respondToAll: true });
  const home = await createIsolatedHome(model.port);
  cleanups.push(async () => {
    await model.close();
    await home.cleanup();
  });
  const run = await runCli(["doctor", "--analyse", "--cwd", home.workspace], {
    env: home.env,
    cwd: home.workspace,
    timeoutMs: 120_000,
  });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /no repair in the catalog applies to this setup, so no model was asked/u);
  assert.equal(
    model.requests.filter((body) => JSON.stringify(body).includes("Repairs that can be applied")).length,
    0,
  );
});
