// Built CLI with an isolated, explicitly configured loopback provider for model/init/compact routing.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createIsolatedHome,
  runCli,
  startFakeModel,
} from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";
const model = await startFakeModel([
  { text: "Initialization fixture completed." },
  {
    text: "<analysis>Fixture task was initialized.</analysis><summary>The isolated fixture task was initialized; no files were written.</summary>",
  },
]);
const fixture = await createIsolatedHome(model.port);
const receipt = {
  directory: fixture.home,
  scope:
    "Built CLI actual bootstrap/runtime with loopback fixture provider; command routing, not model instruction quality",
  checks: [],
};
try {
  const selected = await runCli(["exec", "/model fixture/fixture-model"], {
    cwd: fixture.workspace,
    env: fixture.env,
  });
  receipt.checks.push({ command: "/model fixture/fixture-model", ...selected });
  assert.equal(selected.code, 0, selected.stdout + selected.stderr);
  assert.match(selected.stdout, /Model switched to/);
  assert.equal(model.turnRequests.length, 0);
  const initialized = await runCli(["-p", "/init", "--output-format", "json"], {
    cwd: fixture.workspace,
    env: fixture.env,
  });
  receipt.checks.push({ command: "/init", ...initialized });
  assert.equal(initialized.code, 0, initialized.stdout + initialized.stderr);
  const result = JSON.parse(initialized.stdout);
  assert.equal(model.turnRequests.length, 1);
  assert.match(JSON.stringify(model.turnRequests[0].messages), /built-in \/init command/);
  assert.match(result.response, /Initialization fixture completed/);
  const compact = await runCli(
    ["--resume", result.sessionId, "-p", "/compact", "--output-format", "json"],
    { cwd: fixture.workspace, env: fixture.env },
  );
  receipt.checks.push({ command: "/compact on initialized task", ...compact });
  assert.equal(compact.code, 0, compact.stdout + compact.stderr);
  assert.equal(JSON.parse(compact.stdout).sessionId, result.sessionId);
  assert.equal(JSON.parse(compact.stdout).response, "Compacted");
  assert.equal(model.turnRequests.length, 2);
  assert.match(
    JSON.stringify(model.turnRequests[1].messages),
    /create a detailed summary of the conversation/,
  );
  receipt.checks.at(-1).verifiedIntent =
    "runtime compaction prompt and Compacted result; explicit summary model request is expected";
} finally {
  await model.close();
  await writeFile(
    join(fixture.home, "receipt.json"),
    JSON.stringify({ ...receipt, modelTurns: model.turnRequests.length }, null, 2),
  );
  console.log(
    JSON.stringify({ receipt: join(fixture.home, "receipt.json"), checks: receipt.checks.length }),
  );
}
