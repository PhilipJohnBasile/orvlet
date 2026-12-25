// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/src/components/ui/__tests__/primitiveIconSizes.test.ts
// Icon sizes are fixed at the primitives (DESIGN.md "Sizing rules"): no button or badge icon is below 12px.
import assert from "node:assert/strict";
import test from "node:test";
import { badgeVariants } from "../badge.js";
import { buttonVariants } from "../button.js";

const ICON_SIZE = /\[&_svg:not\(\[class\*='size-'\]\)\]:size-([\d.]+)/gu;

function defaultIconSizes(classes: string): string[] {
  return [...classes.matchAll(ICON_SIZE)].map((match) => match[1]!);
}

test("compact buttons draw 12px icons, never 10px", () => {
  for (const size of ["xs", "icon-xs"] as const) {
    const classes = buttonVariants({ size });
    assert.doesNotMatch(classes, /size-2\.5/u, size);
    assert.ok(defaultIconSizes(classes).includes("3"), `${size} icons are size-3`);
  }
});

test("other button sizes keep their icon sizes", () => {
  const expected = { default: "3.5", sm: "3", lg: "4", icon: "4", "icon-sm": "3", "icon-md": "4", "icon-lg": "4" } as const;
  for (const [size, icon] of Object.entries(expected)) {
    const sizes = defaultIconSizes(buttonVariants({ size: size as keyof typeof expected }));
    assert.equal(sizes.at(-1), icon, size);
  }
});

test("badge icons are 12px", () => {
  for (const variant of ["default", "secondary", "outline", "ghost"] as const) {
    const classes = badgeVariants({ variant });
    assert.match(classes, /\[&>svg\]:size-3!/u, variant);
    assert.doesNotMatch(classes, /size-2\.5/u, variant);
  }
});
