import assert from "node:assert/strict";
import test from "node:test";
import { normalizeAppearancePreferences, DEFAULT_APPEARANCE_PREFERENCES, appearancePreferencesPatchSchema } from "@orvlet/shared/appearance-preferences";
import { formatMessageTimeLabel } from "../src/v4/messageTimeLabel.js";
const intl = { formatMessage: (_: unknown, values?: Record<string, string | number>) => `Yesterday ${values?.time}` };

test("legacy and invalid time format normalize independently of other preferences", () => {
  for (const value of [undefined, "bogus"]) {
    const p = normalizeAppearancePreferences({ messageTimeFormat: value, codeFont: "menlo", accent: "green", transcriptWidth: "wide" });
    assert.equal(p.messageTimeFormat, "system");
    assert.equal(p.codeFont, "menlo");
    assert.equal(p.accent, "green");
    assert.equal(p.transcriptWidth, "wide");
  }
  assert.equal(appearancePreferencesPatchSchema.safeParse({ ...DEFAULT_APPEARANCE_PREFERENCES, messageTimeFormat: "bogus" }).success, false);
});
test("explicit hour cycles override locale at midnight and noon without cache contamination", () => {
  for (const locale of ["en-US", "en-GB"]) {
    for (const hour of [0, 12, 23]) {
      const at = new Date(2026, 8, 30, hour, 5).getTime();
      const twelve = formatMessageTimeLabel(at, locale, intl, at, "12-hour")!;
      const twentyFour = formatMessageTimeLabel(at, locale, intl, at, "24-hour")!;
      assert.match(twelve, new RegExp(`${hour % 12 || 12}:05`, "u"));
      assert.match(twentyFour, new RegExp(`${String(hour).padStart(2, "0")}:05`, "u"));
      assert.equal(formatMessageTimeLabel(at, locale, intl, at, "12-hour"), twelve);
    }
  }
});
test("invalid historical instants are absent and date boundaries remain truthful", () => {
  const now = new Date(2026, 8, 30, 12).getTime();
  for (const at of [0, -1, NaN, Infinity, 9e20]) assert.equal(formatMessageTimeLabel(at, "en-US", intl, now), null);
  assert.match(formatMessageTimeLabel(new Date(2026, 8, 29, 12).getTime(), "en-US", intl, now, "24-hour")!, /Yesterday 12:00/u);
  assert.match(formatMessageTimeLabel(new Date(2025, 8, 29, 12).getTime(), "en-US", intl, now, "24-hour")!, /2025/u);
});
