import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { chooseOptimized, optimizeRequestSchemas, type OptimizeMeasure } from "../src/train-and-export/studioOptimizeV830.js";

const m = (variant: string, correct: number | undefined, tps: number | undefined, folderBytes = 100): OptimizeMeasure => ({ variant, label: variant, total: 40, ...(correct === undefined ? { error: "boom" } : { correct }), ...(tps === undefined ? {} : { tokensPerSecond: tps }), folderBytes });

describe("chooseOptimized", () => {
  it("keeps the fastest variant that matches the original", () => {
    const r = chooseOptimized([m("original", 30, 50), m("uniform8", 30, 80), m("uniform4", 29, 120), m("oq5", 31, 100)], 0);
    assert.equal(r.winner, "oq5");
    assert.equal(r.verdicts.uniform4?.verdict, "faster-but-worse");
    assert.equal(r.verdicts.uniform8?.verdict, "slower");
  });
  it("keeps the original when nothing qualifies", () => {
    assert.equal(chooseOptimized([m("original", 30, 50), m("uniform4", 20, 120)], 0).winner, "original");
  });
  it("honours the margin and never picks a failed build", () => {
    const r = chooseOptimized([m("original", 30, 50), m("uniform4", 29, 120), m("oq4", undefined, undefined)], 1);
    assert.equal(r.winner, "uniform4");
    assert.equal(r.verdicts.oq4?.verdict, "failed");
  });
  it("breaks speed ties within 2% by size", () => {
    assert.equal(chooseOptimized([m("original", 30, 50, 900), m("uniform8", 30, 100, 500), m("oq5", 30, 101, 300)], 0).winner, "oq5");
  });
  it("does not keep a decode win that slows prompt processing", () => {
    const fast = { ...m("uniform4", 30, 120), prefillTokensPerSecond: 515 };
    const slowPrefill = { ...m("oq4", 30, 140), prefillTokensPerSecond: 400 };
    const r = chooseOptimized([{ ...m("original", 30, 50), prefillTokensPerSecond: 520 }, fast, slowPrefill], 0);
    assert.equal(r.winner, "uniform4");
    assert.match(r.verdicts.oq4?.reason ?? "", /prompt processing/u);
  });
  it("refuses when the original was not measured", () => {
    assert.throws(() => chooseOptimized([m("uniform4", 30, 100)], 0), /original/u);
  });
});

describe("runOptimize request", () => {
  it("defaults to a safe variant set and a zero margin", () => {
    const parsed = optimizeRequestSchemas[0].parse({ op: "runOptimize", model: "x", name: "opt", benchmark: "hellaswag", rowsPath: "/tmp/r.jsonl" });
    assert.equal(parsed.margin, 0);
    assert.deepEqual(parsed.variants, ["uniform8", "oq5", "uniform4", "oq4"]);
    assert.equal(parsed.keepRejected, false);
  });
});
