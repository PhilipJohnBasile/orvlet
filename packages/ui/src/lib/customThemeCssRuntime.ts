// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Renderer-side runtime for sandboxed local custom theme CSS and local background images
 * (specs/themes.md, WS-2E). Re-validates every stylesheet before injecting into `<head>`.
 */
import { validateCustomThemeCss } from "@orvlet/shared/custom-theme-css";

export const CUSTOM_THEME_STYLE_ELEMENT_ID = "orvlet-custom-theme-css";
const SAFE_BACKGROUND_DATA_URI = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/iu;

/**
 * Applies or clears the sandboxed custom CSS overlay `<style>` tag.
 * Rejects any stylesheet that fails `validateCustomThemeCss` without injecting it.
 */
export function applyCustomThemeCss(
  css: string | undefined,
  doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): { ok: true; applied: boolean } | { ok: false; error: string } {
  if (!doc) return { ok: true, applied: false };
  const existing = doc.getElementById(CUSTOM_THEME_STYLE_ELEMENT_ID);
  const trimmed = css?.trim() ?? "";
  if (!trimmed) {
    existing?.remove();
    return { ok: true, applied: false };
  }
  const checked = validateCustomThemeCss(trimmed);
  if (!checked.ok) {
    existing?.remove();
    return { ok: false, error: checked.error };
  }
  let styleEl = existing as HTMLStyleElement | null;
  if (!styleEl) {
    styleEl = doc.createElement("style");
    styleEl.id = CUSTOM_THEME_STYLE_ELEMENT_ID;
    styleEl.setAttribute("data-orvlet-custom-theme", "true");
    doc.head.appendChild(styleEl);
  }
  styleEl.textContent = checked.css;
  return { ok: true, applied: true };
}

/**
 * Sets or clears `--theme-background-image` on the root element from a verified local raster
 * `data:image/...` URI. Never accepts remote URLs or SVG data URIs.
 */
export function applyThemeBackgroundDataUrl(
  dataUrl: string | undefined,
  root: HTMLElement | undefined = typeof document !== "undefined" ? document.documentElement : undefined,
): boolean {
  if (!root) return false;
  const trimmed = dataUrl?.trim() ?? "";
  if (!trimmed) {
    root.style.removeProperty("--theme-background-image");
    root.removeAttribute("data-theme-background");
    return false;
  }
  if (!SAFE_BACKGROUND_DATA_URI.test(trimmed)) {
    root.style.removeProperty("--theme-background-image");
    root.removeAttribute("data-theme-background");
    return false;
  }
  root.style.setProperty("--theme-background-image", `url("${trimmed}")`);
  root.setAttribute("data-theme-background", "custom");
  return true;
}
