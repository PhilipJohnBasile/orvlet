import assert from "node:assert/strict";
import test from "node:test";
import { CalculateOutputSchema, CalculateInputSchema } from "@orvlet/contracts";
import { calculateToolEntry } from "../src/tool/handlers/calculate.ts";
import { registerBuiltInTools } from "../src/tool/handlers/index.ts";
import { createToolRegistry } from "../src/tool/registry.ts";

async function calc(expression: string): Promise<any> {
  return (calculateToolEntry.handler as any)({ expression }, {});
}

test("exact decimal arithmetic", async () => {
  assert.equal((await calc("0.1+0.2")).result, "0.3");
  assert.equal((await calc("0.1*3")).result, "0.3");
  assert.equal((await calc("1/8")).result, "0.125");
  assert.equal((await calc("2^10")).result, "1024");
  assert.equal((await calc("2^100")).result, "1267650600228229401496703205376");
});

test("precedence, unary minus, parentheses, modulo, power", async () => {
  assert.equal((await calc("2+3*4")).result, "14");
  assert.equal((await calc("(2+3)*4")).result, "20");
  assert.equal((await calc("-2^2")).result, "-4");
  assert.equal((await calc("2^3^2")).result, "512");
  assert.equal((await calc("2^-2")).result, "0.25");
  assert.equal((await calc("10 % 3")).result, "1");
  assert.equal((await calc("-7 % 3")).result, "-1");
  assert.equal((await calc("1.5e2 + .5")).result, "150.5");
});

test("non-terminating results are exact fractions with an approximation", async () => {
  const r = await calc("1/3");
  assert.equal(r.result, "1/3");
  assert.equal(r.fraction, "1/3");
  assert.equal(r.approximation, "0.33333333333333333333");
  assert.equal((await calc("1/3*3")).result, "1");
  CalculateOutputSchema.parse(r);
});

test("returns the expression and result", async () => {
  const r = await calc("12*12");
  assert.equal(r.expression, "12*12");
  assert.equal(r.result, "144");
  assert.match(String((calculateToolEntry.formatModelContent as any)(r)), /12\*12 = 144/);
});

test("rejects unsupported or invalid input clearly", async () => {
  for (const bad of ["1/0", "5%0", "2^0.5", "abc", "process.exit()", "1+", "(1", "1)", "2**3", "1 2", "0^-1", "2^100000"]) {
    const r = await calc(bad);
    assert.equal(r.result, false, bad);
    assert.match(r.message, /^calculate_invalid:/, bad);
  }
  assert.throws(() => CalculateInputSchema.parse({ expression: "" }));
  assert.throws(() => CalculateInputSchema.parse({ expression: "1", extra: 1 }));
});

test("read-only, no approval, in the default tool set and compact profile", () => {
  assert.equal(calculateToolEntry.metadata.readOnly, true);
  assert.equal(calculateToolEntry.permission?.needsApproval, false);
  const registry = createToolRegistry();
  registerBuiltInTools(registry);
  assert.ok(registry.get("Calculate"));
});
