// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Main-thread integration for App + Code Theme Mix-and-Match (specs/themes.md):
 * - Lazily registers Orvlet's CSS-variable Shiki themes with `@pierre/diffs`.
 * - Observes `data-code-theme`, `data-code-appearance`, and `data-code-theme-independent` on `:root`.
 */
import { useSyncExternalStore } from "react";
import { registerCustomTheme } from "@pierre/diffs";
import type { ThemeAppearance } from "@orvlet/shared/color-themes";
import {
  ORVLET_DIFFS_DARK_THEME,
  ORVLET_DIFFS_LIGHT_THEME,
  createOrvletShikiTheme,
} from "./orvletShikiTheme.js";

let registeredDiffsThemes = false;

/** Registers `orvlet-code-light` and `orvlet-code-dark` with `@pierre/diffs` once per renderer. */
export function ensureOrvletDiffsThemesRegistered(): void {
  if (registeredDiffsThemes) return;
  registeredDiffsThemes = true;
  registerCustomTheme(ORVLET_DIFFS_LIGHT_THEME, async () =>
    createOrvletShikiTheme(ORVLET_DIFFS_LIGHT_THEME, "light"),
  );
  registerCustomTheme(ORVLET_DIFFS_DARK_THEME, async () =>
    createOrvletShikiTheme(ORVLET_DIFFS_DARK_THEME, "dark"),
  );
}

export interface ActiveCodeThemeState {
  /** True when `applyAppearancePreferences` has applied an Orvlet Code theme to `:root`. */
  active: boolean;
  /** Resolved appearance of code surfaces (`"light"` | `"dim"` | `"dark"`). */
  appearance: ThemeAppearance;
  /** Binary polarity for Shiki / `@pierre/diffs` (`"light"` | `"dark"`). */
  polarity: "light" | "dark";
  /** True when Code theme or appearance differs from App theme. */
  independent: boolean;
}

const DEFAULT_SNAPSHOT = "0|light|0";

function readSnapshot(): string {
  if (typeof document === "undefined") return DEFAULT_SNAPSHOT;
  const root = document.documentElement;
  const active = root.hasAttribute("data-code-theme") ? "1" : "0";
  const rawAppearance = root.getAttribute("data-code-appearance");
  const appearance: ThemeAppearance =
    rawAppearance === "dim"
      ? "dim"
      : rawAppearance === "dark"
        ? "dark"
        : rawAppearance === "light"
          ? "light"
          : root.classList.contains("theme-orvlet-dim")
            ? "dim"
            : root.classList.contains("dark") || root.classList.contains("theme-orvlet-dark")
              ? "dark"
              : "light";
  const independent = root.getAttribute("data-code-theme-independent") === "true" ? "1" : "0";
  return `${active}|${appearance}|${independent}`;
}

function subscribeRootCodeTheme(onChange: () => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") return () => {};
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class", "data-theme-appearance", "data-code-theme", "data-code-appearance", "data-code-theme-independent"],
  });
  return () => observer.disconnect();
}

export function useActiveCodeThemeState(): ActiveCodeThemeState {
  const snapshot = useSyncExternalStore(subscribeRootCodeTheme, readSnapshot, () => DEFAULT_SNAPSHOT);
  const [activeBit, rawAppearance, independentBit] = snapshot.split("|");
  const appearance: ThemeAppearance =
    rawAppearance === "dim" ? "dim" : rawAppearance === "dark" ? "dark" : "light";
  return {
    active: activeBit === "1",
    appearance,
    polarity: appearance === "light" ? "light" : "dark",
    independent: independentBit === "1",
  };
}
