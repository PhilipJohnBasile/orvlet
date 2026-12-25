// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/personalPreferences.test.ts
// Notification routing (specs/tool-approvals.md, "Notifications"), settings defaults and migration
// (specs/settings-structure.md) and appearance contrast (DESIGN.md, "Appearance preferences").
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { appSettingsPatchSchema, appSettingsSchema } from "@orvlet/shared";
import {
  ATTENTION_EVENTS,
  DEFAULT_NOTIFICATION_PREFERENCES,
  NOTIFICATION_LEVELS,
  attentionEventForNotificationStatus,
  normalizeNotificationPreferences,
  resolveAttentionDelivery,
  type NotificationPreferences,
} from "@orvlet/shared/notification-preferences";
import {
  ACCENT_COLORS,
  DEFAULT_APPEARANCE_PREFERENCES,
  normalizeAppearancePreferences,
  resolveAppearance,
} from "@orvlet/shared/appearance-preferences";
import {
  planNotificationPreferencesSeed,
  resolveStoredNotificationPreferences,
} from "../src/lib/notificationPreferencesSeed.js";
import enUS from "../src/i18n/locales/en-US.js";

function withLevel(level: (typeof NOTIFICATION_LEVELS)[number]): NotificationPreferences {
  return {
    ...DEFAULT_NOTIFICATION_PREFERENCES,
    levels: {
      taskFinished: level,
      approvalNeeded: level,
      question: level,
      error: level,
    },
  };
}

test("notification level routing: full level × focus matrix", () => {
  const expected = {
    always: { focused: true, background: true },
    background: { focused: false, background: true },
    never: { focused: false, background: false },
  } as const;
  for (const level of NOTIFICATION_LEVELS) {
    for (const event of ATTENTION_EVENTS) {
      for (const appFocused of [true, false]) {
        const delivery = resolveAttentionDelivery(withLevel(level), event, appFocused);
        const shouldShow = expected[level][appFocused ? "focused" : "background"];
        assert.equal(delivery.show, shouldShow, `${level}/${event}/focused=${appFocused}`);
        assert.equal(delivery.sound, shouldShow, "sound only with a shown notification");
        const attention = event === "approvalNeeded" || event === "question";
        assert.equal(
          delivery.bounce,
          shouldShow && !appFocused && attention,
          `bounce ${level}/${event}/focused=${appFocused}`,
        );
      }
    }
  }
});

test("per-event sounds and Dock bounce switches", () => {
  const preferences: NotificationPreferences = {
    ...DEFAULT_NOTIFICATION_PREFERENCES,
    sounds: { taskFinished: false, approvalNeeded: true, question: true, error: false },
    dockBounce: false,
  };
  assert.deepEqual(resolveAttentionDelivery(preferences, "taskFinished", false), {
    show: true,
    sound: false,
    bounce: false,
  });
  assert.deepEqual(resolveAttentionDelivery(preferences, "approvalNeeded", false), {
    show: true,
    sound: true,
    bounce: false,
  });
});

test("notification statuses map to events; unknown statuses keep background-only behavior", () => {
  assert.equal(attentionEventForNotificationStatus("completed"), "taskFinished");
  assert.equal(attentionEventForNotificationStatus("failed"), "error");
  assert.equal(attentionEventForNotificationStatus("permission_request"), "approvalNeeded");
  assert.equal(attentionEventForNotificationStatus("elicitation_request"), "question");
  assert.equal(attentionEventForNotificationStatus("feedback_update"), null);
  assert.deepEqual(resolveAttentionDelivery(DEFAULT_NOTIFICATION_PREFERENCES, null, true), {
    show: false,
    sound: false,
    bounce: false,
  });
  assert.equal(resolveAttentionDelivery(DEFAULT_NOTIFICATION_PREFERENCES, null, false).show, true);
});

test("notification defaults are background-only with sound and Dock bounce", () => {
  for (const event of ATTENTION_EVENTS) {
    assert.equal(DEFAULT_NOTIFICATION_PREFERENCES.levels[event], "background");
    assert.equal(DEFAULT_NOTIFICATION_PREFERENCES.sounds[event], true);
  }
  assert.equal(DEFAULT_NOTIFICATION_PREFERENCES.dockBounce, true);
});

