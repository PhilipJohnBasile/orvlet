// Run with: pnpm exec tsx --test packages/shared/test/qualificationToolProbeXml.row1594.test.ts
// Row 1594: the tool probe understands the Qwen 3.5+ XML tool-call form, so a model that answers in its own template is not marked as failing the probe.
import assert from "node:assert/strict";
import test from "node:test";
import { gradeTextToolCall } from "../src/qualification-quality-suite.js";
import { toolsProbeSchema } from "../src/qualification-probe-schemas.js";

test("a Qwen template tool call (function and parameter tags) passes when it asks for Paris", () => {
  const text = "<think>\nThe user wants the weather.\n</think>\n\n<tool_call>\n<function=get_weather>\n<parameter=city>\nParis\n</parameter>\n</function>\n</tool_call>";
  const grade = gradeTextToolCall(text);
  assert.equal(grade.pass, true, JSON.stringify(grade));
  assert.equal(grade.format, "xml");
});

test("a passing xml tool probe is accepted by the receipt schema", () => {
  const parsed = toolsProbeSchema.parse({
    status: "pass",
    format: "xml",
    elapsedMs: 12,
    outputTextSha256: "0".repeat(64),
  });
  assert.equal(parsed.format, "xml");
});

test("the wrong function or the wrong city still fails", () => {
  assert.equal(gradeTextToolCall("<function=get_time><parameter=city>Paris</parameter></function>").pass, false);
  assert.equal(gradeTextToolCall("<function=get_weather><parameter=city>Rome</parameter></function>").pass, false);
  assert.equal(gradeTextToolCall("no call here").pass, false);
});
