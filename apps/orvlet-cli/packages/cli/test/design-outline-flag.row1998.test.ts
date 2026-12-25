// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/design-outline-flag.row1998.test.ts
// Row 1998: the locked outline is reachable from a real CLI flag, not only an internal session field.
import assert from "node:assert/strict";
import test from "node:test";
import { parseGlobalArgs } from "../src/arguments.ts";
import { globalOptions } from "../src/run-options.ts";

test("--design-outline reaches GlobalOptions and a blank value is ignored", () => {
  const parsed = parseGlobalArgs(["-p", "implement it", "--design-outline", "docs/design.md"]);
  const options = globalOptions(parsed.values, undefined, undefined, undefined, undefined, undefined);
  assert.equal(options.designOutline, "docs/design.md");
  const blank = globalOptions(parseGlobalArgs(["-p", "x", "--design-outline", "  "]).values, undefined, undefined, undefined, undefined, undefined);
  assert.equal(blank.designOutline, undefined);
});