test("stored notification preferences are read field by field", () => {
  const normalized = normalizeNotificationPreferences({
    levels: { taskFinished: "always", approvalNeeded: "loud", question: "never" },
    sounds: { error: false, question: "yes" },
    dockBounce: "maybe",
  });
  assert.equal(normalized.levels.taskFinished, "always");
  assert.equal(normalized.levels.approvalNeeded, "background");
  assert.equal(normalized.levels.question, "never");
  assert.equal(normalized.levels.error, "background");
  assert.equal(normalized.sounds.error, false);
  assert.equal(normalized.sounds.question, true);
  assert.equal(normalized.dockBounce, true);
});

test("the former sound switch seeds the per-event sounds once", () => {
  assert.equal(planNotificationPreferencesSeed({ stored: undefined, legacySoundEnabled: null }), null);
  assert.equal(planNotificationPreferencesSeed({ stored: undefined, legacySoundEnabled: true }), null);
  const seed = planNotificationPreferencesSeed({ stored: undefined, legacySoundEnabled: false });
  assert.ok(seed);
  for (const event of ATTENTION_EVENTS) assert.equal(seed.sounds[event], false);
  assert.equal(
    planNotificationPreferencesSeed({
      stored: DEFAULT_NOTIFICATION_PREFERENCES,
      legacySoundEnabled: false,
    }),
    null,
    "a stored value always wins",
  );
  assert.equal(resolveStoredNotificationPreferences(undefined, false).sounds.error, false);
  assert.equal(resolveStoredNotificationPreferences(undefined, null).sounds.error, true);
});

test("settings schema: new preferences stay absent by default and invalid fields do not reset other settings", () => {
  const empty = appSettingsSchema.parse({});
  assert.equal(empty.notificationPreferences, undefined);
  assert.equal(empty.appearancePreferences, undefined);
  assert.equal(empty.requireUserVerificationForHighRiskApprovals, undefined);

  const parsed = appSettingsSchema.parse({
    keepAwakeWhileRunning: true,
    notificationPreferences: { levels: { error: "never", taskFinished: 7 } },
    appearancePreferences: { accent: "neon", codeFont: "menlo" },
    requireUserVerificationForHighRiskApprovals: "yes",
  });
  assert.equal(parsed.keepAwakeWhileRunning, true);
  assert.equal(parsed.notificationPreferences?.levels.error, "never");
  assert.equal(parsed.notificationPreferences?.levels.taskFinished, "background");
  assert.equal(parsed.appearancePreferences?.accent, "default");
  assert.equal(parsed.appearancePreferences?.codeFont, "menlo");
  assert.equal(parsed.requireUserVerificationForHighRiskApprovals, undefined);
});

test("settings patch schema requires complete, valid preference values", () => {
  assert.equal(
    appSettingsPatchSchema.safeParse({ notificationPreferences: DEFAULT_NOTIFICATION_PREFERENCES })
      .success,
    true,
  );
  assert.equal(
    appSettingsPatchSchema.safeParse({ notificationPreferences: { levels: { error: "never" } } })
      .success,
    false,
  );
  assert.equal(
    appSettingsPatchSchema.safeParse({ appearancePreferences: DEFAULT_APPEARANCE_PREFERENCES })
      .success,
    true,
  );
  assert.equal(
    appSettingsPatchSchema.safeParse({
      appearancePreferences: { ...DEFAULT_APPEARANCE_PREFERENCES, accent: "neon" },
    }).success,
    false,
  );
  assert.equal(
    appSettingsPatchSchema.safeParse({ requireUserVerificationForHighRiskApprovals: true }).success,
    true,
  );
});

