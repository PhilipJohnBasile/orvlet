// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/src/components/ui/__tests__/controlBorders.test.ts
// Control borders are fixed at the primitives (DESIGN.md "Controls"): controls whose label or glyph identifies them
// carry the quiet `control-border`; text fields, checkboxes, radios and switch tracks keep the >= 3:1 `input-border`.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { buttonVariants } from "../button.js";
import { selectTriggerVariants } from "../select.js";

const read = (name: string) => readFile(new URL(`../${name}`, import.meta.url), "utf8");

/** Class tokens that use `border-input-border` (any variant prefix, any opacity). */
function inputBorderClasses(source: string): string[] {
  return [...source.matchAll(/[\w:[\]=&-]*border-input-border[\w/-]*/gu)].map((match) => match[0]);
}

test("button, select and segmented-control use input-border only for disabled states", async () => {
  for (const file of ["button.tsx", "select.tsx"]) {
    const offenders = inputBorderClasses(await read(file)).filter((cls) => !/^(dark:)?disabled:/u.test(cls));
    assert.deepEqual(offenders, [], `${file} must not gain a non-disabled border-input-border`);
  }
  // The selected segment keeps its input-border edge: that edge is the selection state, not the track perimeter.
  const segmented = await read("segmented-control.tsx");
  const offenders = inputBorderClasses(segmented).filter(
    (cls) => !/^(dark:)?data-\[state=on\]:/u.test(cls) && !/^(dark:)?disabled:/u.test(cls),
  );
  assert.deepEqual(offenders, [], "segmented-control track must not use border-input-border");
  assert.match(segmented, /rounded-lg border border-control-border bg-sidebar/u);
});

test("outline buttons and select triggers carry the quiet control-border", () => {
  const outline = buttonVariants({ variant: "outline" });
  assert.match(outline, /(^| )border-control-border( |$)/u);
  assert.match(outline, /(^| )hover:border-control-border-hover( |$)/u);
  // Hover and open use the opaque control-hover fill (perceptible in Dim and Dark), never the faint translucent bg-hover.
  assert.match(outline, /(^| )hover:bg-control-hover( |$)/u);
  assert.match(outline, /(^| )aria-expanded:bg-control-hover( |$)/u);
  assert.doesNotMatch(outline, /(^| )(hover|aria-expanded):bg-hover( |$)/u);
  const secondary = buttonVariants({ variant: "secondary" });
  assert.match(secondary, /(^| )border-transparent( |$)/u);
  assert.doesNotMatch(secondary, /(^| )(hover:)?border-(input|control)-border/u);
  for (const variant of ["input", "outline"] as const) {
    const trigger = selectTriggerVariants({ variant });
    assert.match(trigger, /(^| )border-control-border( |$)/u, variant);
    assert.match(trigger, /(^| )hover:border-control-border-hover( |$)/u, variant);
  }
});

test("text fields, checkboxes and switches keep the 3:1 input-border", async () => {
  const required: Record<string, RegExp> = {
    "input.tsx": /(^|[\s"])border-input-border\s/u,
    "textarea.tsx": /(^|[\s"])border-input-border\s/u,
    "checkbox.tsx": /(^|[\s"])border-input-border\s/u,
    "switch.tsx": /data-unchecked:border-input-border\s/u,
  };
  for (const [file, pattern] of Object.entries(required)) {
    const source = await read(file);
    assert.match(source, pattern, `${file} must keep its resting border-input-border`);
    assert.match(source, /hover:border-input-border-hover|data-disabled:border-input-border-hover/u, file);
    assert.doesNotMatch(source, /border-control-border/u, `${file} must not use the quiet control-border`);
  }
});
