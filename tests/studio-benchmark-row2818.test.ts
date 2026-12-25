// Row 2818 (specs/model-studio-benchmark-row2818.md): comparison maths, the plain-language line, and request bounds.
// The worker scoring runs in native/train-worker/tests/run_benchmark_real_row2818.py.
import assert from "node:assert/strict";
import test from "node:test";
import { benchmarkRequestSchemas, compareBenchmark, describeBenchmark } from "../packages/shared/src/train-and-export/index.ts";

test("delta and noise in points", () => {
  assert.deepEqual(compareBenchmark({ correct: 20, total: 40 }, { correct: 30, total: 40 }), { deltaPoints: 25, noisePoints: 10.5 });
  assert.equal(compareBenchmark({ correct: 0, total: 0 }, { correct: 0, total: 0 }).deltaPoints, 0);
});

test("a difference inside twice the noise reads as within noise", () => {
  const row = (correct: number) => ({ label: "x", correct, total: 40, accuracy: correct / 40, seconds: 1 });
  const base = { id: "3d6f0c5e-2a3b-4c4d-8e9f-0123456789ab", at: 1, benchmark: "mmlu" as const, rowsSHA256: "a".repeat(64), rows: 40 };
  const noisy = { ...base, parent: row(10), model: row(12), ...compareBenchmark({ correct: 10, total: 40 }, { correct: 12, total: 40 }) };
  assert.match(describeBenchmark({ ...noisy, deltaPoints: noisy.deltaPoints }), /within noise/);
  const clear = { ...base, parent: row(5), model: row(35), ...compareBenchmark({ correct: 5, total: 40 }, { correct: 35, total: 40 }) };
  assert.match(describeBenchmark(clear), /better/);
});

test("requests bound the row count and name a known benchmark", () => {
  const [run] = benchmarkRequestSchemas;
  const ok = { op: "runBenchmark", adapterId: "a1", benchmark: "gsm8k", rowsPath: "/x.jsonl" };
  assert.equal(run.parse(ok).limit, 40);
  assert.equal(run.safeParse({ ...ok, benchmark: "arc" }).success, false);
  assert.equal(run.safeParse({ ...ok, limit: 5000 }).success, false);
});
