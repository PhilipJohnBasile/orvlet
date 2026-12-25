// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Window-side MCP bridge handler for `theme.registryRead` and `theme.registrySet`
 * (specs/themes.md, WS-2E). Applies published themes, local sandboxed CSS, local background
 * images, and appearance modes through Orvlet's settings owner, rolling back on persistence failure.
 */
import { useEffect, useRef } from "react";
import {
  COLOR_THEME_IDS,
  type ColorThemeId,
  type ThemeTokens,
  type UserColorTheme,
} from "@orvlet/shared/color-themes";
import {
  normalizeAppearancePreferences,
  stripThemeNotices,
  themeModeOf,
  type AppearancePreferences,
} from "@orvlet/shared/appearance-preferences";
import {
  mcpBridgeError,
  mcpBridgeParamsSchemas,
  type McpBridgeError,
  type McpBridgeParams,
  type McpBridgeThemeAppearance,
  type McpBridgeWindowRequest,
} from "@orvlet/shared/mcp-bridge";
import { useSettings } from "@/hooks/useSettingService.js";
import {
  applyAppearancePreferences,
  storeAppearancePreferences,
} from "@/lib/appearancePreferences.js";
import { applyThemeBackgroundDataUrl } from "@/lib/customThemeCssRuntime.js";
import { applyTheme, type ThemePreferenceSetting } from "@/useTheme.js";
import { logger } from "@/logger.js";

type Outcome = { ok: true; result: unknown } | { ok: false; error: McpBridgeError };

function toThemePreference(appearance: McpBridgeThemeAppearance): ThemePreferenceSetting {
  if (appearance === "light") return "orvlet-light";
  if (appearance === "dim") return "orvlet-dim";
  if (appearance === "dark") return "orvlet-dark";
  return "system";
}

function buildUserThemeFromPublished(
  theme: NonNullable<McpBridgeParams<"theme.registrySet">["theme"]>,
): UserColorTheme | undefined {
  if (!theme.light && !theme.dim && !theme.dark) return undefined;
  return {
    name: theme.name,
    ...(theme.light ? { light: theme.light as ThemeTokens } : {}),
    ...(theme.dim ? { dim: theme.dim as ThemeTokens } : {}),
    ...(theme.dark ? { dark: theme.dark as ThemeTokens } : {}),
  };
}

export function McpBridgeThemeRequest({
  request,
  respond,
}: {
  request: McpBridgeWindowRequest;
  respond: (outcome: Outcome) => void;
}) {
  const { settings, update } = useSettings();
  const latest = useRef({ settings, update, respond });
  latest.current = { settings, update, respond };
  const started = useRef(false);

  useEffect(() => {
    if (started.current || !latest.current.settings) return;
    started.current = true;
    const currentSettings = latest.current.settings;
    const currentPrefs = normalizeAppearancePreferences(currentSettings.appearancePreferences);
    const currentAppearance = themeModeOf(currentSettings.themePreference);

    if (request.method === "theme.registryRead") {
      latest.current.respond({
        ok: true,
        result: {
          activeThemeId: currentPrefs.publishedThemeId ?? currentPrefs.colorTheme,
          ...(currentPrefs.publishedThemeId
            ? { activePublishedThemeId: currentPrefs.publishedThemeId }
            : {}),
          activeAppearance: currentAppearance,
        },
      });
      return;
    }

    const parsed = mcpBridgeParamsSchemas["theme.registrySet"].safeParse(request.params);
    if (!parsed.success) {
      latest.current.respond({
        ok: false,
        error: mcpBridgeError(
          "invalid_params",
          parsed.error.issues[0]?.message ?? "Invalid theme parameters.",
        ),
      });
      return;
    }

    const params = parsed.data;
    const nextPrefs: AppearancePreferences = { ...currentPrefs };
    if (params.themeId) {
      if ((COLOR_THEME_IDS as readonly string[]).includes(params.themeId) && !params.theme) {
        nextPrefs.colorTheme = params.themeId as ColorThemeId;
        delete nextPrefs.publishedThemeId;
        delete nextPrefs.customThemeCss;
      } else if (params.theme) {
        const userTheme = buildUserThemeFromPublished(params.theme);
        if (userTheme) {
          nextPrefs.colorTheme = "custom";
          nextPrefs.customTheme = userTheme;
        }
        nextPrefs.publishedThemeId = params.themeId;
        if (params.theme.css !== undefined) nextPrefs.customThemeCss = params.theme.css;
        else delete nextPrefs.customThemeCss;
      }
    }

    const storedNext = stripThemeNotices(normalizeAppearancePreferences(nextPrefs));
    const nextThemePref = params.appearance ? toThemePreference(params.appearance) : undefined;
    const nextAppearance: McpBridgeThemeAppearance = params.appearance ?? currentAppearance;

    if (nextThemePref) applyTheme(nextThemePref);
    storeAppearancePreferences(storedNext);
    applyAppearancePreferences(storedNext);
    applyThemeBackgroundDataUrl(params.resolvedBackgroundDataUrl);

    void latest.current
      .update({
        appearancePreferences: storedNext,
        ...(nextThemePref ? { themePreference: nextThemePref } : {}),
      })
      .then(() => {
        latest.current.respond({
          ok: true,
          result: {
            applied: true,
            activeThemeId: storedNext.publishedThemeId ?? storedNext.colorTheme,
            ...(storedNext.publishedThemeId
              ? { activePublishedThemeId: storedNext.publishedThemeId }
              : {}),
            activeAppearance: nextAppearance,
            published: Boolean(params.theme),
            contrastWarnings: [],
          },
        });
      })
      .catch((error: unknown) => {
        logger.warn("[mcp-bridge] theme.registrySet persistence failed; rolling back", error);
        if (nextThemePref) applyTheme(toThemePreference(currentAppearance));
        const restored = stripThemeNotices(currentPrefs);
        storeAppearancePreferences(restored);
        applyAppearancePreferences(restored);
        applyThemeBackgroundDataUrl(undefined);
        latest.current.respond({
          ok: false,
          error: mcpBridgeError("internal", "Could not persist the theme change in Orvlet."),
        });
      });
  }, [request, settings]);

  return null;
}