test("appearance: system defaults follow the operating system; explicit choices override", () => {
  const system = { prefersMoreContrast: true, prefersReducedMotion: true };
  const defaults = resolveAppearance(DEFAULT_APPEARANCE_PREFERENCES, system);
  assert.equal(defaults.increasedContrast, true);
  assert.equal(defaults.reduceMotion, true);
  assert.equal(defaults.fontSans, null);
  assert.equal(defaults.fontMono, null);

  const standard = resolveAppearance(
    normalizeAppearancePreferences({ contrast: "standard", reduceMotion: "system" }),
    system,
  );
  assert.equal(standard.increasedContrast, false);
  assert.equal(standard.reduceMotion, true, "the OS reduce motion setting always wins");

  const explicit = resolveAppearance(
    normalizeAppearancePreferences({
      contrast: "increased",
      reduceMotion: "on",
      interfaceFont: "serif",
      codeFont: "jetbrains-mono",
    }),
    { prefersMoreContrast: false, prefersReducedMotion: false },
  );
  assert.equal(explicit.increasedContrast, true);
  assert.equal(explicit.reduceMotion, true);
  assert.match(explicit.fontSans ?? "", /serif/);
  assert.match(explicit.fontMono ?? "", /JetBrains Mono/);
});

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16) / 255);
  const [r, g, b] = channels.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(a: string, b: string): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high! + 0.05) / (low! + 0.05);
}

test("every accent keeps WCAG AA contrast in light, dim, and dark themes", () => {
  const css = readFileSync(new URL("../src/appearance-preferences.css", import.meta.url), "utf8");
  const backgrounds = { light: "#f6f6f7", dim: "#262a32", dark: "#07090e" } as const;
  const cards = { light: "#ffffff", dim: "#303540", dark: "#111722" } as const;
  const foregrounds = { light: "#ffffff", dim: "#0d0d0d", dark: "#0d0d0d" } as const;
  for (const theme of ["light", "dim", "dark"] as const) {
    for (const accent of ACCENT_COLORS.filter((value) => value !== "default")) {
      const match = new RegExp(
        `\\.theme-orvlet-${theme}\\[data-accent="${accent}"\\] \\{ --color-brand: (#[0-9a-f]{6}); \\}`,
      ).exec(css);
      assert.ok(match, `${theme} ${accent} is defined`);
      const brand = match[1]!;
      assert.ok(
        contrastRatio(brand, foregrounds[theme]) >= 4.5,
        `${theme} ${accent}: primary-foreground on primary`,
      );
      assert.ok(
        contrastRatio(brand, backgrounds[theme]) >= 4.5,
        `${theme} ${accent}: brand text on background`,
      );
      assert.ok(
        contrastRatio(brand, cards[theme]) >= 4.5,
        `${theme} ${accent}: brand text on cards`,
      );
      if (theme === "dark" || theme === "dim") {
        const trackMatch = new RegExp(
          `:is\\(\\.theme-orvlet-dim, \\.theme-orvlet-dark\\)\\[data-accent="${accent}"\\] \\{ --color-switch-track-checked: (#[0-9a-f]{6}); \\}`,
        ).exec(css);
        assert.ok(trackMatch, `${theme} ${accent} switch track is defined`);
        const track = trackMatch[1]!;
        assert.ok(
          contrastRatio(track, "#ffffff") >= 3.0,
          `${theme} ${accent}: switch track vs white thumb`,
        );
        assert.ok(
          contrastRatio(track, cards[theme]) >= 3.0,
          `${theme} ${accent}: switch track vs card`,
        );
      }
    }
  }
});

test("every appearance and notification option has English copy", () => {
  const messages = enUS as Record<string, string>;
  for (const field of ["interfaceFont", "codeFont", "accent", "contrast", "reduceMotion"]) {
    assert.ok(messages[`settings.appearance.${field}`], field);
    assert.ok(messages[`settings.appearance.${field}.description`], `${field} description`);
  }
  for (const accent of ACCENT_COLORS) assert.ok(messages[`settings.appearance.accent.${accent}`]);
  for (const event of ATTENTION_EVENTS) {
    assert.ok(messages[`settings.notifications.event.${event}`], event);
    assert.ok(messages[`settings.notifications.event.${event}.description`], event);
  }
  for (const level of NOTIFICATION_LEVELS) assert.ok(messages[`settings.notifications.level.${level}`]);
});
