// Start the shipped engine through Main's supervisor in a disposable home. No model, account or download.
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import { startOrvletEngineProcess } from "../../packages/desktop/src/main/orvletEngineProcess.ts";
import { buildOrvletEngineOptions } from "../../packages/shared/src/orvlet-engine-options.ts";
import {
  orvletEngineModelSchema,
  orvletEnginePowerSchema,
  orvletEngineStatusSchema,
} from "../../packages/shared/src/orvlet-engine.ts";

const { ORVLET_TEST_OUT_DIR: out, ORVLET_ENGINE_TEST_BINARY: executablePath, ORVLET_SOURCE_COMMIT: sourceCommit } = process.env;
assert.ok(out && executablePath && process.env.HOME === join(out, "home"));
assert.match(sourceCommit ?? "", /^[a-f0-9]{40}$/u);
const hash = createHash("sha256");
for await (const bytes of createReadStream(executablePath)) hash.update(bytes);
const binarySha256 = hash.digest("hex");
assert.equal(binarySha256, process.env.ORVLET_ENGINE_TEST_SHA256);
const home = process.env.HOME;
const data = join(home, ".orvlet");
await mkdir(data);
const logWarnings = [];
const started = performance.now();
const engine = await startOrvletEngineProcess({
  executablePath,
  token: randomBytes(32).toString("hex"),
  engineOptions: buildOrvletEngineOptions({ orvletEnginePowerMode: "quiet" }, data, home),
  logger: { info() {}, warn(line) { logWarnings.push(line); } },
});
const elapsed = Math.round(performance.now() - started);
let observation;
try {
  const status = orvletEngineStatusSchema.parse(await engine.request("status"));
  assert.equal(status.state, "idle");
  const power = orvletEnginePowerSchema.parse(await engine.request("power"));
  assert.equal(power.mode, "quiet");
  const models = orvletEngineModelSchema.array().parse(await engine.request("listModels", { refresh: false }));
  assert.deepEqual(models, []);
  assert.ok(engine.capabilities.includes("mlx") && engine.capabilities.includes("model-library"));
  assert.equal(logWarnings.filter(msg => /control message|does not match|protocol error/iu.test(msg)).length, 0);
  observation = {
    pid: engine.pid, engineVersion: engine.version, capabilityCount: engine.capabilities.length, readyMs: elapsed,
    idle: status.state === "idle", powerMode: power.mode, models: models.length,
  };
} finally {
  await engine.stop();
}
assert.throws(() => process.kill(engine.pid, 0), { code: "ESRCH" });
const report = { passed: true, sourceCommit, binarySha256, ...observation, childExited: true };
await writeFile(join(out, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
console.log(report);
