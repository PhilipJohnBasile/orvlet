import assert from "node:assert/strict";
import test from "node:test";
import { checkHardware } from "../packages/shared/src/session-diagnostics.ts";

const GIB = 1024 ** 3;

test("row 1102: Linux remote-host diagnostics do not infer CUDA or GPU placement authority", () => {
  const report = checkHardware({ platform: "linux", chip: "Neoverse", memoryBytes: 64 * GIB });

  assert.equal(report.status, "info");
  assert.equal(report.title, "This computer");
  assert.equal(report.detail, "Neoverse, 64 GB memory.");
  assert.doesNotMatch(report.detail, /GPU|CUDA|Metal|layer allocation|split/u);
});
