// specs/themes.md "Theme share string". Run:
// pnpm exec tsx --tsconfig <abs>/packages/ui/tsconfig.json --test packages/ui/test/colorThemeShare.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  THEME_SHARE_MAX_CHARS,
  THEME_SHARE_PREFIX,
  decodeThemeShareString,
  encodeThemeShareString,
} from "@orvlet/shared/color-theme-share";
import type { UserColorTheme } from "@orvlet/shared/color-themes";

const theme: UserColorTheme = {
  name: "Café théme ✓",
  light: { background: "#fbfbfb", foreground: "#1b1b1b" },
  dark: { background: "#101418", foreground: "#dde3ea", primary: "rgb(138, 180, 255)" },
};
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

test("a share string round-trips a theme, including non-ASCII names", () => {
  const encoded = encodeThemeShareString(theme);
  assert.ok(encoded.ok);
  assert.ok(encoded.text.startsWith(THEME_SHARE_PREFIX));
  assert.match(encoded.text.slice(THEME_SHARE_PREFIX.length), /^[A-Za-z0-9_-]+$/);
  const decoded = decodeThemeShareString(`  ${encoded.text}\n`);
  assert.ok(decoded.ok);
  assert.deepEqual(decoded.theme, theme);
});

test("invalid themes are not encoded", () => {
  assert.equal(encodeThemeShareString({ name: "x" } as UserColorTheme).ok, false);
  assert.equal(encodeThemeShareString({ name: "x", light: { background: "url(http://evil)" } } as UserColorTheme).ok, false);
});

test("decoding refuses malformed, foreign, damaged, oversized and invalid input", () => {
  const good = encodeThemeShareString(theme);
  assert.ok(good.ok);
  const refused = (input: string, pattern: RegExp) => {
    const result = decodeThemeShareString(input);
    assert.equal(result.ok, false, input.slice(0, 40));
    if (!result.ok) assert.match(result.error, pattern);
  };
  refused("", /not an Orvlet theme share string/);
  refused("hello", /not an Orvlet theme share string/);
  refused("orvlet-theme-v2." + b64({ v: 2, theme }), /not an Orvlet theme share string/);
  refused(THEME_SHARE_PREFIX, /not allowed/);
  refused(`${THEME_SHARE_PREFIX}abc$%`, /not allowed/);
  refused(`${THEME_SHARE_PREFIX}A`, /damaged/);
  refused(`${THEME_SHARE_PREFIX}${Buffer.from("not json").toString("base64url")}`, /damaged/);
  refused(`${THEME_SHARE_PREFIX}${Buffer.from([0xff, 0xfe, 0xfd]).toString("base64url")}`, /damaged/);
  refused(`${THEME_SHARE_PREFIX}${b64({ v: 2, theme })}`, /different version/);
  refused(`${THEME_SHARE_PREFIX}${b64({ v: 1, theme, extra: true })}`, /different version/);
  refused(`${THEME_SHARE_PREFIX}${b64({ v: 1 })}`, /./);
  refused(`${THEME_SHARE_PREFIX}${b64({ v: 1, theme: { name: "bad", light: { background: "expression(alert(1))" } } })}`, /not a CSS color/);
  refused(`${THEME_SHARE_PREFIX}${b64({ v: 1, theme: { name: "bad", light: { "no-such-token": "#fff" } } })}`, /./);
  refused(`${THEME_SHARE_PREFIX}${"A".repeat(THEME_SHARE_MAX_CHARS)}`, /too long/);
});
