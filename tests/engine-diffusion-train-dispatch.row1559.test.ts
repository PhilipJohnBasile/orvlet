// Row 1559 (specs/diffusion-adapter-training-row-1559.md): `orvlet-engine diffusion-train` and
// `diffusion-eval` are one-shot commands with no control channel. A dropped dispatch made the staged
// engine wait for a supervisor hello instead, so every Train > Image adapter job failed with
// "no hello from the supervisor within 10 s". Run after `pnpm --filter @orvlet/desktop prepare:orvlet-engine`:
//   pnpm exec tsx --test tests/engine-diffusion-train-dispatch.row1559.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const engine = join(import.meta.dirname, "..", "packages/desktop/resources/orvlet-engine/orvlet-engine");
const skip = existsSync(engine) ? false : "the staged orvlet-engine is not built";

for (const command of ["diffusion-train", "diffusion-eval"]) {
  test(`${command} runs as its own command without a supervisor hello`, { skip }, () => {
    // No arguments: the command itself refuses them by name; stdin is closed, as with no supervisor.
    const result = spawnSync(engine, [command], { input: "", encoding: "utf8", timeout: 30_000 });
    const output = `${result.stdout}\n${result.stderr}`;
    assert.doesNotMatch(output, /hello/u, output);
    assert.match(output, new RegExp(`${command}: --[a-z-]+ must be|Usage: orvlet-engine ${command}`, "u"), output);
    assert.notEqual(result.status, 0);
  });
}
