// Row 3013: the episode evaluator for a failing corridor policy. Run with:
//   pnpm exec tsx --test packages/desktop/test/weight-space-policy.row3013.test.ts
// A synthetic known-ground-truth policy (1 -> 8 -> 8 -> 3 tanh MLP, defect: final bias b3 = [8,0,0] forces "left")
// fails every episode; zeroing b3[0] repairs it. The edit goes through the real apply path (copy, diff, receipt).
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyWeightEdits } from "../src/main/weight-space/weightSpaceEdit.js";
import { loadWeightFile } from "../src/main/weight-space/weightSpaceLoad.js";
import { evaluatePolicy, readPolicyScene } from "../src/main/weight-space/weightSpacePolicy.js";

function f32(values: readonly number[]): Buffer {
  const buffer = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => buffer.writeFloatLE(value, index * 4));
  return buffer;
}

function policyFile(): Buffer {
  const zeros = (n: number) => Array.from({ length: n }, () => 0);
  const identity = zeros(64).map((_value, index) => (index % 9 === 0 ? 1 : 0));
  const w1 = [1, -1, 0.5, -0.5, 1, -1, 0.5, -0.5];
  const w3 = zeros(24);
  w3[0] = 5; // left logit rises when the first hidden unit is high
  w3[16] = -5; // right logit
  const tensors: Array<[string, number[], number[]]> = [
    ["W1", [8, 1], w1], ["b1", [8], zeros(8)], ["W2", [8, 8], identity], ["b2", [8], zeros(8)], ["W3", [3, 8], w3], ["b3", [3], [8, 0, 0]],
  ];
  const header: Record<string, unknown> = {};
  let offset = 0;
  const chunks: Buffer[] = [];
  for (const [name, shape, values] of tensors) {
    const chunk = f32(values);
    header[name] = { dtype: "F32", shape, data_offsets: [offset, offset + chunk.byteLength] };
    offset += chunk.byteLength;
    chunks.push(chunk);
  }
  const text = Buffer.from(JSON.stringify(header));
  const prefix = Buffer.alloc(8);
  prefix.writeBigUInt64LE(BigInt(text.byteLength));
  return Buffer.concat([prefix, text, ...chunks]);
}

const SCENE = {
  kind: "mlp-corridor-1d", layers: [["W1", "b1"], ["W2", "b2"], ["W3", "b3"]], actions: ["left", "stay", "right"],
  episodes: { seed: 3013, count: 256, low: -0.9, high: -0.6 }, maxSteps: 40, target: 0, tolerance: 0.05, step: 0.1, wall: 1,
};

test("the base policy fails every episode, the one-column edit repairs it, and the receipt records both", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-policy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "policy.safetensors"), policyFile());
  await writeFile(join(dir, "scene.json"), JSON.stringify(SCENE));
  const { scene, sha256 } = await readPolicyScene(join(dir, "scene.json"));
  const base = await loadWeightFile(join(dir, "policy.safetensors"));
  const before = evaluatePolicy(base, scene, sha256);
  assert.equal(before.successes, 0, "the defect forces left every time");
  assert.equal(before.firstFailure?.outcome, "timeout");
  assert.deepEqual(evaluatePolicy(base, scene, sha256), before, "deterministic");
  const applied = await applyWeightEdits(join(dir, "policy.safetensors"), base, [{ tensor: "b3", op: "zero", axis: "columns", from: 0, to: 1, factor: 0 }], { workspacePath: dir, mode: "fix", failure: "Always drives left." });
  assert.equal(applied.diff.changedParameters, 1);
  const edited = await loadWeightFile(applied.editedPath);
  const after = evaluatePolicy(edited, scene, sha256);
  assert.equal(after.successes, after.episodes, "the repaired policy reaches the target from every start");
  assert.notEqual(before.successes, after.successes);
});
