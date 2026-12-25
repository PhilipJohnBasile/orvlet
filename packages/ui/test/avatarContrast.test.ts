// Council round 1, finding 14: the agent avatar palette must give initials 4.5:1 in both themes, and `dark:` must follow
// the app theme (class), not the OS color scheme, or a light app theme on a dark Mac shows the dark fills with pale text.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { SUBAGENT_COLOR_CLASS } from "../src/lib/subagentColors.js";

// Tailwind v4 default palette values used by the avatar classes.
const PALETTE: Record<string, string> = {
  "sky-300": "#7dd3fc", "sky-400": "#38bdf8", "sky-50": "#f0f9ff", "sky-900": "#0c4a6e",
  "cyan-300": "#67e8f9", "cyan-400": "#22d3ee", "cyan-50": "#ecfeff", "cyan-900": "#164e63",
  "emerald-300": "#6ee7b7", "emerald-400": "#34d399", "emerald-50": "#ecfdf5", "emerald-900": "#064e3b",
  "orange-300": "#fdba74", "orange-400": "#fb923c", "orange-50": "#fff7ed", "orange-900": "#7c2d12",
  "pink-300": "#f9a8d4", "pink-400": "#f472b6", "pink-50": "#fdf2f8", "pink-900": "#831843",
  "violet-300": "#c4b5fd", "violet-400": "#a78bfa", "violet-50": "#f5f3ff", "violet-900": "#4c1d95",
  "rose-300": "#fda4af", "rose-400": "#fb7185", "rose-50": "#fff1f2", "rose-900": "#881337",
  "amber-300": "#fcd34d", "amber-400": "#fbbf24", "amber-50": "#fffbeb", "amber-900": "#78350f",
};
const rgb = (hex: string): number[] => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
const lum = ([r, g, b]: number[]): number => {
  const f = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(r!) + 0.7152 * f(g!) + 0.0722 * f(b!);
};
const ratio = (a: number[], b: number[]): number => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};
const blend = (fg: number[], bg: number[], alpha: number): number[] => fg.map((v, i) => Math.round(alpha * v + (1 - alpha) * bg[i]!));

test("every avatar identity color gives its initials 4.5:1 on light and dark surfaces", () => {
  const darkSurface = rgb("#17171A");
  for (const [name, classes] of Object.entries(SUBAGENT_COLOR_CLASS)) {
    const light = /bg-([a-z]+-\d+) text-([a-z]+-\d+)/.exec(classes);
    const dark = /dark:bg-([a-z]+-\d+)\/(\d+) dark:text-([a-z]+-\d+)/.exec(classes);
    assert.ok(light && dark, name);
    assert.ok(ratio(rgb(PALETTE[light[1]!]!), rgb(PALETTE[light[2]!]!)) >= 4.5, `${name} light`);
    const fill = blend(rgb(PALETTE[dark[1]!]!), darkSurface, Number(dark[2]) / 100);
    assert.ok(ratio(fill, rgb(PALETTE[dark[3]!]!)) >= 4.5, `${name} dark`);
  }
});

test("the dark: variant follows the app theme class, not prefers-color-scheme", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /@custom-variant dark \(&:where\(\.dark, \.dark \*\)\);/u);
});

test("Rooms avatar fills give their initials 4.5:1 with the chosen ink", async () => {
  const { ROOM_COLORS, hexContrast, roomColorInk } = await import("../src/rooms/roomsModel.js");
  for (const fill of ROOM_COLORS) {
    assert.ok(hexContrast(fill, roomColorInk(fill)) >= 4.5, `${fill} with ${roomColorInk(fill)}`);
  }
});
