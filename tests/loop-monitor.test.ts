// Run with: pnpm exec tsx --test tests/loop-monitor.test.ts
// Loop monitor (specs/loop-monitor.md): the pure watch and the settings in the stream rules file.
import "./helpers/scratch-process-home.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  LOOP_MONITOR_MIN_TOKENS,
  createLoopMonitorWatch,
  describeLoopDetection,
  rollingConfidence,
} from "../packages/shared/src/loop-monitor.ts";
import { parseStreamRulesFile, resolveStreamRules } from "../packages/shared/src/stream-rules.ts";

const LINE = "the same line again. ";
const UNSURE = Math.log(0.2);
const SURE = Math.log(0.95);

function feed(watch: ReturnType<typeof createLoopMonitorWatch>, parts: number, logprob: number | undefined) {
  for (let index = 0; index < parts; index += 1) {
    if (logprob !== undefined) {
      const found = watch.pushLogprobs([logprob]);
      if (found) return found;
    }
    const found = watch.pushText(LINE);
    if (found) return found;
  }
  return undefined;
}

test("a repeating stream with low token confidence is a loop", () => {
  const watch = createLoopMonitorWatch({ threshold: 0.5 });
  const found = feed(watch, 24, UNSURE);
  assert.ok(found, "detected");
  assert.equal(found.tokens >= LOOP_MONITOR_MIN_TOKENS, true);
  assert.ok(Math.abs(found.confidence - 0.2) < 1e-9);
  assert.equal(found.threshold, 0.5);
  assert.equal(watch.detected(), found);
  // Once per step.
  assert.equal(watch.pushText(LINE), undefined);
  assert.equal(watch.pushLogprobs([UNSURE]), undefined);
});

test("no signal, sure tokens, or too few tokens: nothing is reported", () => {
  const silent = createLoopMonitorWatch({ threshold: 0.5 });
  assert.equal(feed(silent, 24, undefined), undefined, "repetition alone is not enough");
  assert.equal(silent.hasSignal(), false);

  const sure = createLoopMonitorWatch({ threshold: 0.5 });
  assert.equal(feed(sure, 24, SURE), undefined);
  assert.equal(sure.hasSignal(), true);

  const few = createLoopMonitorWatch({ threshold: 0.5 });
  assert.equal(feed(few, LOOP_MONITOR_MIN_TOKENS - 1, UNSURE), undefined, "fewer than the minimum scored tokens");
});

test("low confidence without repetition is not a loop", () => {
  const watch = createLoopMonitorWatch({ threshold: 0.5 });
  const words = "Each sentence here says something new about a different topic entirely while never repeating".split(" ");
  for (const word of words) {
    assert.equal(watch.pushLogprobs([UNSURE, UNSURE]), undefined);
    assert.equal(watch.pushText(`${word} `), undefined);
  }
});

test("invalid log-probabilities are ignored; rolling confidence is the geometric mean", () => {
  const watch = createLoopMonitorWatch({ threshold: 0.5 });
  watch.pushLogprobs([Number.NaN, 1, Number.POSITIVE_INFINITY]);
  assert.equal(watch.hasSignal(), false);
  assert.equal(rollingConfidence([]), undefined);
  assert.ok(Math.abs(rollingConfidence([Math.log(0.5), Math.log(0.5)])! - 0.5) < 1e-12);
});

test("notice text", () => {
  const detection = { confidence: 0.31, tokens: 64, threshold: 0.5, signal: "block" as const };
  assert.equal(
    describeLoopDetection(detection, { model: "m", action: "flag" }),
    "Possible loop in m: the text repeats and token confidence is 0.31 (below 0.50) over the last 64 tokens.",
  );
  assert.match(describeLoopDetection(detection, { model: "m", action: "stop" }), /^Stopped a loop in m: .*Asking again once\.$/u);
});

test("settings: defaults, bounds, and a project file's loopMonitor is ignored", () => {
  const parsed = parseStreamRulesFile({ version: 1, rules: [], loopMonitor: { enabled: true } });
  assert.deepEqual(parsed.issues, []);
  assert.deepEqual(parsed.file.loopMonitor, { enabled: true, action: "flag", threshold: 0.5 });

  const bad = parseStreamRulesFile({ version: 1, rules: [], loopMonitor: { enabled: true, threshold: 2 } });
  assert.equal(bad.file.loopMonitor, undefined);
  assert.equal(bad.issues.length, 1);
  const unknown = parseStreamRulesFile({ version: 1, rules: [], loopMonitor: { enabled: true, extra: 1 } });
  assert.equal(unknown.file.loopMonitor, undefined);

  const user = parseStreamRulesFile({ version: 1, rules: [], loopMonitor: { enabled: true, action: "stop", threshold: 0.3 } }).file;
  const project = parseStreamRulesFile({ version: 1, rules: [], loopMonitor: { enabled: true, action: "stop", threshold: 0.9 } }).file;
  assert.deepEqual(resolveStreamRules({ user, projectTrusted: true }).loopMonitor, { enabled: true, action: "stop", threshold: 0.3 });
  assert.equal(resolveStreamRules({ project, projectTrusted: true }).loopMonitor, undefined, "project files cannot turn it on");
  const off = parseStreamRulesFile({ version: 1, rules: [], loopMonitor: { enabled: false } }).file;
  assert.equal(resolveStreamRules({ user: off, projectTrusted: false }).loopMonitor, undefined);
});
